/**
 * engine/providers/helpers.js: Provider-neutral media, caching, retry, and error-taxonomy helpers.
 *
 * Extracted from engine/flow.js so the Unified Provider Registry and any
 * headless provider (HTTP Gateway, local engines, custom adapters) can run
 * without importing Chrome CDP or Google Flow DOM automation.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const lifecycle = require('../lifecycle');
const { probeVideoStream } = require('../compositor');
const catalog = require('./catalog');

const VIDEO_INGREDIENT_EXTS = new Set(['.mp4', '.mov', '.webm']);
const IMAGE_INGREDIENT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED'
]);

const DEFAULT_FETCH_TIMEOUT_MS = 120000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 10000;
const DEFAULT_RETRY_JITTER_RATIO = 0.25;

/**
 * Pure helper: normalize a single ingredient spec (legacy string or typed object).
 * Preserves 100% backward compatibility with string character names while supporting
 * { type: "character"|"video"|"image", name?: string, path?: string }.
 */
function normalizeIngredientSpec(entry, context = {}) {
  const projectDir = context.projectDir || config.PROJECT_DIR;
  const sbDir = context.sbDir || (context.sbPath ? path.dirname(path.resolve(context.sbPath)) : null);

  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) {
      throw new Error('Tên thành phần (ingredient) không được để trống.');
    }
    return {
      type: 'character',
      name: trimmed,
      path: null,
      filename: null
    };
  }

  if (!entry || typeof entry !== 'object') {
    throw new Error(`Định dạng thành phần (ingredient) không hợp lệ: ${String(entry)}`);
  }

  let rawType = String(entry.type || '').trim().toLowerCase();

  const rawPath = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
  if (!rawType) {
    if (rawPath) {
      const ext = path.extname(rawPath).toLowerCase();
      if (VIDEO_INGREDIENT_EXTS.has(ext)) rawType = 'video';
      else if (IMAGE_INGREDIENT_EXTS.has(ext)) rawType = 'image';
      else rawType = 'character';
    } else {
      rawType = 'character';
    }
  }

  if (!['character', 'video', 'image'].includes(rawType)) {
    throw new Error(`Loại thành phần không được hỗ trợ: "${entry.type}". Chỉ hỗ trợ "character", "video", hoặc "image".`);
  }

  if (rawPath) {
    if (rawType === 'character') {
      throw new Error(`Thành phần loại "character" không hỗ trợ đường dẫn cục bộ ("${rawPath}"). Dùng type "image" hoặc "video".`);
    }
    let absPath;
    if (path.isAbsolute(rawPath)) {
      absPath = path.resolve(rawPath);
    } else {
      const fromSb = sbDir ? path.resolve(sbDir, rawPath) : null;
      const fromProject = path.resolve(projectDir, rawPath);
      if (fromSb && fs.existsSync(fromSb)) {
        absPath = fromSb;
      } else if (fs.existsSync(fromProject)) {
        absPath = fromProject;
      } else {
        absPath = fromProject;
      }
    }

    const ext = path.extname(absPath).toLowerCase();
    if (rawType === 'video' && !VIDEO_INGREDIENT_EXTS.has(ext)) {
      throw new Error(`Định dạng video reference không được hỗ trợ ("${ext || 'none'}"): ${rawPath}. Hỗ trợ: .mp4, .mov, .webm`);
    }
    if (rawType === 'image' && !IMAGE_INGREDIENT_EXTS.has(ext)) {
      throw new Error(`Định dạng image reference không được hỗ trợ ("${ext || 'none'}"): ${rawPath}. Hỗ trợ: .png, .jpg, .jpeg, .webp`);
    }

    const filename = path.basename(absPath);
    const stem = path.basename(absPath, ext);
    return {
      type: rawType,
      name: (typeof entry.name === 'string' && entry.name.trim()) ? entry.name.trim() : stem,
      path: absPath,
      filename
    };
  }

  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!name) {
    throw new Error(`Thành phần loại "${rawType}" phải có trường "name" hoặc "path".`);
  }

  return {
    type: rawType,
    name,
    path: null,
    filename: null
  };
}

/**
 * Pure helper: resolve all ingredients for a shot, including shot-level `reference_video`
 * shorthand (path or "auto" -> renders/<episode>/previz/<shotId>_previz.mp4),
 * typed `ingredients[]`, and legacy string `ingredients[]` / `characters[]`.
 */
function resolveShotIngredients(shot = {}, context = {}) {
  const sb = context.sb || {};
  const projectDir = context.projectDir || config.PROJECT_DIR;
  const rendersDir = context.rendersDir || config.RENDERS_DIR;
  const sbPath = context.sbPath || '';
  const sbDir = context.sbDir || (sbPath ? path.dirname(path.resolve(sbPath)) : projectDir);

  const baseName = sbPath ? path.basename(sbPath, '.json') : 'storyboard';
  const rawEpisodeName = context.episodeName
    || sb.series_id
    || (sb.project && sb.project.id ? sb.project.id : '')
    || sb.project_name
    || baseName;
  const episodeName = config.sanitizeIdentifier(rawEpisodeName, 'storyboard');
  const rawShotId = context.shotId || shot.id || 'shot_01';
  const shotId = config.sanitizeIdentifier(rawShotId, 'shot_01');

  const normCtx = { projectDir, sbDir, sbPath, episodeName, shotId };
  const resolved = [];

  if (shot && typeof shot.reference_video === 'string' && shot.reference_video.trim()) {
    const refVal = shot.reference_video.trim();
    if (refVal.toLowerCase() === 'auto') {
      const autoPath = path.resolve(rendersDir, episodeName, 'previz', `${shotId}_previz.mp4`);
      if (!config.isPathContained(rendersDir, autoPath)) {
        throw new Error(`Đường dẫn previz tự động không an toàn: ${autoPath}`);
      }
      if (!fs.existsSync(autoPath)) {
        throw new Error(
          `Không tìm thấy video 3D previz tự động cho ${shotId} tại: ${autoPath}. ` +
          `Hãy chạy "./videogen previz <storyboard.json>" hoặc "./videogen render <storyboard.json> --with-previz" trước.`
        );
      }
      resolved.push(normalizeIngredientSpec({ type: 'video', path: autoPath }, normCtx));
    } else {
      resolved.push(normalizeIngredientSpec({ type: 'video', path: refVal }, normCtx));
    }
  }

  const rawList = Array.isArray(shot && shot.ingredients)
    ? shot.ingredients
    : (Array.isArray(shot && shot.characters) ? shot.characters : []);

  for (const entry of rawList) {
    resolved.push(normalizeIngredientSpec(entry, normCtx));
  }

  return resolved;
}

/**
 * Pure helper: compute deterministic fingerprint for resolved ingredients so updates
 * to local media reference files invalidate render caches cleanly (O(1) chunked hashing).
 */
function computeIngredientFingerprint(resolvedIngredients = []) {
  if (!Array.isArray(resolvedIngredients) || resolvedIngredients.length === 0) return '';
  return resolvedIngredients.map(ing => {
    if (!ing) return '';
    if (ing.path) {
      try {
        if (fs.existsSync(ing.path)) {
          const stat = fs.statSync(ing.path);
          const fileHash = lifecycle.hashFileMd5ChunkedSync(ing.path).slice(0, 12);
          return `${ing.type}:${ing.name}:${path.resolve(ing.path)}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${fileHash}`;
        }
      } catch {}
      return `${ing.type}:${ing.name}:${path.resolve(ing.path)}:missing`;
    }
    return `${ing.type}:${ing.name}`;
  }).join('|');
}

/**
 * Compute deterministic fingerprint for a single media reference (local path, URL, or URI)
 * used by frame-conditioned or video-extension workflows (`first_frame`, `last_frame`, `extend_from`).
 */
function computeMediaRefFingerprint(rawRef, context = {}) {
  if (rawRef === null || rawRef === undefined) return '';
  let candidate = '';
  if (typeof rawRef === 'string') {
    candidate = rawRef.trim();
  } else if (typeof rawRef === 'object') {
    candidate = String(rawRef.path || rawRef.url || rawRef.uri || '').trim();
  }
  if (!candidate) return '';

  // Remote URLs / URIs (excluding Windows drive paths like C:\...)
  const isWinDrivePath = /^[a-zA-Z]:[\\/]/.test(candidate);
  if (!isWinDrivePath && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    return candidate;
  }

  const projectDir = context.projectDir || config.PROJECT_DIR;
  const sbDir = context.sbDir || (context.sbPath ? path.dirname(path.resolve(context.sbPath)) : null);
  let absPath;
  if (path.isAbsolute(candidate)) {
    absPath = path.resolve(candidate);
  } else {
    const fromSb = sbDir ? path.resolve(sbDir, candidate) : null;
    const fromProject = path.resolve(projectDir, candidate);
    if (fromSb && fs.existsSync(fromSb)) {
      absPath = fromSb;
    } else {
      absPath = fromProject;
    }
  }

  try {
    if (fs.existsSync(absPath)) {
      const stat = fs.statSync(absPath);
      if (stat.isFile()) {
        const fileHash = lifecycle.hashFileMd5ChunkedSync(absPath).slice(0, 12);
        return `${absPath}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${fileHash}`;
      }
    }
  } catch {}
  return `${absPath}:missing`;
}

function pickDefined(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function stableStringify(val) {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map(v => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  const keys = Object.keys(val).filter(k => val[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(',')}}`;
}

function computeImageInputFingerprint(img, fpCtx) {
  if (img === null || img === undefined) return '';
  if (typeof img === 'string') {
    const trimmed = img.trim();
    if (!trimmed) return '';
    if (/^data:/i.test(trimmed)) {
      return `data:${crypto.createHash('md5').update(trimmed).digest('hex').slice(0, 12)}`;
    }
    return computeMediaRefFingerprint(trimmed, fpCtx);
  }
  if (typeof img === 'object') {
    const segs = [];
    const refFp = computeMediaRefFingerprint(img, fpCtx);
    if (refFp) segs.push(refFp);
    if (img.base64 !== undefined && img.base64 !== null) {
      segs.push(`b64:${crypto.createHash('md5').update(String(img.base64)).digest('hex').slice(0, 12)}`);
    }
    const mime = img.mimeType || img.mime_type;
    if (mime !== undefined && mime !== null && String(mime).trim() !== '') {
      segs.push(`mime=${String(mime).trim().toLowerCase()}`);
    }
    if (Array.isArray(img.annotations) && img.annotations.length > 0) {
      segs.push(`ann=${stableStringify(img.annotations)}`);
    }
    return segs.join(';');
  }
  return '';
}

function normalizeOptionalImageSize(rawSize) {
  if (rawSize === null || rawSize === undefined) return null;
  const upper = String(rawSize).trim().toUpperCase();
  return ['1K', '2K', '4K', '8K'].includes(upper) ? upper : null;
}

/**
 * Pure helper: compute shot content hash including prompt, mode/resolution,
 * aspect ratio, clip duration, flow mode & video_task (for video), optional image
 * options (image_size, background, mime_type, thinking_level, image_config/task,
 * images), normalized provider & model, media ingredient fingerprints, and
 * frame/source/extension/chaining parameters.
 * Backward-compatible: omits optional fields when absent/undefined/null.
 */
function computeShotContentHash(shot = {}, options = {}) {
  const promptText = shot.image_prompt || shot.flow_prompt || shot.prompt || '';
  const modeKey = options.isShotImage ? 'image' : String(options.resolution || '1080p');
  const providerKey = catalog.normalizeProviderId(options.provider) || catalog.DEFAULT_PROVIDER;
  const defaultModelId = options.isShotImage ? catalog.DEFAULT_IMAGE_MODEL_ID : catalog.DEFAULT_VIDEO_MODEL_ID;
  const modelKey = options.model ? catalog.normalizeModelId(options.model) : defaultModelId;
  const ratioKey = String(options.ratio || shot.aspect_ratio || shot.ratio || '16:9').trim();
  const ingFp = computeIngredientFingerprint(options.ingredients || []);
  const parts = [promptText, modeKey, `provider=${providerKey}`, `model=${modelKey}`, `ratio=${ratioKey}`];

  if (options.providerCacheKey) parts.push(`provider_config=${options.providerCacheKey}`);

  const fpCtx = {
    projectDir: options.projectDir || config.PROJECT_DIR,
    sbDir: options.sbDir || null,
    sbPath: options.sbPath || ''
  };

  if (options.isShotImage) {
    const rawExplicitImageSize = [options.imageSize, options.image_size, shot.image_size]
      .find(v => v !== undefined && v !== null && String(v).trim() !== '');
    const rawImageRes = [shot.resolution, options.resolution]
      .find(v => v !== undefined && v !== null && String(v).trim() !== '');
    const resolvedImageSize = rawExplicitImageSize !== undefined
      ? String(rawExplicitImageSize).trim().toUpperCase()
      : normalizeOptionalImageSize(rawImageRes);
    if (resolvedImageSize) {
      parts.push(`image_size=${resolvedImageSize}`);
    }

    const rawBg = pickDefined(options.background, shot.background);
    if (rawBg !== null && rawBg !== undefined && String(rawBg).trim() !== '') {
      parts.push(`background=${String(rawBg).trim().toLowerCase()}`);
    }

    const rawMime = pickDefined(options.mimeType, options.mime_type, shot.mime_type);
    if (rawMime !== null && rawMime !== undefined && String(rawMime).trim() !== '') {
      parts.push(`mime_type=${String(rawMime).trim().toLowerCase()}`);
    }

    const rawThinking = pickDefined(options.thinkingLevel, options.thinking_level, shot.thinking_level);
    if (rawThinking !== null && rawThinking !== undefined && String(rawThinking).trim() !== '') {
      parts.push(`thinking_level=${String(rawThinking).trim().toLowerCase()}`);
    }

    const rawImageConfig = pickDefined(options.imageConfig, options.image_config, shot.image_config);
    const mergedImageConfig = (rawImageConfig && typeof rawImageConfig === 'object') ? { ...rawImageConfig } : {};
    const rawImgTask = pickDefined(options.task, shot.task);
    if (rawImgTask !== null && rawImgTask !== undefined && String(rawImgTask).trim() !== '' && !mergedImageConfig.task) {
      mergedImageConfig.task = String(rawImgTask).trim();
    }
    if (Object.keys(mergedImageConfig).length > 0) {
      parts.push(`image_config=${stableStringify(mergedImageConfig)}`);
    }

    const rawImages = Array.isArray(options.images)
      ? options.images
      : (Array.isArray(shot.images) ? shot.images : null);
    if (rawImages && rawImages.length > 0) {
      const imgsFp = rawImages.map(img => computeImageInputFingerprint(img, fpCtx)).filter(Boolean).join('|');
      if (imgsFp) parts.push(`images=${imgsFp}`);
    }
  } else {
    const rawDuration = pickDefined(options.clipDuration, shot.duration_sec, shot.duration_seconds, shot.duration);
    if (rawDuration !== null && rawDuration !== undefined && rawDuration !== '') {
      const parsedDuration = Number(rawDuration);
      if (Number.isFinite(parsedDuration) && parsedDuration > 0) {
        parts.push(`duration=${parsedDuration}`);
      }
    }
    const rawFlowMode = pickDefined(options.flowMode, shot.flow_mode);
    if (rawFlowMode !== null && rawFlowMode !== undefined && String(rawFlowMode).trim() !== '') {
      parts.push(`flow_mode=${String(rawFlowMode).trim().toLowerCase()}`);
    }
    const rawVideoTask = pickDefined(options.task, options.videoTask, options.video_task, shot.video_task);
    if (rawVideoTask !== null && rawVideoTask !== undefined && String(rawVideoTask).trim() !== '') {
      parts.push(`video_task=${String(rawVideoTask).trim().toLowerCase()}`);
    }
  }

  if (ingFp) parts.push(ingFp);

  const rawFirstFrame = pickDefined(options.firstFrame, options.first_frame, shot.first_frame);
  const firstFrameFp = computeMediaRefFingerprint(rawFirstFrame, fpCtx);
  if (firstFrameFp) parts.push(`first_frame=${firstFrameFp}`);

  const rawLastFrame = pickDefined(options.lastFrame, options.last_frame, shot.last_frame);
  const lastFrameFp = computeMediaRefFingerprint(rawLastFrame, fpCtx);
  if (lastFrameFp) parts.push(`last_frame=${lastFrameFp}`);

  const rawStripAudio = pickDefined(options.stripAudio, options.strip_audio, shot.strip_audio);
  if (rawStripAudio === true) {
    parts.push('strip_audio=1');
  }

  const rawExtendFrom = pickDefined(options.extendFrom, options.extend_from, shot.extend_from);
  const extendFromFp = computeMediaRefFingerprint(rawExtendFrom, fpCtx);
  if (extendFromFp) parts.push(`extend_from=${extendFromFp}`);

  const rawSourceVideo = pickDefined(options.sourceVideo, options.source_video, shot.source_video, shot.video);
  const sourceVideoFp = computeMediaRefFingerprint(rawSourceVideo, fpCtx);
  if (sourceVideoFp) parts.push(`source_video=${sourceVideoFp}`);

  const rawPrevInteractionId = pickDefined(
    options.previousInteractionId,
    options.previous_interaction_id,
    shot.previous_interaction_id
  );
  if (rawPrevInteractionId !== null && rawPrevInteractionId !== undefined && String(rawPrevInteractionId).trim() !== '') {
    parts.push(`previous_interaction_id=${String(rawPrevInteractionId).trim()}`);
  }

  const rawOpenMediaId = pickDefined(
    options.openMediaId,
    options.open_media_id,
    shot.open_media_id
  );
  if (rawOpenMediaId !== null && rawOpenMediaId !== undefined && String(rawOpenMediaId).trim() !== '') {
    parts.push(`open_media_id=${String(rawOpenMediaId).trim()}`);
  }

  return crypto.createHash('md5').update(parts.join(':')).digest('hex');
}

/**
 * Verify downloaded or cached MP4 using ffprobe (codec_type=video), rejecting HTML redirects & truncated files.
 */
function verifyVideoFileWithFfprobe(filePath, options = {}) {
  return probeVideoStream(filePath, { minBytes: 10000, ...options });
}

/**
 * Pure helper: determine whether a cached video file can be skipped.
 * Requires a valid ffprobe check AND a matching sidecar `.hash` file so stale or
 * unhashed clips are never silently reused across parameter/model/ratio changes.
 */
function shouldSkipCachedVideo(outFile, hashFile, contentHash, hasLocalMediaIngredients = false) {
  if (!outFile || !fs.existsSync(outFile)) return { skip: false, reason: 'missing' };
  const probe = verifyVideoFileWithFfprobe(outFile);
  if (!probe.valid) {
    return { skip: false, reason: probe.reason || 'invalid_video', probe };
  }
  if (!hashFile || !fs.existsSync(hashFile)) {
    console.warn(`[Cache] Missing sidecar hash for ${path.basename(outFile)}; re-rendering to guarantee cache integrity.`);
    return {
      skip: false,
      reason: hasLocalMediaIngredients ? 'media_ingredient_hash_missing' : 'hash_missing',
      probe
    };
  }
  const storedHash = fs.readFileSync(hashFile, 'utf8').trim();
  if (storedHash !== contentHash) {
    return {
      skip: false,
      reason: hasLocalMediaIngredients ? 'media_ingredient_changed' : 'content_hash_changed',
      probe
    };
  }
  return { skip: true, reason: 'valid_cached', probe };
}

/**
 * Redact API keys, Bearer tokens, x-goog-api-key headers, and key query parameters
 * from provider error messages and diagnostics.
 */
function redactProviderSecrets(text, secrets = null) {
  let out = String(text || '');
  let secretList = [];
  if (Array.isArray(secrets)) {
    secretList = secrets;
  } else if (secrets) {
    secretList = [secrets];
  }
  for (const s of secretList) {
    if (typeof s === 'string' && s.trim().length > 0) {
      out = out.split(s.trim()).join('[REDACTED]');
    }
  }
  out = out.replace(/(\bBearer\s+)[A-Za-z0-9._\-~+/=]{6,}/gi, '$1[REDACTED]');
  out = out.replace(/((?<![A-Za-z0-9_-])(?:x-goog-api-key|x-api-key|authorization)\s*[:=]\s*)([^\s,;'"`]+)/gi, '$1[REDACTED]');
  out = out.replace(/([?&](?:key|api_key|apikey|token)=)([^&\s'"`]+)/gi, '$1[REDACTED]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\bAQ\.[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
  out = out.replace(/\bya29\.[0-9A-Za-z._-]{10,}\b/g, '[REDACTED]');
  out = out.replace(/(?<![A-Za-z0-9_-])((?:sk|pk|vg|vck|litellm|api)[_-][A-Za-z0-9._-]{8,})/gi, '[REDACTED]');
  return out;
}

/**
 * Create a structured, secret-redacted provider error shared across HTTP providers
 * (gateway.js and custom/HTTP adapters).
 */
function createProviderError(message, options = {}) {
  const {
    code = 'PROVIDER_ERROR',
    status = null,
    statusCode = null,
    provider = null,
    retryable = undefined,
    fatal = undefined,
    regionalRestricted = false,
    cause = undefined,
    apiKey = null,
    secrets = null
  } = options || {};

  const secretValues = [];
  if (apiKey) secretValues.push(apiKey);
  if (Array.isArray(secrets)) secretValues.push(...secrets);
  else if (secrets) secretValues.push(secrets);

  let normalizedStatus = null;
  if (Number.isInteger(status)) {
    normalizedStatus = status;
  } else if (Number.isInteger(statusCode)) {
    normalizedStatus = statusCode;
  }
  const isRegional = Boolean(regionalRestricted);
  const isRetryable = retryable !== undefined
    ? Boolean(retryable)
    : (normalizedStatus !== null && RETRYABLE_HTTP_STATUSES.has(normalizedStatus));
  const isFatal = fatal !== undefined
    ? Boolean(fatal)
    : (isRegional || normalizedStatus === 401 || normalizedStatus === 403);

  const safeMsg = redactProviderSecrets(message, secretValues);
  const err = new Error(safeMsg);
  err.code = String(code || 'PROVIDER_ERROR');
  if (normalizedStatus !== null) {
    err.status = normalizedStatus;
    err.statusCode = normalizedStatus;
  }
  if (provider) err.provider = String(provider);
  err.retryable = isRetryable;
  err.fatal = isFatal;
  err.regionalRestricted = isRegional;
  if (cause !== undefined) {
    err.cause = cause;
  }
  return err;
}

function isRetryableHttpStatus(status) {
  return Number.isInteger(status) && RETRYABLE_HTTP_STATUSES.has(status);
}

function isRetryableNetworkError(err, callerSignal = null) {
  if (!err) return false;
  if (callerSignal && callerSignal.aborted) return false;
  if (err.fatal === true || err.retryable === false) return false;
  if (err.retryable === true) return true;

  const directCode = err.code ? String(err.code).toUpperCase() : '';
  if (directCode && RETRYABLE_NETWORK_CODES.has(directCode)) return true;

  const causeCode = (err.cause && err.cause.code) ? String(err.cause.code).toUpperCase() : '';
  if (causeCode && RETRYABLE_NETWORK_CODES.has(causeCode)) return true;

  if (err.name === 'TypeError' && /fetch failed/i.test(String(err.message || ''))) {
    // Undici wraps network failures in TypeError('fetch failed') with err.cause.code.
    // Retry bare TypeError('fetch failed') or known transient cause codes; do not retry
    // non-transient codes such as ENOTFOUND, ECONNREFUSED, or TLS verification errors.
    if (!causeCode) return true;
    return RETRYABLE_NETWORK_CODES.has(causeCode);
  }

  return false;
}

/**
 * Parse a `Retry-After` HTTP header (numeric seconds or HTTP-date) into delay milliseconds.
 * Returns null if absent or unparseable.
 */
function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;

  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.round(secs * 1000);
    }
    return null;
  }

  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

function createCallerAbortError(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const err = new Error(signal && signal.reason ? String(signal.reason) : 'Request aborted by caller');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.retryable = false;
  return err;
}

async function sleepWithAbort(ms, signal = null, sleepFn = null) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (signal && signal.aborted) {
    throw createCallerAbortError(signal);
  }

  if (typeof sleepFn === 'function') {
    if (!signal) {
      await sleepFn(ms);
      return;
    }
    let onAbort = null;
    try {
      await Promise.race([
        sleepFn(ms),
        new Promise((_, reject) => {
          onAbort = () => reject(createCallerAbortError(signal));
          signal.addEventListener('abort', onAbort, { once: true });
        })
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
    return;
  }

  await new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createCallerAbortError(signal));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.ceil(ms));
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Shared zero-dependency HTTP fetch with bounded retries, exponential backoff + jitter,
 * Retry-After support, and strict AbortController remaining-deadline clamping.
 *
 * Retries ONLY on 429/502/503/504 and transient network resets/timeouts.
 * Never retries 400/401/403/404/422, fatal/non-retryable errors, or caller AbortSignal cancellations.
 */
async function fetchWithRetry(url, fetchOpts = {}, retryOpts = {}) {
  const opts = fetchOpts && typeof fetchOpts === 'object' ? fetchOpts : {};
  const rOpts = retryOpts && typeof retryOpts === 'object' ? retryOpts : {};

  const maxRetries = (typeof rOpts.maxRetries === 'number' && Number.isFinite(rOpts.maxRetries) && rOpts.maxRetries >= 0)
    ? Math.floor(rOpts.maxRetries)
    : DEFAULT_MAX_RETRIES;
  const overallTimeoutMs = (typeof rOpts.timeoutMs === 'number' && Number.isFinite(rOpts.timeoutMs) && rOpts.timeoutMs > 0)
    ? Math.floor(rOpts.timeoutMs)
    : DEFAULT_FETCH_TIMEOUT_MS;
  const deadline = (typeof rOpts.deadline === 'number' && Number.isFinite(rOpts.deadline))
    ? rOpts.deadline
    : (Date.now() + overallTimeoutMs);
  const perRequestTimeoutMs = (typeof rOpts.perRequestTimeoutMs === 'number' && Number.isFinite(rOpts.perRequestTimeoutMs) && rOpts.perRequestTimeoutMs > 0)
    ? Math.floor(rOpts.perRequestTimeoutMs)
    : overallTimeoutMs;
  const baseDelayMs = (typeof rOpts.baseDelayMs === 'number' && Number.isFinite(rOpts.baseDelayMs) && rOpts.baseDelayMs >= 0)
    ? rOpts.baseDelayMs
    : DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = (typeof rOpts.maxDelayMs === 'number' && Number.isFinite(rOpts.maxDelayMs) && rOpts.maxDelayMs >= 0)
    ? rOpts.maxDelayMs
    : DEFAULT_RETRY_MAX_DELAY_MS;
  const jitterRatio = (typeof rOpts.jitterRatio === 'number' && Number.isFinite(rOpts.jitterRatio) && rOpts.jitterRatio >= 0)
    ? rOpts.jitterRatio
    : DEFAULT_RETRY_JITTER_RATIO;
  const rng = typeof rOpts.rng === 'function' ? rOpts.rng : Math.random;
  const sleepFn = typeof rOpts.sleepFn === 'function' ? rOpts.sleepFn : null;
  const fetchFn = typeof rOpts.fetchFn === 'function' ? rOpts.fetchFn : globalThis.fetch;
  const provider = rOpts.provider || null;
  const secretValues = [];
  if (rOpts.apiKey) secretValues.push(rOpts.apiKey);
  if (Array.isArray(rOpts.secrets)) secretValues.push(...rOpts.secrets);
  else if (rOpts.secrets) secretValues.push(rOpts.secrets);
  const callerSignal = (opts.signal && rOpts.signal && opts.signal !== rOpts.signal)
    ? AbortSignal.any([opts.signal, rOpts.signal])
    : (opts.signal || rOpts.signal || null);
  const onRetry = typeof rOpts.onRetry === 'function' ? rOpts.onRetry : null;

  const computeBackoffDelay = (attempt) => {
    const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
    const randVal = Math.max(0, Math.min(1, Number(rng()) || 0));
    const jitter = Math.floor(randVal * Math.max(1, Math.round(exp * jitterRatio)));
    return Math.min(maxDelayMs, Math.round(exp + jitter));
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (callerSignal && callerSignal.aborted) {
      throw createCallerAbortError(callerSignal);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw createProviderError(`Request timeout after ${overallTimeoutMs}ms`, {
        code: 'PROVIDER_TIMEOUT',
        provider,
        retryable: false,
        fatal: false,
        secrets: secretValues
      });
    }

    const attemptTimeoutMs = Math.max(1, Math.min(perRequestTimeoutMs, remainingMs));
    const attemptController = new AbortController();
    const attemptSignal = callerSignal
      ? AbortSignal.any([callerSignal, attemptController.signal])
      : attemptController.signal;
    let attemptTimedOut = false;

    const attemptTimer = setTimeout(() => {
      attemptTimedOut = true;
      attemptController.abort();
    }, attemptTimeoutMs);

    let res;
    try {
      res = await fetchFn(url, {
        ...opts,
        signal: attemptSignal
      });
    } catch (err) {
      clearTimeout(attemptTimer);

      if (callerSignal && callerSignal.aborted) {
        throw createCallerAbortError(callerSignal);
      }

      const remAfter = deadline - Date.now();
      if (attemptTimedOut) {
        if (attempt >= maxRetries || remAfter <= 15) {
          throw createProviderError(`Request timeout after ${overallTimeoutMs}ms`, {
            code: 'PROVIDER_TIMEOUT',
            provider,
            retryable: false,
            fatal: false,
            cause: err,
            secrets: secretValues
          });
        }
        const delayMs = Math.min(computeBackoffDelay(attempt), Math.max(0, remAfter - 10));
        if (onRetry) {
          onRetry({ attempt: attempt + 1, maxRetries, delayMs, status: null, error: err, remainingMs: remAfter });
        }
        await sleepWithAbort(delayMs, callerSignal, sleepFn);
        continue;
      }

      const retryableErr = isRetryableNetworkError(err, callerSignal);
      if (!retryableErr || attempt >= maxRetries) {
        if (err && (
          err.fatal === true ||
          err.statusCode !== undefined ||
          err.provider ||
          String(err.code || '').startsWith('PROVIDER_')
        )) {
          throw err;
        }
        throw createProviderError(err && err.message ? err.message : String(err), {
          code: 'PROVIDER_NETWORK_ERROR',
          provider,
          retryable: retryableErr,
          fatal: false,
          cause: err,
          secrets: secretValues
        });
      }

      if (remAfter <= 15) {
        throw createProviderError(`Request timeout after ${overallTimeoutMs}ms`, {
          code: 'PROVIDER_TIMEOUT',
          provider,
          retryable: false,
          fatal: false,
          cause: err,
          secrets: secretValues
        });
      }

      const delayMs = Math.min(computeBackoffDelay(attempt), Math.max(0, remAfter - 10));
      if (onRetry) {
        onRetry({ attempt: attempt + 1, maxRetries, delayMs, status: null, error: err, remainingMs: remAfter });
      }
      await sleepWithAbort(delayMs, callerSignal, sleepFn);
      continue;
    }

    clearTimeout(attemptTimer);

    if (!res || res.ok || NON_RETRYABLE_HTTP_STATUSES.has(res.status) || !isRetryableHttpStatus(res.status)) {
      return res;
    }

    if (attempt >= maxRetries) {
      return res;
    }

    const remAfter = deadline - Date.now();
    if (remAfter <= 10) {
      return res;
    }

    const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('retry-after')
      : null;
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);

    let delayMs;
    if (retryAfterMs !== null) {
      if (retryAfterMs >= remAfter) {
        // Retry-After exceeds remaining deadline budget: return response immediately without overshooting deadline.
        return res;
      }
      delayMs = retryAfterMs;
    } else {
      delayMs = Math.min(computeBackoffDelay(attempt), Math.max(0, remAfter - 10));
    }

    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }

    if (onRetry) {
      onRetry({ attempt: attempt + 1, maxRetries, delayMs, status: res.status, error: null, remainingMs: remAfter });
    }
    await sleepWithAbort(delayMs, callerSignal, sleepFn);
  }

  throw createProviderError(`Request failed after ${maxRetries} retries`, {
    code: 'PROVIDER_RETRY_EXHAUSTED',
    provider,
    retryable: false,
    fatal: false,
    secrets: secretValues
  });
}

/**
 * Determine whether an error represents a fatal provider/configuration/auth failure
 * that should abort the entire batch immediately rather than continuing to subsequent shots.
 */
function isFatalProviderError(err, msg = null) {
  const text = msg !== null && msg !== undefined ? String(msg) : String((err && err.message) || err || '');
  return Boolean(err && (
    err.fatal ||
    err.regionalRestricted ||
    err.circuitBreakerTripped ||
    err.code === 'FLOW_CIRCUIT_BREAKER_TRIPPED' ||
    err.code === 'PROVIDER_AUTH_ERROR' ||
    err.code === 'PROVIDER_CONFIG_ERROR' ||
    err.code === 'PROVIDER_SSRF_BLOCKED' ||
    err.code === 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT' ||
    err.statusCode === 401 ||
    err.statusCode === 403 ||
    err.status === 401 ||
    err.status === 403
  )) ||
    text.includes('[Flow Circuit Breaker]') ||
    text.includes('[Provider Capability Error]') ||
    text.includes('[Provider Config Error]') ||
    text.includes('VIDEOGEN_GATEWAY_URL') ||
    /Gateway HTTP (?:401|403)\b/.test(text);
}

module.exports = {
  VIDEO_INGREDIENT_EXTS,
  IMAGE_INGREDIENT_EXTS,
  RETRYABLE_HTTP_STATUSES,
  NON_RETRYABLE_HTTP_STATUSES,
  RETRYABLE_NETWORK_CODES,
  normalizeIngredientSpec,
  resolveShotIngredients,
  computeIngredientFingerprint,
  computeMediaRefFingerprint,
  computeShotContentHash,
  verifyVideoFileWithFfprobe,
  shouldSkipCachedVideo,
  redactProviderSecrets,
  createProviderError,
  isRetryableHttpStatus,
  isRetryableNetworkError,
  parseRetryAfterMs,
  sleepWithAbort,
  fetchWithRetry,
  hashFileMd5Stream: lifecycle.hashFileMd5Stream,
  hashFileMd5ChunkedSync: lifecycle.hashFileMd5ChunkedSync,
  hashFileSha256Stream: lifecycle.hashFileSha256Stream,
  isFatalProviderError
};

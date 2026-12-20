/**
 * engine/providers/helpers.js: Provider-neutral media & caching helpers.
 *
 * Extracted from engine/flow.js so the Unified Provider Registry and any
 * headless provider (HTTP Gateway, local engines, custom adapters) can run
 * without importing Chrome CDP or Google Flow DOM automation.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { probeVideoStream } = require('../compositor');
const catalog = require('./catalog');

const VIDEO_INGREDIENT_EXTS = new Set(['.mp4', '.mov', '.webm']);
const IMAGE_INGREDIENT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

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
 * to local media reference files invalidate render caches cleanly.
 */
function computeIngredientFingerprint(resolvedIngredients = []) {
  if (!Array.isArray(resolvedIngredients) || resolvedIngredients.length === 0) return '';
  return resolvedIngredients.map(ing => {
    if (!ing) return '';
    if (ing.path) {
      try {
        if (fs.existsSync(ing.path)) {
          const stat = fs.statSync(ing.path);
          const fileHash = crypto.createHash('md5').update(fs.readFileSync(ing.path)).digest('hex').slice(0, 12);
          return `${ing.type}:${ing.name}:${path.resolve(ing.path)}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${fileHash}`;
        }
      } catch {}
      return `${ing.type}:${ing.name}:${path.resolve(ing.path)}:missing`;
    }
    return `${ing.type}:${ing.name}`;
  }).join('|');
}

/**
 * Pure helper: compute shot content hash including prompt, mode/resolution,
 * aspect ratio, clip duration & flow mode (for video), normalized provider & model,
 * and media ingredient fingerprints.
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

  if (!options.isShotImage) {
    const rawDuration = options.clipDuration !== undefined
      ? options.clipDuration
      : (shot.duration_sec ?? shot.duration_seconds ?? shot.duration ?? null);
    if (rawDuration !== null && rawDuration !== undefined && rawDuration !== '') {
      const parsedDuration = Number(rawDuration);
      if (Number.isFinite(parsedDuration) && parsedDuration > 0) {
        parts.push(`duration=${parsedDuration}`);
      }
    }
    const rawFlowMode = options.flowMode !== undefined ? options.flowMode : (shot.flow_mode ?? null);
    if (rawFlowMode !== null && rawFlowMode !== undefined && String(rawFlowMode).trim() !== '') {
      parts.push(`flow_mode=${String(rawFlowMode).trim().toLowerCase()}`);
    }
  }

  if (ingFp) parts.push(ingFp);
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
 * Determine whether an error represents a fatal provider/configuration/auth failure
 * that should abort the entire batch immediately rather than continuing to subsequent shots.
 */
function isFatalProviderError(err, msg = null) {
  const text = msg !== null && msg !== undefined ? String(msg) : String((err && err.message) || err || '');
  return Boolean(err && (
    err.fatal ||
    err.circuitBreakerTripped ||
    err.code === 'FLOW_CIRCUIT_BREAKER_TRIPPED' ||
    err.statusCode === 401 ||
    err.statusCode === 403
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
  normalizeIngredientSpec,
  resolveShotIngredients,
  computeIngredientFingerprint,
  computeShotContentHash,
  verifyVideoFileWithFfprobe,
  shouldSkipCachedVideo,
  isFatalProviderError
};

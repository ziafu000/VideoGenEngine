/**
 * engine/stage.js: Ready-to-Publish Local Staging Bundle Exporter (`--stage-only`).
 *
 * Exports a self-contained, sanitized publishing bundle to:
 *   output/ready_to_publish/<channel>/<storyboardId>/
 *     - video.mp4
 *     - thumbnail.jpg (copied from existing thumbnail or extracted from video when possible)
 *     - metadata.json (sanitized title, description, tags, storyboardId, channel, stagedAt, optional attributions, artifacts)
 *
 * Strictly validates <channel> and <storyboardId> against path traversal (.., /, \, null bytes)
 * and enforces directory containment within output/ready_to_publish/.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const { collectAttributionsFromDir } = require('./providers/open_media');

const SECRET_REDACT_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-proj-[a-zA-Z0-9_-]{20,}|sk-or-v1-[a-f0-9]{32,}|sk-[a-zA-Z0-9]{20,}|vck_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
];

/**
 * Validate and sanitize a single path segment (<channel> or <storyboardId>).
 * Rejects path traversal attempts (.., /, \, null bytes, dot segments) fail-closed.
 * @param {string|null|undefined} raw
 * @param {string} fieldName
 * @param {string|null} [fallback=null]
 * @returns {string}
 */
function validateStagePathSegment(raw, fieldName, fallback = null) {
  if (raw === undefined || raw === null) {
    if (fallback !== null) return fallback;
    throw new Error(`[Stage Export Error] Missing required ${fieldName} for ready_to_publish staging.`);
  }
  const str = String(raw).trim();
  if (!str) {
    if (fallback !== null) return fallback;
    throw new Error(`[Stage Export Error] Missing required ${fieldName} for ready_to_publish staging.`);
  }
  if (
    str.includes('\0') ||
    str.includes('/') ||
    str.includes('\\') ||
    str.includes('..') ||
    str === '.'
  ) {
    throw new Error(
      `[Stage Export Error] Rejected unsafe ${fieldName} segment (path traversal or separator detected): "${str.replace(/\0/g, '\\0')}"`
    );
  }
  const safe = config.sanitizeIdentifier(str, '');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`[Stage Export Error] Invalid ${fieldName} segment after sanitization.`);
  }
  return safe;
}

/**
 * Scrub accidental control characters or secret tokens from staged metadata text fields.
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeMetadataText(value) {
  if (value === undefined || value === null) return '';
  let text = String(value).replace(/\0/g, '').trim();
  for (const pat of SECRET_REDACT_PATTERNS) {
    text = text.replace(pat, (match, prefix) => (typeof prefix === 'string' && prefix ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return text;
}

function normalizeTags(rawTags) {
  let list = [];
  if (Array.isArray(rawTags)) {
    list = rawTags;
  } else if (typeof rawTags === 'string') {
    list = rawTags.split(',');
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = sanitizeMetadataText(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function copyFileAtomically(srcPath, destPath, options = {}) {
  lifecycle.assertSafeWriteTarget(destPath, options);
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    fs.renameSync(tmpPath, destPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

// Only a prior bundle's own metadata authorizes moving its generated sidecar.
function findOwnedStagedVtt({ outputDir, bundleDir, channel, storyboardId }) {
  const subtitlePath = path.join(bundleDir, 'subtitles.vtt');
  let stat;
  try {
    stat = fs.lstatSync(subtitlePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const realOutput = fs.realpathSync(outputDir);
  if (!stat.isFile() || fs.realpathSync(bundleDir) !== path.join(realOutput, 'ready_to_publish', channel, storyboardId)) {
    throw new Error('[Stage Export Error] Unsafe staged WebVTT path');
  }

  const metadataPath = path.join(bundleDir, 'metadata.json');
  let previousMetadata;
  let previous;
  try {
    if (!fs.lstatSync(metadataPath).isFile()) throw new Error('Metadata is not a regular file');
    previousMetadata = fs.readFileSync(metadataPath);
    previous = JSON.parse(previousMetadata.toString('utf8'));
  } catch {
    throw new Error('[Stage Export Error] Unmanaged staged WebVTT; move it out of the bundle before restaging');
  }
  if (!previous || previous.storyboardId !== storyboardId || previous.channel !== channel || previous.artifacts?.subtitles !== 'subtitles.vtt') {
    throw new Error('[Stage Export Error] Unmanaged staged WebVTT; move it out of the bundle before restaging');
  }
  return { subtitlePath, previousMetadata };
}

function archiveOwnedStagedVtt(previous, outputDir) {
  // Unique backup outside ready_to_publish; a manual publisher sees only current artifacts.
  const backupDir = fs.mkdtempSync(path.join(path.resolve(outputDir), '.stage-vtt-backup-'));
  fs.writeFileSync(path.join(backupDir, 'metadata.json'), previous.previousMetadata, { flag: 'wx' });
  const backupPath = path.join(backupDir, 'subtitles.vtt');
  fs.renameSync(previous.subtitlePath, backupPath);
  return backupPath;
}

function findNewestImageInDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  const exts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  const entries = [];
  try {
    for (const f of fs.readdirSync(dirPath)) {
      const ext = path.extname(f).toLowerCase();
      if (!exts.has(ext)) continue;
      const full = path.join(dirPath, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 0) {
          entries.push({ full, mtime: st.mtimeMs });
        }
      } catch {}
    }
  } catch {}
  entries.sort((a, b) => b.mtime - a.mtime);
  return entries.length > 0 ? entries[0].full : null;
}

function discoverThumbnailSource({ thumbnailPath, storyboard, storyboardId, videoPath, projectDir }) {
  const candidates = [];

  if (thumbnailPath && typeof thumbnailPath === 'string' && thumbnailPath.trim()) {
    candidates.push(path.resolve(thumbnailPath.trim()));
  }

  const sb = storyboard || {};
  const sbThumb = (sb.thumbnail && (sb.thumbnail.path || sb.thumbnail.file)) || sb.thumbnail_path || null;
  if (sbThumb && typeof sbThumb === 'string' && sbThumb.trim()) {
    const raw = sbThumb.trim();
    candidates.push(path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(projectDir, raw));
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c) && fs.statSync(c).isFile() && fs.statSync(c).size > 0) {
      return c;
    }
  }

  const thumbDirIds = [];
  const addThumbDirId = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const safe = config.sanitizeIdentifier(raw, '');
    if (safe && !thumbDirIds.includes(safe)) thumbDirIds.push(safe);
    const safeLower = config.sanitizeIdentifier(raw.toLowerCase(), '');
    if (safeLower && !thumbDirIds.includes(safeLower)) thumbDirIds.push(safeLower);
  };

  addThumbDirId(storyboardId);
  if (sb.project && sb.project.series) {
    addThumbDirId(`${sb.project.series}_ep${String(sb.project.episode || 1).padStart(2, '0')}`);
  }
  addThumbDirId(sb.project_name);
  addThumbDirId(sb.series_id);
  addThumbDirId(sb.project && sb.project.id);

  const thumbBaseDir = path.resolve(projectDir, 'assets', 'thumbnails');
  for (const dirId of thumbDirIds) {
    const thumbAssetDir = path.resolve(thumbBaseDir, dirId);
    if (!config.isPathContained(thumbBaseDir, thumbAssetDir) || thumbAssetDir === thumbBaseDir) continue;
    const newestAssetThumb = findNewestImageInDir(thumbAssetDir);
    if (newestAssetThumb) return newestAssetThumb;
  }

  if (videoPath) {
    const dir = path.dirname(videoPath);
    const stem = path.basename(videoPath, path.extname(videoPath));
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
      const sibling = path.join(dir, `${stem}${ext}`);
      if (fs.existsSync(sibling) && fs.statSync(sibling).isFile() && fs.statSync(sibling).size > 0) {
        return sibling;
      }
    }
  }

  return null;
}

function writeThumbnailJpg({ sourceImage, videoPath, destJpgPath, extractFallbackThumbnail }) {
  lifecycle.assertSafeWriteTarget(destJpgPath);
  const tmpJpg = `${destJpgPath}.tmp.${process.pid}.${Date.now()}.jpg`;
  try {
    if (sourceImage) {
      const ext = path.extname(sourceImage).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg') {
        copyFileAtomically(sourceImage, destJpgPath);
        return destJpgPath;
      }
      try {
        lifecycle.runExecFileSync('ffmpeg', [
          '-nostdin',
          '-y',
          '-i', config.toWinPath(sourceImage),
          '-frames:v', '1',
          '-q:v', '2',
          config.toWinPath(tmpJpg)
        ], { stdio: ['ignore', 'pipe', 'ignore'], timeoutKind: 'ffprobe' });
        if (fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 0) {
          fs.renameSync(tmpJpg, destJpgPath);
          return destJpgPath;
        }
      } catch {
        // Fallback: copy original image bytes if ffmpeg conversion is unavailable
        copyFileAtomically(sourceImage, destJpgPath);
        return destJpgPath;
      }
    }

    if (extractFallbackThumbnail && videoPath && fs.existsSync(videoPath)) {
      try {
        lifecycle.runExecFileSync('ffmpeg', [
          '-nostdin',
          '-y',
          '-i', config.toWinPath(videoPath),
          '-frames:v', '1',
          '-q:v', '2',
          config.toWinPath(tmpJpg)
        ], { stdio: ['ignore', 'pipe', 'ignore'], timeoutKind: 'ffprobe' });
        if (fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 0) {
          fs.renameSync(tmpJpg, destJpgPath);
          return destJpgPath;
        }
      } catch {}
    }

    return null;
  } finally {
    try {
      if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg);
    } catch {}
  }
}

function sanitizeAttributionRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = sanitizeMetadataText(raw.source);
  const assetId = sanitizeMetadataText(raw.asset_id);
  const license = sanitizeMetadataText(raw.license);
  if (!source && !assetId && !license) return null;
  const out = {
    ...(raw.shot_id ? { shot_id: sanitizeMetadataText(raw.shot_id) } : {}),
    provider: sanitizeMetadataText(raw.provider || 'open-media') || 'open-media',
    source,
    asset_id: assetId,
    title: sanitizeMetadataText(raw.title),
    creator: sanitizeMetadataText(raw.creator),
    license,
    license_url: sanitizeMetadataText(raw.license_url),
    source_url: sanitizeMetadataText(raw.source_url),
    media_type: sanitizeMetadataText(raw.media_type),
    fetched_at: sanitizeMetadataText(raw.fetched_at)
  };
  return out;
}

function collectStagedAttributions({ attributions = null, storyboard = {}, storyboardId = null, rendersDir = config.RENDERS_DIR } = {}) {
  const combined = [];
  const seen = new Set();

  const pushRecord = (raw) => {
    const clean = sanitizeAttributionRecord(raw);
    if (!clean) return;
    const key = `${clean.shot_id || ''}|${clean.source}|${clean.asset_id}`;
    if (seen.has(key)) return;
    seen.add(key);
    combined.push(clean);
  };

  if (Array.isArray(attributions)) {
    for (const item of attributions) {
      pushRecord(item);
    }
    return combined;
  }

  if (rendersDir && fs.existsSync(rendersDir)) {
    const sb = storyboard || {};
    const candidateIds = [];
    const addId = (raw) => {
      if (!raw || typeof raw !== 'string') return;
      const safe = config.sanitizeIdentifier(raw, '');
      if (safe && !candidateIds.includes(safe)) candidateIds.push(safe);
    };
    addId(sb.series_id);
    addId(sb.project && sb.project.id);
    addId(sb.project_name);
    addId(storyboardId);

    for (const dirId of candidateIds) {
      const epRenderDir = path.resolve(rendersDir, dirId);
      if (!config.isPathContained(rendersDir, epRenderDir) || epRenderDir === path.resolve(rendersDir)) continue;
      if (!fs.existsSync(epRenderDir)) continue;
      const found = collectAttributionsFromDir(epRenderDir, sb.shots || [], { storyboard: sb });
      for (const rec of found) {
        pushRecord(rec);
      }
      break;
    }
  }

  return combined;
}

/**
 * Stage a publish-ready bundle (`video.mp4`, optional `thumbnail.jpg`, and sanitized `metadata.json`)
 * under `output/ready_to_publish/<channel>/<storyboardId>/` without calling any platform uploader.
 *
 * @param {object} options
 * @param {string} options.videoPath - Path to master video file
 * @param {object} [options.storyboard] - Parsed storyboard object
 * @param {string} [options.storyboardId] - Explicit storyboard identifier
 * @param {string} [options.channel] - Channel alias or identifier (defaults to 'default')
 * @param {string} [options.thumbnailPath] - Optional explicit thumbnail source path
 * @param {string} [options.title] - Optional title override
 * @param {string} [options.description] - Optional description override
 * @param {string[]} [options.tags] - Optional tags override
 * @param {string} [options.visibility] - Visibility metadata (e.g. 'private', 'unlisted', 'public', 'scheduled')
 * @param {string|null} [options.schedule] - Optional schedule string
 * @param {number|null} [options.durationSec] - Optional duration in seconds
 * @param {string|null} [options.artifactHash] - Optional SHA-256 hash of master video
 * @param {object[]|null} [options.attributions] - Optional open-media attribution records
 * @param {string} [options.rendersDir] - Override renders directory for attribution sidecar discovery
 * @param {string} [options.outputDir] - Override base output directory (defaults to config.OUTPUT_DIR)
 * @param {string} [options.projectDir] - Override project root (defaults to config.PROJECT_DIR)
 * @param {boolean} [options.extractFallbackThumbnail=true] - Extract frame from video if no thumbnail exists
 * @returns {{ dir: string, videoPath: string, thumbnailPath: string|null, metadataPath: string, metadata: object }}
 */
function stagePublishBundle(options = {}) {
  const {
    videoPath,
    storyboard = {},
    storyboardId: explicitStoryboardId = null,
    channel: explicitChannel = null,
    thumbnailPath = null,
    title: explicitTitle = null,
    description: explicitDescription = null,
    tags: explicitTags = null,
    visibility = null,
    schedule = undefined,
    durationSec = null,
    artifactHash = null,
    attributions = null,
    rendersDir = config.RENDERS_DIR,
    outputDir = config.OUTPUT_DIR,
    projectDir = config.PROJECT_DIR,
    extractFallbackThumbnail = true
  } = options;

  if (!videoPath || !fs.existsSync(videoPath) || !fs.statSync(videoPath).isFile()) {
    throw new Error(`[Stage Export Error] Master video file not found: ${videoPath}`);
  }
  if (path.extname(videoPath).toLowerCase() === '.json') {
    throw new Error(`[Stage Export Error] Expected a video file, not a JSON file: ${videoPath}`);
  }

  const sb = storyboard || {};
  const ytMeta = sb.youtube || {};
  const rawChannel = explicitChannel !== null && explicitChannel !== undefined
    ? explicitChannel
    : (ytMeta.channel || ytMeta.channel_id || sb.channel || null);
  const safeChannel = validateStagePathSegment(rawChannel, 'channel', 'default');

  const rawStoryboardId = explicitStoryboardId !== null && explicitStoryboardId !== undefined
    ? explicitStoryboardId
    : (sb.series_id || (sb.project && sb.project.id) || sb.project_name || path.basename(videoPath, path.extname(videoPath)));
  const safeStoryboardId = validateStagePathSegment(rawStoryboardId, 'storyboardId');

  const readyRoot = path.resolve(outputDir, 'ready_to_publish');
  const channelDir = path.resolve(readyRoot, safeChannel);
  const bundleDir = path.resolve(channelDir, safeStoryboardId);

  if (!config.isPathContained(readyRoot, channelDir) || channelDir === readyRoot) {
    throw new Error(`[Stage Export Error] Channel directory escapes ready_to_publish root: ${channelDir}`);
  }
  if (!config.isPathContained(readyRoot, bundleDir) || bundleDir === readyRoot || bundleDir === channelDir) {
    throw new Error(`[Stage Export Error] Bundle directory escapes ready_to_publish root: ${bundleDir}`);
  }

  // Do not fall back to global subtitles: they may belong to another episode.
  let vttSource = null;
  if (require('./subtitles').isWebVttEnabled(sb)) {
    const episodeId = config.sanitizeIdentifier(String(sb.series_id || (sb.project && sb.project.id) || sb.project_name || safeStoryboardId), 'storyboard');
    const episodeDir = path.resolve(rendersDir, episodeId);
    const candidate = path.join(episodeDir, 'subtitles.vtt');
    if (fs.existsSync(candidate)) {
      const realRenders = fs.realpathSync(rendersDir);
      if (fs.realpathSync(episodeDir) !== path.join(realRenders, episodeId) || !fs.lstatSync(candidate).isFile()) {
        throw new Error('[Stage Export Error] Unsafe episode WebVTT source');
      }
      vttSource = candidate;
    }
  }

  // A disabled or absent source cannot leave an earlier caption in this bundle.
  // Validate ownership before updating video, thumbnail or metadata.
  const ownedVtt = findOwnedStagedVtt({
    outputDir, bundleDir, channel: safeChannel, storyboardId: safeStoryboardId
  });
  const previousVtt = vttSource ? null : ownedVtt;

  fs.mkdirSync(bundleDir, { recursive: true });

  const destVideo = path.join(bundleDir, 'video.mp4');
  copyFileAtomically(videoPath, destVideo);

  const thumbSource = discoverThumbnailSource({
    thumbnailPath,
    storyboard: sb,
    storyboardId: safeStoryboardId,
    videoPath,
    projectDir
  });
  const destThumb = path.join(bundleDir, 'thumbnail.jpg');
  const stagedThumb = writeThumbnailJpg({
    sourceImage: thumbSource,
    videoPath,
    destJpgPath: destThumb,
    extractFallbackThumbnail
  });

  const stagedVtt = vttSource ? path.join(bundleDir, 'subtitles.vtt') : null;
  if (stagedVtt) copyFileAtomically(vttSource, stagedVtt, { baseDir: readyRoot });

  const resolvedTitle = sanitizeMetadataText(
    explicitTitle ||
    ytMeta.title ||
    sb.episode_title ||
    (sb.project && sb.project.title) ||
    sb.title ||
    safeStoryboardId
  );
  const resolvedDescription = sanitizeMetadataText(
    explicitDescription !== null && explicitDescription !== undefined
      ? explicitDescription
      : (ytMeta.description || sb.description || (sb.project && sb.project.series) || '')
  );
  const resolvedTags = normalizeTags(
    explicitTags !== null && explicitTags !== undefined
      ? explicitTags
      : (ytMeta.tags || sb.tags || (sb.tiktok && sb.tiktok.tags) || [])
  );

  const resolvedSchedule = schedule !== undefined
    ? (schedule ? sanitizeMetadataText(schedule) : null)
    : ((ytMeta.schedule || sb.schedule) ? sanitizeMetadataText(ytMeta.schedule || sb.schedule) : null);

  const stagedAttributions = collectStagedAttributions({
    attributions,
    storyboard: sb,
    storyboardId: safeStoryboardId,
    rendersDir
  });

  const metadata = {
    storyboardId: safeStoryboardId,
    channel: safeChannel,
    title: resolvedTitle,
    description: resolvedDescription,
    tags: resolvedTags,
    visibility: sanitizeMetadataText(visibility || (resolvedSchedule ? 'scheduled' : (ytMeta.visibility || 'private'))) || 'private',
    schedule: resolvedSchedule,
    durationSec: (typeof durationSec === 'number' && Number.isFinite(durationSec)) ? Number(durationSec.toFixed(3)) : null,
    artifactHash: artifactHash ? sanitizeMetadataText(artifactHash) : null,
    stagedAt: new Date().toISOString(),
    ...(stagedAttributions.length > 0 ? { attributions: stagedAttributions } : {}),
    artifacts: {
      video: 'video.mp4',
      thumbnail: stagedThumb ? 'thumbnail.jpg' : null,
      metadata: 'metadata.json',
      ...(stagedVtt ? { subtitles: 'subtitles.vtt' } : {})
    }
  };

  const destMeta = path.join(bundleDir, 'metadata.json');
  const backupPath = previousVtt ? archiveOwnedStagedVtt(previousVtt, outputDir) : null;
  try {
    lifecycle.writeFileAtomically(destMeta, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
  } catch (err) {
    if (backupPath) {
      try {
        // Do not overwrite a file that appeared while restaging; the backup is retained.
        fs.copyFileSync(backupPath, previousVtt.subtitlePath, fs.constants.COPYFILE_EXCL);
      } catch (restoreErr) {
        throw new Error(`[Stage Export Error] Failed to update metadata: ${err.message}. Previous WebVTT retained at ${backupPath}: ${restoreErr.message}`, { cause: err });
      }
    }
    throw err;
  }
  if (backupPath) console.log(`[-] Previous staged WebVTT preserved at: ${backupPath}`);

  return {
    dir: bundleDir,
    videoPath: destVideo,
    thumbnailPath: stagedThumb,
    metadataPath: destMeta,
    metadata
  };
}

module.exports = {
  validateStagePathSegment,
  sanitizeMetadataText,
  collectStagedAttributions,
  stagePublishBundle
};

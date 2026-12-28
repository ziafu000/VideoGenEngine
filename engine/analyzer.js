'use strict';

/**
 * engine/analyzer.js: 0-Dependency Headless Reference Video Analyzer (`./videogen analyze`).
 *
 * Completes the bidirectional Reference Video -> Storyboard-as-Code (`schema_v2.json`) -> Video
 * loop using pure Node.js (>=20, 0 npm runtime dependencies) and native `ffmpeg`/`ffprobe`:
 *   1. Probes video/audio container metadata via `ffprobe` (duration, dimensions, fps, codecs, audio).
 *   2. Runs a single-pass `ffmpeg` scan for scene-change boundaries (`select='gt(scene,T)',showinfo`)
 *      and optional audio pacing (`volumedetect` + `silencedetect` when an audio stream exists),
 *      with safe fallback to single-shot or bounded uniform slicing when 0 cuts are detected.
 *   3. Extracts one representative keyframe per shot into `<out>/keyframes/` and composes a tiled
 *      `contact_sheet.jpg` so coding agents (including compact local models) can inspect the entire
 *      video in a single image.
 *   4. Writes a strictly valid `schema_v2.json` skeleton storyboard (`--storyboard` or
 *      `<out>/storyboard.json`) ready for an AI agent to populate prompts and run via `videogen run`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const lifecycle = require('./lifecycle');
const capabilities = require('./capabilities');
const qc = require('./qc');
const { lintStoryboard } = require('./storyboard_validator');

const SCHEMA_ID = 'https://raw.githubusercontent.com/ziafu000/VideoGenEngine/main/examples/storyboards/schema_v2.json';
const DEFAULT_THRESHOLD = 0.3;
const DEFAULT_MAX_SHOTS = 24;
const UNIFORM_SLICE_TARGET_SEC = 6.0;
const SINGLE_SHOT_FALLBACK_MAX_SEC = 10.0;
const TILE_MARGIN = 4;
const TILE_PADDING = 4;
const TILE_BG_HEX = '#1a1a1a';
const SILENCE_NOISE_DB = '-40dB';
const SILENCE_MIN_DUR_SEC = 0.5;
const PATH_TRAVERSAL_SEGMENT_REGEX = /(?:^|[\\/])\.\.(?:$|[\\/])/;

const FFMPEG_NUM_RE = '([-+]?\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?)';
const SHOWINFO_PTS_RE = new RegExp(`pts_time:\\s*${FFMPEG_NUM_RE}`);
const MEAN_VOL_RE = new RegExp(`mean_volume:\\s*${FFMPEG_NUM_RE}\\s*dB`, 'i');
const MAX_VOL_RE = new RegExp(`max_volume:\\s*${FFMPEG_NUM_RE}\\s*dB`, 'i');

const ASPECT_TARGETS = Object.freeze([
  { label: '16:9', ratio: 16 / 9 },
  { label: '1:1', ratio: 1 },
  { label: '4:5', ratio: 4 / 5 },
  { label: '9:16', ratio: 9 / 16 }
]);

function roundMetric(val, decimals = 3) {
  if (!Number.isFinite(val)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

function clamp(val, lo, hi) {
  if (!Number.isFinite(val)) return lo;
  return Math.max(lo, Math.min(hi, val));
}

function toEven(n, min = 2) {
  const v = Math.max(min, Math.round(Number(n) || min));
  return v % 2 === 0 ? v : v + 1;
}

function createAnalyzeError(code, message, { fixHint = null, nextStep = null } = {}) {
  const err = new Error(message);
  err.code = code;
  err.fix_hint = fixHint;
  err.next_step = nextStep || './videogen analyze <video-path> [--out <dir>] [--storyboard <path>] [--threshold <0.0-1.0>] [--max-shots <n>] [--json]';
  return err;
}

function hasUnsafePathTraversal(rawPath) {
  if (typeof rawPath !== 'string') return true;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return true;
  if (trimmed === '..' || PATH_TRAVERSAL_SEGMENT_REGEX.test(trimmed)) return true;
  return false;
}

/**
 * Format a path for structured output: workspace-relative POSIX path when inside workspaceDir,
 * falling back to home-path masking when outside workspaceDir.
 * @param {string} targetPath
 * @param {string} [workspaceDir]
 * @returns {string}
 */
function formatDisplayPath(targetPath, workspaceDir = config.WORKSPACE_DIR) {
  const resolvedTarget = path.resolve(String(targetPath || ''));
  const resolvedWs = path.resolve(String(workspaceDir || config.WORKSPACE_DIR));
  const rel = path.relative(resolvedWs, resolvedTarget).replace(/\\/g, '/');
  if (rel === '') {
    return '.';
  }
  if (rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)) {
    return rel;
  }
  return capabilities.maskPathValue(resolvedTarget);
}

function neutralizePlaceholders(value) {
  let out = String(value || '');
  while (/\$\{[^}]+\}/.test(out)) {
    out = out.replace(/\$\{([^}]+)\}/g, '$1');
  }
  return out;
}

function isAttachedPicStream(stream) {
  return Boolean(stream && stream.disposition && Number(stream.disposition.attached_pic) === 1);
}

function extractStreamRotation(stream) {
  if (!stream || typeof stream !== 'object') return 0;
  if (Array.isArray(stream.side_data_list)) {
    for (const sd of stream.side_data_list) {
      if (sd && sd.rotation !== undefined && sd.rotation !== null) {
        const rot = Number(sd.rotation);
        if (Number.isFinite(rot)) return rot;
      }
    }
  }
  if (stream.tags && typeof stream.tags === 'object') {
    for (const [k, v] of Object.entries(stream.tags)) {
      if (String(k).toLowerCase() === 'rotate' && v !== undefined && v !== null) {
        const rot = Number(v);
        if (Number.isFinite(rot)) return rot;
      }
    }
  }
  return 0;
}

function assertSafeWritePath(targetPath, baseDir = null) {
  try {
    const opts = baseDir ? { baseDir } : {};
    lifecycle.assertSafeWriteTarget(targetPath, opts);
  } catch (err) {
    throw createAnalyzeError(
      'ANALYZE_UNSAFE_PATH',
      capabilities.maskPathValue(err.message),
      { fixHint: 'Choose non-symlink output paths inside your workspace or temp directory.' }
    );
  }
}

function assertSafeSubdirectory(dirPath, baseDir) {
  assertSafeWritePath(dirPath, baseDir);
  let stat = null;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw createAnalyzeError(
        'ANALYZE_INVALID_OUTPUT_DIR',
        `Cannot inspect output directory "${capabilities.maskPathValue(dirPath)}": ${capabilities.maskPathValue(err.message)}`,
        { fixHint: 'Choose a clean, writable --out directory.' }
      );
    }
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw createAnalyzeError(
        'ANALYZE_UNSAFE_PATH',
        `Refusing to use symlinked output subdirectory: "${capabilities.maskPathValue(dirPath)}".`,
        { fixHint: 'Remove the symlink or choose a clean --out directory.' }
      );
    }
    if (!stat.isDirectory()) {
      throw createAnalyzeError(
        'ANALYZE_INVALID_OUTPUT_DIR',
        `Output subdirectory target exists and is not a directory: "${capabilities.maskPathValue(dirPath)}".`,
        { fixHint: 'Remove the conflicting file or choose a clean --out directory.' }
      );
    }
  }
}

/**
 * Parse and validate `--threshold` in [0.0, 1.0].
 * @param {number|string|undefined|null} raw
 * @returns {number}
 */
function parseThreshold(raw) {
  if (raw === undefined || raw === null) return DEFAULT_THRESHOLD;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
      throw createAnalyzeError(
        'ANALYZE_INVALID_THRESHOLD',
        `Invalid --threshold "${raw}": expected a number between 0.0 and 1.0.`,
        { fixHint: 'Pass a threshold in [0.0, 1.0], e.g. --threshold 0.3' }
      );
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw createAnalyzeError(
        'ANALYZE_INVALID_THRESHOLD',
        `Invalid --threshold "${raw}": must be between 0.0 and 1.0 inclusive.`,
        { fixHint: 'Pass a threshold in [0.0, 1.0], e.g. --threshold 0.3' }
      );
    }
    return n;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_THRESHOLD',
      `Invalid --threshold "${raw}": must be a finite number between 0.0 and 1.0 inclusive.`,
      { fixHint: 'Pass a threshold in [0.0, 1.0], e.g. --threshold 0.3' }
    );
  }
  return raw;
}

/**
 * Parse and validate `--max-shots` as a positive integer >= 1.
 * @param {number|string|undefined|null} raw
 * @returns {number}
 */
function parseMaxShots(raw) {
  if (raw === undefined || raw === null) return DEFAULT_MAX_SHOTS;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw createAnalyzeError(
        'ANALYZE_INVALID_MAX_SHOTS',
        `Invalid --max-shots "${raw}": must be a positive integer (>= 1).`,
        { fixHint: 'Pass a positive integer, e.g. --max-shots 24' }
      );
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw createAnalyzeError(
        'ANALYZE_INVALID_MAX_SHOTS',
        `Invalid --max-shots "${raw}": must be a positive integer (>= 1).`,
        { fixHint: 'Pass a positive integer, e.g. --max-shots 24' }
      );
    }
    return n;
  }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_MAX_SHOTS',
      `Invalid --max-shots "${raw}": must be a positive integer (>= 1).`,
      { fixHint: 'Pass a positive integer, e.g. --max-shots 24' }
    );
  }
  return raw;
}

/**
 * Parse FFprobe rational frame rate string (e.g. "30000/1001" or "24/1") into a finite fps number.
 * @param {string|number|null|undefined} rawRate
 * @returns {number|null}
 */
function parseFrameRate(rawRate) {
  if (typeof rawRate === 'number') {
    return Number.isFinite(rawRate) && rawRate > 0 ? roundMetric(rawRate, 3) : null;
  }
  if (typeof rawRate !== 'string' || !rawRate.trim()) return null;
  const s = rawRate.trim();
  if (s.includes('/')) {
    const [numStr, denStr] = s.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return roundMetric(num / den, 3);
    }
    return null;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? roundMetric(n, 3) : null;
}

/**
 * Map arbitrary video dimensions to the closest allowed schema_v2 aspect_ratio
 * (`16:9`, `9:16`, `1:1`, `4:5`).
 * @param {number} width
 * @param {number} height
 * @returns {'16:9'|'9:16'|'1:1'|'4:5'}
 */
function mapAspectRatio(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return '16:9';
  }
  const ratio = width / height;
  // Prefer widescreen 16:9 for standard 4:3+ landscape sources on equidistant ties
  if (ratio > 1.25 && ratio < 1.35) {
    return '16:9';
  }
  let best = ASPECT_TARGETS[0];
  let bestDist = Infinity;
  for (const target of ASPECT_TARGETS) {
    const dist = Math.abs(Math.log(ratio / target.ratio));
    if (dist < bestDist) {
      bestDist = dist;
      best = target;
    }
  }
  return best.label;
}

/**
 * Map video dimensions (portrait or landscape) to an allowed schema_v2 resolution tier
 * (`360p`, `720p`, `1080p`, `4k`).
 * @param {number} width
 * @param {number} height
 * @returns {'360p'|'720p'|'1080p'|'4k'}
 */
function mapResolutionTier(width, height) {
  const shortSide = Math.min(Number(width) || 0, Number(height) || 0);
  if (shortSide >= 1800) return '4k';
  if (shortSide >= 900) return '1080p';
  if (shortSide >= 540) return '720p';
  return '360p';
}

/**
 * Extract video/audio metadata via `ffprobe` (argv-only, bounded timeout).
 * @param {string} resolvedVideoPath
 * @param {{ execFn?: Function }} [options]
 * @returns {object}
 */
function probeVideoMetadata(resolvedVideoPath, options = {}) {
  const execFn = typeof options.execFn === 'function' ? options.execFn : lifecycle.runExecFileSync;
  let stat;
  try {
    stat = fs.statSync(resolvedVideoPath);
  } catch (err) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_INPUT',
      `Cannot stat input video: ${capabilities.maskPathValue(err.message)}`
    );
  }

  let raw;
  try {
    raw = execFn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,duration,channels,sample_rate,pix_fmt:stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=rotate',
      '-show_entries', 'format=format_name,duration,size',
      '-of', 'json',
      config.toWinPath(resolvedVideoPath)
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeoutKind: 'ffprobe'
    });
  } catch (err) {
    const msg = (err && err.stderr ? String(err.stderr).trim() : '') || (err && err.message ? err.message : String(err));
    throw createAnalyzeError(
      'ANALYZE_FFPROBE_FAILED',
      `ffprobe failed to inspect video container: ${capabilities.maskPathValue(msg)}`,
      { fixHint: 'Verify ffprobe is installed on PATH and the input file is a valid video container.' }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(String(raw || '{}'));
  } catch {
    throw createAnalyzeError(
      'ANALYZE_FFPROBE_FAILED',
      'ffprobe returned unreadable JSON metadata.'
    );
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find(s => s && s.codec_type === 'video' && !isAttachedPicStream(s)) || null;
  const audioStream = streams.find(s => s && s.codec_type === 'audio') || null;

  if (!videoStream) {
    throw createAnalyzeError(
      'ANALYZE_NO_VIDEO_STREAM',
      'Input media file contains no video stream.',
      { fixHint: 'Pass a valid video file (e.g. .mp4, .mov, .mkv, .webm) containing a video track.' }
    );
  }

  const codedWidth = Number(videoStream.width) || 0;
  const codedHeight = Number(videoStream.height) || 0;
  const rotation = extractStreamRotation(videoStream);
  const swapDims = Math.abs(Math.round(rotation)) % 180 === 90;
  const width = swapDims ? codedHeight : codedWidth;
  const height = swapDims ? codedWidth : codedHeight;
  const videoStreamIndex = videoStream.index !== undefined && videoStream.index !== null && Number.isInteger(Number(videoStream.index)) && Number(videoStream.index) >= 0
    ? Number(videoStream.index)
    : null;
  const audioStreamIndex = audioStream && audioStream.index !== undefined && audioStream.index !== null && Number.isInteger(Number(audioStream.index)) && Number(audioStream.index) >= 0
    ? Number(audioStream.index)
    : null;
  const formatDuration = parseFloat(parsed.format && parsed.format.duration);
  const videoDuration = parseFloat(videoStream.duration);
  const durationSec = Number.isFinite(formatDuration) && formatDuration > 0
    ? roundMetric(formatDuration, 3)
    : (Number.isFinite(videoDuration) && videoDuration > 0 ? roundMetric(videoDuration, 3) : 0);

  if (width <= 0 || height <= 0) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_VIDEO',
      `Input video has invalid dimensions (${width}x${height}).`
    );
  }
  if (durationSec <= 0) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_VIDEO',
      `Input video duration must be positive (got ${durationSec}s).`
    );
  }

  const rawFps = parseFrameRate(videoStream.avg_frame_rate) || parseFrameRate(videoStream.r_frame_rate) || 24;
  const fps = clamp(rawFps, 1, 240);

  return {
    duration_sec: durationSec,
    width,
    height,
    rotation,
    fps,
    aspect_ratio: mapAspectRatio(width, height),
    resolution: mapResolutionTier(width, height),
    video_codec: videoStream.codec_name || null,
    audio_codec: audioStream ? (audioStream.codec_name || null) : null,
    has_audio: Boolean(audioStream),
    video_stream_index: videoStreamIndex,
    audio_stream_index: audioStreamIndex,
    audio_channels: audioStream && Number(audioStream.channels) > 0 ? Number(audioStream.channels) : null,
    audio_sample_rate: audioStream && Number(audioStream.sample_rate) > 0 ? Number(audioStream.sample_rate) : null,
    pix_fmt: videoStream.pix_fmt || null,
    format_name: (parsed.format && parsed.format.format_name) || null,
    size_bytes: stat.size
  };
}

/**
 * Parse FFmpeg `showinfo` stderr output emitted after `select='gt(scene,T)'` into cut timestamps.
 * @param {string} stderr
 * @returns {number[]}
 */
function parseSceneCutTimestamps(stderr) {
  const lines = String(stderr || '').split(/\r?\n/);
  const cuts = [];
  for (const line of lines) {
    if (!line.includes('showinfo') || !line.includes('pts_time:')) continue;
    const m = line.match(SHOWINFO_PTS_RE);
    if (m) {
      const t = parseFloat(m[1]);
      if (Number.isFinite(t) && t > 0) {
        cuts.push(t);
      }
    }
  }
  return cuts;
}

/**
 * Parse FFmpeg `volumedetect` stderr lines into mean/max dB values.
 * @param {string} stderr
 * @returns {{ mean_volume_db: number|null, max_volume_db: number|null }}
 */
function parseVolumeDetect(stderr) {
  const text = String(stderr || '');
  const meanMatch = text.match(MEAN_VOL_RE);
  const maxMatch = text.match(MAX_VOL_RE);
  const meanVal = meanMatch ? parseFloat(meanMatch[1]) : NaN;
  const maxVal = maxMatch ? parseFloat(maxMatch[1]) : NaN;
  return {
    mean_volume_db: Number.isFinite(meanVal) ? roundMetric(meanVal, 2) : null,
    max_volume_db: Number.isFinite(maxVal) ? roundMetric(maxVal, 2) : null
  };
}

/**
 * Build bounded, non-overlapping shot segments covering [0, durationSec] from detected scene cuts,
 * with safe fallback to single-shot or bounded uniform slicing when no cuts are detected.
 *
 * @param {number[]} rawCuts
 * @param {number} durationSec
 * @param {{ maxShots?: number }} [options]
 * @returns {{ method: string, raw_cuts_detected: number, truncated_to_max_shots: boolean, segments: Array<{ start_sec: number, end_sec: number, duration_sec: number }> }}
 */
function buildShotSegments(rawCuts, durationSec, options = {}) {
  const maxShots = parseMaxShots(options.maxShots);
  const safeDur = Math.max(0.001, Number(durationSec) || 0.001);
  const minEdgeSec = Math.min(0.15, safeDur * 0.1);
  const minGapSec = Math.min(0.25, safeDur / Math.max(2, maxShots * 2));

  const sorted = (Array.isArray(rawCuts) ? rawCuts : [])
    .filter(t => Number.isFinite(t) && t > minEdgeSec && t < (safeDur - minEdgeSec))
    .sort((a, b) => a - b);

  const filteredCuts = [];
  for (const t of sorted) {
    if (filteredCuts.length === 0 || (t - filteredCuts[filteredCuts.length - 1]) >= minGapSec) {
      filteredCuts.push(t);
    }
  }

  let method = 'scene_detect';
  let truncated = false;
  let intervals = [];

  if (filteredCuts.length > 0) {
    let workingCuts = filteredCuts;
    const preCap = Math.max(maxShots * 10, 400);
    if (workingCuts.length > preCap) {
      const sampled = [];
      const stride = workingCuts.length / preCap;
      for (let i = 0; i < preCap; i++) {
        sampled.push(workingCuts[Math.floor(i * stride)]);
      }
      workingCuts = sampled;
    }

    let prev = 0;
    for (const c of workingCuts) {
      intervals.push({ start: prev, end: c });
      prev = c;
    }
    intervals.push({ start: prev, end: safeDur });

    if (intervals.length > maxShots) {
      truncated = true;
      if (maxShots === 1) {
        intervals = [{ start: 0, end: safeDur }];
      } else {
        // Iteratively merge the shortest segment into its shorter neighbor to preserve major scenes
        while (intervals.length > maxShots) {
          let minIdx = 0;
          let minLen = Infinity;
          for (let i = 0; i < intervals.length; i++) {
            const len = intervals[i].end - intervals[i].start;
            if (len < minLen) {
              minLen = len;
              minIdx = i;
            }
          }
          if (minIdx === 0) {
            intervals[1].start = intervals[0].start;
            intervals.splice(0, 1);
          } else if (minIdx === intervals.length - 1) {
            intervals[minIdx - 1].end = intervals[minIdx].end;
            intervals.splice(minIdx, 1);
          } else {
            const leftLen = intervals[minIdx - 1].end - intervals[minIdx - 1].start;
            const rightLen = intervals[minIdx + 1].end - intervals[minIdx + 1].start;
            if (leftLen <= rightLen) {
              intervals[minIdx - 1].end = intervals[minIdx].end;
            } else {
              intervals[minIdx + 1].start = intervals[minIdx].start;
            }
            intervals.splice(minIdx, 1);
          }
        }
      }
    }
  } else if (maxShots === 1 || safeDur <= SINGLE_SHOT_FALLBACK_MAX_SEC) {
    method = 'fallback_single_shot';
    intervals = [{ start: 0, end: safeDur }];
  } else {
    method = 'fallback_uniform';
    const sliceCount = Math.min(maxShots, Math.max(2, Math.round(safeDur / UNIFORM_SLICE_TARGET_SEC)));
    const step = safeDur / sliceCount;
    for (let i = 0; i < sliceCount; i++) {
      const start = i * step;
      const end = i === sliceCount - 1 ? safeDur : (i + 1) * step;
      intervals.push({ start, end });
    }
  }

  const segments = intervals.map((iv, idx) => {
    const startSec = idx === 0 ? 0 : roundMetric(iv.start, 3);
    const endSec = idx === intervals.length - 1 ? roundMetric(safeDur, 3) : roundMetric(iv.end, 3);
    const durSec = roundMetric(Math.max(0.001, endSec - startSec), 3);
    return {
      start_sec: startSec,
      end_sec: endSec,
      duration_sec: durSec
    };
  });

  return {
    method,
    raw_cuts_detected: filteredCuts.length,
    truncated_to_max_shots: truncated,
    segments
  };
}

/**
 * Compute deterministic tiled contact sheet geometry for 1..N shots.
 * @param {number} shotCount
 * @param {number} videoWidth
 * @param {number} videoHeight
 * @returns {{ rows: number, cols: number, tileWidth: number, tileHeight: number, sheetWidth: number, sheetHeight: number }}
 */
function computeContactSheetLayout(shotCount, videoWidth, videoHeight) {
  const count = Math.max(1, Math.floor(Number(shotCount) || 1));
  let cols;
  if (count === 1) cols = 1;
  else if (count <= 3) cols = count;
  else if (count === 4) cols = 2;
  else if (count <= 9) cols = 3;
  else if (count <= 16) cols = 4;
  else if (count <= 25) cols = 5;
  else cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);

  const w = Number(videoWidth) > 0 ? Number(videoWidth) : 16;
  const h = Number(videoHeight) > 0 ? Number(videoHeight) : 9;
  const ratio = w / h;

  let tileWidth;
  let tileHeight;
  if (ratio >= 1) {
    tileWidth = toEven(clamp(Math.floor(1920 / cols), 240, 480), 64);
    tileHeight = toEven(clamp(Math.round(tileWidth / ratio), 136, 480), 64);
  } else {
    tileWidth = toEven(clamp(Math.floor(1440 / cols), 180, 360), 64);
    tileHeight = toEven(clamp(Math.round(tileWidth / ratio), 240, 640), 64);
  }

  const sheetWidth = cols * tileWidth + Math.max(0, cols - 1) * TILE_PADDING + 2 * TILE_MARGIN;
  const sheetHeight = rows * tileHeight + Math.max(0, rows - 1) * TILE_PADDING + 2 * TILE_MARGIN;

  return {
    rows,
    cols,
    tileWidth,
    tileHeight,
    sheetWidth,
    sheetHeight
  };
}

function resolveDefaultOutDir(resolvedVideoPath, workspaceDir) {
  const stem = config.sanitizeIdentifier(
    path.basename(resolvedVideoPath, path.extname(resolvedVideoPath)),
    'video'
  );
  const hash = crypto.createHash('sha256');
  let sig = resolvedVideoPath;
  try {
    const st = fs.statSync(resolvedVideoPath);
    sig = `${resolvedVideoPath}:${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {}
  hash.update(sig);
  const digest = hash.digest('hex').slice(0, 10);
  return path.join(workspaceDir, 'renders', 'analysis', `${stem}_${digest}`);
}

/**
 * Extract a representative JPEG keyframe for a single shot with fast-seek -> accurate-seek -> frame-0 fallback.
 */
function extractShotKeyframe(resolvedVideoPath, targetSec, outJpgPath, spawnFn, options = {}) {
  const winIn = config.toWinPath(resolvedVideoPath);
  const winOut = config.toWinPath(outJpgPath);
  const tsStr = roundMetric(Math.max(0, targetSec), 3).toFixed(3);
  const videoStreamIndex = options && Number.isInteger(options.videoStreamIndex) && options.videoStreamIndex >= 0
    ? options.videoStreamIndex
    : null;
  const mapArgs = videoStreamIndex !== null ? ['-map', `0:${videoStreamIndex}`] : [];

  const attempts = [
    ['-nostdin', '-y', '-v', 'error', '-ss', tsStr, '-i', winIn, ...mapArgs, '-frames:v', '1', '-q:v', '2', '-update', '1', winOut],
    ['-nostdin', '-y', '-v', 'error', '-i', winIn, '-ss', tsStr, ...mapArgs, '-frames:v', '1', '-q:v', '2', '-update', '1', winOut],
    ['-nostdin', '-y', '-v', 'error', '-i', winIn, ...mapArgs, '-frames:v', '1', '-q:v', '2', '-update', '1', winOut]
  ];

  let lastErr = '';
  for (const args of attempts) {
    const res = spawnFn('ffmpeg', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeoutKind: 'ffmpeg'
    });
    if (res && !res.error && res.status === 0 && fs.existsSync(outJpgPath) && fs.statSync(outJpgPath).size > 0) {
      return;
    }
    lastErr = (res && res.error && res.error.message)
      || (res && res.stderr ? String(res.stderr).trim() : '')
      || `ffmpeg exited with status ${res ? res.status : 'unknown'}`;
  }

  throw createAnalyzeError(
    'ANALYZE_KEYFRAME_FAILED',
    `Failed to extract keyframe at ${tsStr}s: ${capabilities.maskPathValue(lastErr)}`,
    { fixHint: 'Verify ffmpeg can decode all video frames in the input file.' }
  );
}

/**
 * Compose extracted shot keyframes into a single tiled `contact_sheet.jpg` atomically.
 */
function buildContactSheet({ keyframesDir, padWidth, shotCount, layout, outPath, spawnFn }) {
  const rawWinDir = config.toWinPath(keyframesDir);
  const sep = rawWinDir.includes('\\') ? '\\' : '/';
  const escapedDir = rawWinDir.replace(/%/g, '%%').replace(/[\\/]+$/, '');
  const pattern = `${escapedDir}${sep}shot_%0${padWidth}d.jpg`;
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}.jpg`;

  const vf = [
    `trim=end_frame=${shotCount}`,
    `scale=${layout.tileWidth}:${layout.tileHeight}:force_original_aspect_ratio=decrease:flags=lanczos`,
    `pad=${layout.tileWidth}:${layout.tileHeight}:(ow-iw)/2:(oh-ih)/2:color=${TILE_BG_HEX}`,
    'setsar=1',
    `tile=${layout.cols}x${layout.rows}:padding=${TILE_PADDING}:margin=${TILE_MARGIN}:color=${TILE_BG_HEX}`
  ].join(',');

  const args = [
    '-nostdin', '-y', '-v', 'error',
    '-framerate', '1',
    '-start_number', '1',
    '-i', pattern,
    '-vf', vf,
    '-frames:v', '1',
    '-q:v', '3',
    '-update', '1',
    config.toWinPath(tmpPath)
  ];

  try {
    const res = spawnFn('ffmpeg', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeoutKind: 'ffmpeg'
    });
    if (!res || res.error || res.status !== 0 || !fs.existsSync(tmpPath) || fs.statSync(tmpPath).size <= 0) {
      const errMsg = (res && res.error && res.error.message)
        || (res && res.stderr ? String(res.stderr).trim() : '')
        || `ffmpeg exited with status ${res ? res.status : 'unknown'}`;
      throw createAnalyzeError(
        'ANALYZE_CONTACT_SHEET_FAILED',
        `Failed to compose tiled contact sheet: ${capabilities.maskPathValue(errMsg)}`
      );
    }
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Construct a strictly valid `schema_v2.json` skeleton storyboard from analyzed video metadata & shots.
 * Uses clean non-`${...}` descriptive placeholder prompts so `assertValidStoryboard` and
 * `videogen validate` pass with 0 errors and 0 warnings out of the box.
 */
function buildSkeletonStoryboard({
  resolvedVideoPath,
  metadata,
  detection,
  audio,
  shots,
  contactSheetDisplayPath,
  workspaceDir
}) {
  const rawStem = path.basename(resolvedVideoPath, path.extname(resolvedVideoPath));
  const safeStem = config.sanitizeIdentifier(rawStem, 'reference_video');
  const projectSlug = config.sanitizeIdentifier(`analyzed_${safeStem}`, 'analyzed_reference');
  const humanTitle = neutralizePlaceholders(rawStem).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Reference Video';
  const hasActiveAudio = Boolean(metadata.has_audio);

  const avgDurationSec = roundMetric(
    Math.max(0.001, metadata.duration_sec / Math.max(1, shots.length)),
    3
  );

  const geometry = {
    aspect_ratio: metadata.aspect_ratio,
    resolution: metadata.resolution,
    fps: metadata.fps
  };
  if (metadata.width >= 64 && metadata.height >= 64) {
    geometry.output_resolution = {
      width: Math.round(metadata.width),
      height: Math.round(metadata.height)
    };
  }

  const storyboard = {
    $schema: SCHEMA_ID,
    version: '2.0',
    project_name: projectSlug,
    title: `${humanTitle} (Analyzed Skeleton)`,
    ...(hasActiveAudio ? {} : { mode: 'cinema_silent', tts: false }),
    geometry,
    timeline: {
      shots_count: shots.length,
      duration_per_shot_sec: avgDurationSec,
      total_duration_sec: metadata.duration_sec
    },
    visuals: {
      provider: 'gemini',
      model: 'gemini-omni-1.2-flash',
      pacing: 'motion_video',
      style: 'reference_recreation'
    },
    ...(hasActiveAudio ? {
      voice: {
        provider: 'auto',
        language: 'en',
        target_density_wps: 2.5
      }
    } : {}),
    subtitles: {
      enabled: false,
      hardsub: false,
      style: 'clean'
    },
    audio_mix: {
      voice_volume: hasActiveAudio ? 1.0 : 0,
      sfx_volume: 0.35,
      bgm_volume: 0
    },
    distribution: {
      mode: 'stage_only',
      targets: ['stage_only']
    },
    analysis: {
      source_video: neutralizePlaceholders(formatDisplayPath(resolvedVideoPath, workspaceDir)),
      contact_sheet: neutralizePlaceholders(contactSheetDisplayPath),
      threshold: detection.threshold,
      detection_mode: detection.method,
      has_audio: metadata.has_audio,
      ...(audio ? {
        mean_volume_db: audio.mean_volume_db,
        max_volume_db: audio.max_volume_db,
        silence_ratio: audio.silence_ratio
      } : {})
    },
    shots: shots.map((s) => {
      const shotObj = {
        id: s.id,
        duration_sec: s.duration_sec,
        start_sec: s.start_sec,
        end_sec: s.end_sec,
        keyframe: neutralizePlaceholders(s.keyframe_path),
        prompt: `TODO: Describe ${s.id} (${s.start_sec.toFixed(2)}s - ${s.end_sec.toFixed(2)}s) from contact_sheet.jpg tile #${s.index} — visual subject, action, camera movement, lighting, and atmosphere. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. AUDIO: SFX ONLY.`
      };
      if (hasActiveAudio) {
        shotObj.voice = {
          speaker: 'narrator',
          text: '',
          voice_delay_sec: 0
        };
      }
      return shotObj;
    })
  };

  return storyboard;
}

/**
 * Analyze a reference video headlessly using FFprobe + FFmpeg and emit keyframes,
 * a tiled `contact_sheet.jpg`, `analysis.json`, and a valid `schema_v2.json` skeleton storyboard.
 *
 * @param {string} videoPath
 * @param {object} [options={}]
 * @param {string|null} [options.out=null]
 * @param {string|null} [options.storyboard=null]
 * @param {number|string} [options.threshold=0.3]
 * @param {number|string} [options.maxShots=24]
 * @param {string} [options.workspaceDir]
 * @param {Function} [options.execFn]
 * @param {Function} [options.spawnFn]
 * @returns {object}
 */
function analyzeVideo(videoPath, options = {}) {
  const workspaceDir = path.resolve(options.workspaceDir || config.WORKSPACE_DIR);
  const execFn = typeof options.execFn === 'function' ? options.execFn : lifecycle.runExecFileSync;
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : lifecycle.runSpawnSync;

  // 1. Validate inputs & flags up front
  if (!videoPath || typeof videoPath !== 'string' || !videoPath.trim()) {
    throw createAnalyzeError(
      'ANALYZE_MISSING_ARGUMENT',
      'Missing required <video-path> argument.',
      { fixHint: 'Run: ./videogen analyze <video-path> [--out <dir>] [--storyboard <path>] [--threshold <0.0-1.0>] [--max-shots <n>] [--json]' }
    );
  }

  const rawVideo = videoPath.trim();
  if (hasUnsafePathTraversal(rawVideo)) {
    throw createAnalyzeError(
      'ANALYZE_UNSAFE_PATH',
      `Unsafe video path rejected (path traversal or null byte): "${capabilities.maskPathValue(rawVideo)}".`,
      { fixHint: 'Pass a clean relative or absolute path without ".." segments.' }
    );
  }

  const threshold = parseThreshold(options.threshold);
  const maxShots = parseMaxShots(options.maxShots);

  const resolvedVideo = path.isAbsolute(rawVideo) ? path.resolve(rawVideo) : path.resolve(workspaceDir, rawVideo);
  if (!fs.existsSync(resolvedVideo)) {
    throw createAnalyzeError(
      'ANALYZE_INPUT_NOT_FOUND',
      `Input video not found: "${capabilities.maskPathValue(rawVideo)}".`,
      { fixHint: 'Check the video file path and re-run ./videogen analyze.' }
    );
  }

  let videoStat;
  try {
    videoStat = fs.statSync(resolvedVideo);
  } catch (err) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_INPUT',
      `Cannot stat input video: ${capabilities.maskPathValue(err.message)}`
    );
  }
  if (!videoStat.isFile() || videoStat.size <= 0) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_INPUT',
      `Input video must be a non-empty regular file: "${capabilities.maskPathValue(rawVideo)}".`,
      { fixHint: 'Pass a valid video file path, not a directory or empty file.' }
    );
  }
  try {
    fs.accessSync(resolvedVideo, fs.constants.R_OK);
  } catch {
    throw createAnalyzeError(
      'ANALYZE_INVALID_INPUT',
      `Input video is not readable: "${capabilities.maskPathValue(rawVideo)}".`
    );
  }

  // Validate & resolve --out directory
  let resolvedOutDir;
  if (options.out !== undefined && options.out !== null && String(options.out).trim() !== '') {
    const rawOut = String(options.out).trim();
    if (hasUnsafePathTraversal(rawOut)) {
      throw createAnalyzeError(
        'ANALYZE_UNSAFE_PATH',
        `Unsafe --out path rejected (path traversal or null byte): "${capabilities.maskPathValue(rawOut)}".`,
        { fixHint: 'Specify a clean directory path without ".." traversal segments.' }
      );
    }
    resolvedOutDir = path.isAbsolute(rawOut) ? path.resolve(rawOut) : path.resolve(workspaceDir, rawOut);
  } else {
    resolvedOutDir = resolveDefaultOutDir(resolvedVideo, workspaceDir);
  }

  let outLstat = null;
  try {
    outLstat = fs.lstatSync(resolvedOutDir);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw createAnalyzeError(
        'ANALYZE_INVALID_OUTPUT_DIR',
        `Cannot inspect --out directory: ${capabilities.maskPathValue(err.message)}`,
        { fixHint: 'Pass a directory path to --out.' }
      );
    }
  }
  if (outLstat) {
    let isDir = outLstat.isDirectory();
    if (outLstat.isSymbolicLink()) {
      try {
        isDir = fs.statSync(resolvedOutDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      throw createAnalyzeError(
        'ANALYZE_INVALID_OUTPUT_DIR',
        `--out target exists and is not a directory: "${capabilities.maskPathValue(resolvedOutDir)}".`,
        { fixHint: 'Pass a directory path to --out.' }
      );
    }
  }

  // Validate & resolve --storyboard path
  let resolvedStoryboardPath;
  if (options.storyboard !== undefined && options.storyboard !== null && String(options.storyboard).trim() !== '') {
    const rawSb = String(options.storyboard).trim();
    if (hasUnsafePathTraversal(rawSb)) {
      throw createAnalyzeError(
        'ANALYZE_UNSAFE_PATH',
        `Unsafe --storyboard path rejected (path traversal or null byte): "${capabilities.maskPathValue(rawSb)}".`,
        { fixHint: 'Specify a clean storyboard file path without ".." traversal segments.' }
      );
    }
    resolvedStoryboardPath = path.isAbsolute(rawSb) ? path.resolve(rawSb) : path.resolve(workspaceDir, rawSb);
  } else {
    resolvedStoryboardPath = path.join(resolvedOutDir, 'storyboard.json');
  }

  if (fs.existsSync(resolvedStoryboardPath) && fs.statSync(resolvedStoryboardPath).isDirectory()) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_STORYBOARD_PATH',
      `--storyboard target is a directory: "${capabilities.maskPathValue(resolvedStoryboardPath)}".`,
      { fixHint: 'Pass a JSON file path to --storyboard (e.g. storyboards/ref_video.json).' }
    );
  }

  const contactSheetPath = path.join(resolvedOutDir, 'contact_sheet.jpg');
  const analysisJsonPath = path.join(resolvedOutDir, 'analysis.json');
  const keyframesDir = path.join(resolvedOutDir, 'keyframes');
  const sbBaseDir = config.isPathContained(resolvedOutDir, resolvedStoryboardPath) ? resolvedOutDir : null;

  assertSafeWritePath(contactSheetPath, resolvedOutDir);
  assertSafeWritePath(analysisJsonPath, resolvedOutDir);
  assertSafeWritePath(resolvedStoryboardPath, sbBaseDir);
  assertSafeSubdirectory(keyframesDir, resolvedOutDir);

  // 2. FFprobe metadata extraction
  const metadata = probeVideoMetadata(resolvedVideo, { execFn });

  // 3. Single-pass FFmpeg shot boundary detection + audio volume/silence pacing
  const ffmpegScanArgs = [
    '-nostdin',
    '-v', 'info',
    '-i', config.toWinPath(resolvedVideo)
  ];
  if (metadata.video_stream_index !== null && metadata.video_stream_index !== undefined) {
    ffmpegScanArgs.push('-map', `0:${metadata.video_stream_index}`);
  }
  ffmpegScanArgs.push('-vf', `setpts=PTS-STARTPTS,select='gt(scene,${threshold})',showinfo`);
  if (metadata.has_audio) {
    if (metadata.audio_stream_index !== null && metadata.audio_stream_index !== undefined) {
      ffmpegScanArgs.push('-map', `0:${metadata.audio_stream_index}`);
    } else if (metadata.video_stream_index !== null && metadata.video_stream_index !== undefined) {
      ffmpegScanArgs.push('-map', '0:a:0');
    }
    ffmpegScanArgs.push('-af', `asetpts=PTS-STARTPTS,volumedetect,silencedetect=n=${SILENCE_NOISE_DB}:d=${SILENCE_MIN_DUR_SEC}`);
  } else {
    ffmpegScanArgs.push('-an');
  }
  ffmpegScanArgs.push('-f', 'null', '-');

  const scanRes = spawnFn('ffmpeg', ffmpegScanArgs, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'ignore', 'pipe'],
    timeoutKind: 'ffmpeg'
  });

  if (!scanRes || scanRes.error || scanRes.status !== 0) {
    const errMsg = (scanRes && scanRes.error && scanRes.error.message)
      || (scanRes && scanRes.stderr ? String(scanRes.stderr).trim().split(/\r?\n/).slice(-3).join(' | ') : '')
      || `ffmpeg exited with status ${scanRes ? scanRes.status : 'unknown'}`;
    throw createAnalyzeError(
      'ANALYZE_FFMPEG_FAILED',
      `FFmpeg analysis pass failed: ${capabilities.maskPathValue(errMsg)}`,
      { fixHint: 'Ensure ffmpeg is installed and the input video file is not corrupted.' }
    );
  }

  const stderr = String(scanRes.stderr || '');
  const rawCuts = parseSceneCutTimestamps(stderr);
  const segResult = buildShotSegments(rawCuts, metadata.duration_sec, { maxShots });

  let audioSummary = null;
  if (metadata.has_audio) {
    const vol = parseVolumeDetect(stderr);
    const silence = qc.parseSilenceDetect(stderr, metadata.duration_sec);
    audioSummary = {
      has_audio: true,
      codec: metadata.audio_codec,
      channels: metadata.audio_channels,
      sample_rate: metadata.audio_sample_rate,
      mean_volume_db: vol.mean_volume_db,
      max_volume_db: vol.max_volume_db,
      silence_total_sec: silence.totalSec,
      silence_ratio: silence.ratio,
      active_ratio: roundMetric(clamp(1 - silence.ratio, 0, 1), 4),
      silence_segments: silence.intervals
    };
  }

  // 4. Prepare output directories & extract per-shot keyframes
  assertSafeSubdirectory(keyframesDir, resolvedOutDir);
  fs.mkdirSync(keyframesDir, { recursive: true });
  const sbParentDir = path.dirname(resolvedStoryboardPath);
  if (fs.existsSync(sbParentDir) && !fs.statSync(sbParentDir).isDirectory()) {
    throw createAnalyzeError(
      'ANALYZE_INVALID_STORYBOARD_PATH',
      `--storyboard parent path exists and is not a directory: "${capabilities.maskPathValue(sbParentDir)}".`,
      { fixHint: 'Pass a JSON file path inside a valid directory to --storyboard.' }
    );
  }
  fs.mkdirSync(sbParentDir, { recursive: true });
  assertSafeSubdirectory(keyframesDir, resolvedOutDir);
  assertSafeWritePath(contactSheetPath, resolvedOutDir);
  assertSafeWritePath(analysisJsonPath, resolvedOutDir);
  assertSafeWritePath(resolvedStoryboardPath, sbBaseDir);

  // Clean stale shot_*.jpg keyframes from any prior run in the same --out directory
  for (const entry of fs.readdirSync(keyframesDir)) {
    if (/^shot_\d+\.jpg$/i.test(entry)) {
      const entryPath = path.join(keyframesDir, entry);
      assertSafeWritePath(entryPath, resolvedOutDir);
      try {
        const entryStat = fs.lstatSync(entryPath);
        if (entryStat.isFile() || entryStat.isSymbolicLink()) {
          fs.unlinkSync(entryPath);
        }
      } catch {}
    }
  }

  const padWidth = Math.max(2, String(segResult.segments.length).length);
  const shots = [];
  for (let i = 0; i < segResult.segments.length; i++) {
    const seg = segResult.segments[i];
    const index = i + 1;
    const id = `shot_${String(index).padStart(padWidth, '0')}`;
    const keyframeTimeSec = roundMetric(
      clamp(seg.start_sec + seg.duration_sec * 0.5, 0, Math.max(0, metadata.duration_sec - 0.01)),
      3
    );
    const kfAbsPath = path.join(keyframesDir, `${id}.jpg`);
    assertSafeWritePath(kfAbsPath, resolvedOutDir);
    extractShotKeyframe(resolvedVideo, keyframeTimeSec, kfAbsPath, spawnFn, {
      videoStreamIndex: metadata.video_stream_index
    });

    shots.push({
      id,
      index,
      start_sec: seg.start_sec,
      end_sec: seg.end_sec,
      duration_sec: seg.duration_sec,
      keyframe_time_sec: keyframeTimeSec,
      keyframe_path: formatDisplayPath(kfAbsPath, workspaceDir)
    });
  }

  // 5. Compose tiled contact_sheet.jpg
  const layout = computeContactSheetLayout(shots.length, metadata.width, metadata.height);
  buildContactSheet({
    keyframesDir,
    padWidth,
    shotCount: shots.length,
    layout,
    outPath: contactSheetPath,
    spawnFn
  });

  const tiles = shots.map((s, i) => {
    const row = Math.floor(i / layout.cols);
    const col = i % layout.cols;
    return {
      shot_id: s.id,
      index: s.index,
      row,
      col,
      x: TILE_MARGIN + col * (layout.tileWidth + TILE_PADDING),
      y: TILE_MARGIN + row * (layout.tileHeight + TILE_PADDING),
      width: layout.tileWidth,
      height: layout.tileHeight,
      start_sec: s.start_sec,
      end_sec: s.end_sec,
      keyframe_time_sec: s.keyframe_time_sec,
      keyframe_path: s.keyframe_path
    };
  });

  const detection = {
    threshold,
    max_shots: maxShots,
    method: segResult.method,
    raw_cuts_detected: segResult.raw_cuts_detected,
    truncated_to_max_shots: segResult.truncated_to_max_shots,
    shots_count: shots.length
  };

  const contactSheetDisplayPath = formatDisplayPath(contactSheetPath, workspaceDir);
  const storyboardDisplayPath = formatDisplayPath(resolvedStoryboardPath, workspaceDir);
  const outDirDisplayPath = formatDisplayPath(resolvedOutDir, workspaceDir);
  const videoDisplayPath = formatDisplayPath(resolvedVideo, workspaceDir);

  // 6. Generate, self-validate, and atomically write schema_v2 skeleton storyboard
  const storyboard = buildSkeletonStoryboard({
    resolvedVideoPath: resolvedVideo,
    metadata,
    detection,
    audio: audioSummary,
    shots,
    contactSheetDisplayPath,
    workspaceDir
  });

  const lint = lintStoryboard(storyboard, {
    projectDir: workspaceDir,
    storyboardPath: resolvedStoryboardPath,
    checkAssets: false
  });
  if (!lint.ok) {
    throw createAnalyzeError(
      'ANALYZE_STORYBOARD_INVALID',
      `Generated skeleton storyboard failed schema_v2 validation: ${lint.errors.map(e => `${e.path}: ${e.message}`).join('; ')}`
    );
  }

  const sbWriteOpts = sbBaseDir ? { encoding: 'utf8', baseDir: sbBaseDir } : { encoding: 'utf8' };
  lifecycle.writeFileAtomically(resolvedStoryboardPath, JSON.stringify(storyboard, null, 2) + '\n', sbWriteOpts);

  const result = {
    ok: true,
    code: 'ANALYZE_OK',
    video_path: videoDisplayPath,
    out_dir: outDirDisplayPath,
    analysis_path: formatDisplayPath(analysisJsonPath, workspaceDir),
    storyboard_path: storyboardDisplayPath,
    contact_sheet: {
      path: contactSheetDisplayPath,
      width: layout.sheetWidth,
      height: layout.sheetHeight,
      grid: { rows: layout.rows, cols: layout.cols },
      tile_size: { width: layout.tileWidth, height: layout.tileHeight },
      tiles
    },
    metadata,
    detection,
    audio: audioSummary,
    shots,
    next_step: `Inspect ${contactSheetDisplayPath}, populate shot prompts in ${storyboardDisplayPath}, then run: ./videogen validate ${storyboardDisplayPath} --json`
  };

  lifecycle.writeFileAtomically(analysisJsonPath, JSON.stringify(result, null, 2) + '\n', {
    encoding: 'utf8',
    baseDir: resolvedOutDir
  });

  return result;
}

module.exports = {
  analyzeVideo,
  probeVideoMetadata,
  parseSceneCutTimestamps,
  parseVolumeDetect,
  buildShotSegments,
  computeContactSheetLayout,
  buildSkeletonStoryboard,
  parseThreshold,
  parseMaxShots,
  parseFrameRate,
  mapAspectRatio,
  mapResolutionTier,
  formatDisplayPath,
  hasUnsafePathTraversal,
  DEFAULT_THRESHOLD,
  DEFAULT_MAX_SHOTS
};

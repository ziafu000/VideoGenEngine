'use strict';

/**
 * engine/qc.js: Deterministic Zero-Dependency Post-Render FFmpeg Content Quality Gate.
 *
 * Inspects rendered videos before publishing using:
 *   1. `ffprobe` (bounded by VIDEOGEN_FFPROBE_TIMEOUT_MS): validates container, video stream,
 *      positive duration, non-zero dimensions, and audio stream presence.
 *   2. Single-pass `ffmpeg` (bounded by VIDEOGEN_FFMPEG_TIMEOUT_MS): runs built-in
 *      `blackdetect`, `freezedetect`, and (when audio exists) `silencedetect` filters into
 *      `-f null -` (~1-2s per 60s video) and parses exact intervals, totals, and ratios.
 *
 * Mode-aware thresholds prevent false positives:
 *   - Standard voiced motion video: fails closed on invalid container/video, duration <= 0,
 *     excessive black screen, excessive freeze, missing audio, or excessive silence.
 *   - Silent-cinema mode (`mode: "cinema_silent"`, `tts: false`, `voice.provider: "none"`):
 *     skips audio-missing and silence failure checks (still checks black/freeze).
 *   - Static-cuts / image-mode (`visuals.pacing: "static_cuts"`, `visuals.engine: "image_mode"`,
 *     `render_mode: "image"`): downgrades `freezedetect` from error to warning.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const compositor = require('./compositor');
const capabilities = require('./capabilities');

const DEFAULT_QC_FILTER_PARAMS = Object.freeze({
  blackDuration: 0.5,
  blackPixTh: 0.10,
  freezeNoise: '-60dB',
  freezeDuration: 1.5,
  silenceNoise: '-50dB',
  silenceDuration: 1
});

const DEFAULT_QC_THRESHOLDS = Object.freeze({
  blackErrorRatio: 0.5,
  blackWarnRatio: 0.1,
  freezeErrorRatio: 0.7,
  freezeWarnRatio: 0.3,
  silenceErrorRatio: 0.85,
  silenceWarnRatio: 0.4
});

const FFMPEG_NUM_PATTERN = '([-+]?\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?)';
const BLACK_FULL_RE_SRC = `black_start:\\s*${FFMPEG_NUM_PATTERN}\\s+black_end:\\s*${FFMPEG_NUM_PATTERN}\\s+black_duration:\\s*${FFMPEG_NUM_PATTERN}`;
const BLACK_START_RE = new RegExp(`black_start:\\s*${FFMPEG_NUM_PATTERN}`);
const FREEZE_START_RE = new RegExp(`freeze_start:\\s*${FFMPEG_NUM_PATTERN}`);
const FREEZE_DUR_RE = new RegExp(`freeze_duration:\\s*${FFMPEG_NUM_PATTERN}`);
const FREEZE_END_RE = new RegExp(`freeze_end:\\s*${FFMPEG_NUM_PATTERN}`);
const SILENCE_START_RE = new RegExp(`silence_start:\\s*${FFMPEG_NUM_PATTERN}`);
const SILENCE_END_RE = new RegExp(`silence_end:\\s*${FFMPEG_NUM_PATTERN}(?:\\s*\\|\\s*silence_duration:\\s*${FFMPEG_NUM_PATTERN})?`);

function roundMetric(val, decimals = 4) {
  if (!Number.isFinite(val)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

function clamp(val, lo, hi) {
  if (!Number.isFinite(val)) return lo;
  return Math.max(lo, Math.min(hi, val));
}

/**
 * Determine QC evaluation mode flags and optional storyboard expectations.
 */
function resolveQcMode(storyboard = null, options = {}) {
  const env = (options && options.env) || process.env;
  const sb = (storyboard && typeof storyboard === 'object') ? storyboard : null;

  const silentCinema = compositor.isSilentCinemaStoryboard(sb, env);
  const staticCuts = Boolean(
    sb && (
      sb.pacing === 'static_cuts' ||
      sb.pacing === 'hard_cuts' ||
      (sb.visuals && (sb.visuals.pacing === 'static_cuts' || sb.visuals.pacing === 'hard_cuts')) ||
      sb.format === 'minimalist_explainer' ||
      sb.motion === 'none' ||
      sb.render_mode === 'image' ||
      (sb.visuals && (
        sb.visuals.engine === 'image_mode' ||
        sb.visuals.render_mode === 'image' ||
        sb.visuals.mode === 'image'
      ))
    )
  );

  let modeLabel = 'standard';
  if (silentCinema && staticCuts) modeLabel = 'cinema_silent+static_cuts';
  else if (silentCinema) modeLabel = 'cinema_silent';
  else if (staticCuts) modeLabel = 'static_cuts';

  let expectedDurationSec = null;
  let expectedAspectRatio = null;
  if (sb) {
    const rawRatio = sb.aspect_ratio || sb.ratio ||
      (sb.geometry && sb.geometry.aspect_ratio) ||
      (sb.project && sb.project.aspect_ratio) || null;
    if (typeof rawRatio === 'string' && rawRatio.trim()) {
      expectedAspectRatio = rawRatio.trim();
    }

    const shots = Array.isArray(sb.shots) ? sb.shots : [];
    if (shots.length > 0) {
      const defaultDur = Number(
        (sb.timeline && sb.timeline.duration_per_shot_sec) ||
        sb.clip_duration ||
        sb.duration_per_shot_sec ||
        (sb.project && sb.project.duration_per_clip) ||
        0
      );
      let sum = 0;
      let counted = 0;
      for (const s of shots) {
        const d = Number(s && (s.duration_sec || s.duration_seconds || s.duration || defaultDur));
        if (Number.isFinite(d) && d > 0) {
          sum += d;
          counted++;
        }
      }
      if (counted === shots.length && sum > 0) {
        expectedDurationSec = roundMetric(sum, 2);
      }
    }
  }

  return {
    silentCinema,
    staticCuts,
    modeLabel,
    expectedDurationSec,
    expectedAspectRatio
  };
}

function summarizeIntervals(intervals, durationSec) {
  const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const normalized = [];
  for (const iv of intervals) {
    const start = clamp(Number(iv.start) || 0, 0, safeDur || Number.MAX_SAFE_INTEGER);
    let end = Number(iv.end);
    let dur = Number(iv.duration);
    if (!Number.isFinite(end)) {
      end = Number.isFinite(dur) ? start + dur : safeDur;
    }
    end = safeDur > 0 ? clamp(end, start, safeDur) : Math.max(start, end);
    const span = Math.max(0, end - start);
    if (!Number.isFinite(dur) || dur <= 0) {
      dur = span;
    } else {
      dur = Math.min(dur, span);
    }
    if (dur > 0) {
      normalized.push({
        start: roundMetric(start, 3),
        end: roundMetric(end, 3),
        duration: roundMetric(dur, 3)
      });
    }
  }

  // Merge overlapping intervals defensively so totals never exceed durationSec
  normalized.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const iv of normalized) {
    if (merged.length === 0 || iv.start > merged[merged.length - 1].end) {
      merged.push({ ...iv });
    } else {
      const last = merged[merged.length - 1];
      last.end = Math.max(last.end, iv.end);
      last.duration = roundMetric(Math.max(0, last.end - last.start), 3);
    }
  }

  const rawTotal = merged.reduce((acc, iv) => acc + iv.duration, 0);
  const totalSec = roundMetric(safeDur > 0 ? Math.min(rawTotal, safeDur) : rawTotal, 3);
  const ratio = safeDur > 0 ? roundMetric(clamp(totalSec / safeDur, 0, 1), 4) : 0;
  return { intervals: merged, totalSec, ratio };
}

/**
 * Parse FFmpeg `blackdetect` stderr output into exact intervals, total seconds, and ratio.
 */
function parseBlackDetect(stderr, durationSec) {
  const text = String(stderr || '');
  const intervals = [];
  const fullRe = new RegExp(BLACK_FULL_RE_SRC, 'g');
  let m;
  while ((m = fullRe.exec(text)) !== null) {
    intervals.push({
      start: parseFloat(m[1]),
      end: parseFloat(m[2]),
      duration: parseFloat(m[3])
    });
  }

  // Handle any line emitting black_start without black_end (e.g. unclosed EOF interval)
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.includes('black_start:') && !line.includes('black_end:')) {
      const sm = line.match(BLACK_START_RE);
      if (sm) {
        const start = Math.max(0, parseFloat(sm[1]));
        intervals.push({
          start,
          end: durationSec,
          duration: Math.max(0, durationSec - start)
        });
      }
    }
  }

  return summarizeIntervals(intervals, durationSec);
}

/**
 * Parse FFmpeg `freezedetect` stderr output into exact intervals, total seconds, and ratio.
 * Closes any trailing `freeze_start` without `freeze_end` at `durationSec` (FFmpeg omits
 * `freeze_end` when a freeze continues until EOF).
 */
function parseFreezeDetect(stderr, durationSec) {
  const lines = String(stderr || '').split(/\r?\n/);
  const intervals = [];
  let openStart = null;
  let pendingDur = null;

  for (const line of lines) {
    const startMatch = line.match(FREEZE_START_RE);
    if (startMatch) {
      const startVal = Math.max(0, parseFloat(startMatch[1]));
      if (openStart !== null) {
        intervals.push({
          start: openStart,
          end: startVal,
          duration: pendingDur !== null ? pendingDur : Math.max(0, startVal - openStart)
        });
      }
      openStart = startVal;
      pendingDur = null;
      continue;
    }

    const durMatch = line.match(FREEZE_DUR_RE);
    if (durMatch) {
      pendingDur = Math.max(0, parseFloat(durMatch[1]));
      continue;
    }

    const endMatch = line.match(FREEZE_END_RE);
    if (endMatch) {
      const endVal = Math.max(0, parseFloat(endMatch[1]));
      const startVal = openStart !== null
        ? openStart
        : (pendingDur !== null ? Math.max(0, endVal - pendingDur) : 0);
      const durVal = pendingDur !== null ? pendingDur : Math.max(0, endVal - startVal);
      intervals.push({ start: startVal, end: endVal, duration: durVal });
      openStart = null;
      pendingDur = null;
    }
  }

  if (openStart !== null) {
    const endVal = Number.isFinite(durationSec) && durationSec > openStart ? durationSec : openStart;
    const durVal = pendingDur !== null ? pendingDur : Math.max(0, endVal - openStart);
    intervals.push({ start: openStart, end: endVal, duration: durVal });
  }

  return summarizeIntervals(intervals, durationSec);
}

/**
 * Parse FFmpeg `silencedetect` stderr output into exact intervals, total seconds, and ratio.
 * Closes any trailing `silence_start` without `silence_end` at `durationSec`.
 */
function parseSilenceDetect(stderr, durationSec) {
  const lines = String(stderr || '').split(/\r?\n/);
  const intervals = [];
  let openStart = null;

  for (const line of lines) {
    const startMatch = line.match(SILENCE_START_RE);
    if (startMatch) {
      const startVal = Math.max(0, parseFloat(startMatch[1]));
      if (openStart !== null && startVal > openStart) {
        intervals.push({ start: openStart, end: startVal, duration: startVal - openStart });
      }
      openStart = startVal;
      continue;
    }

    const endMatch = line.match(SILENCE_END_RE);
    if (endMatch) {
      const endVal = Math.max(0, parseFloat(endMatch[1]));
      const durVal = endMatch[2] !== undefined ? Math.max(0, parseFloat(endMatch[2])) : null;
      const startVal = openStart !== null
        ? openStart
        : (durVal !== null ? Math.max(0, endVal - durVal) : 0);
      intervals.push({
        start: startVal,
        end: endVal,
        duration: durVal !== null ? durVal : Math.max(0, endVal - startVal)
      });
      openStart = null;
    }
  }

  if (openStart !== null) {
    const endVal = Number.isFinite(durationSec) && durationSec > openStart ? durationSec : openStart;
    intervals.push({
      start: openStart,
      end: endVal,
      duration: Math.max(0, endVal - openStart)
    });
  }

  return summarizeIntervals(intervals, durationSec);
}

/**
 * Probe video/audio streams, dimensions, and duration via `ffprobe` with bounded timeout.
 */
function probeMediaForQc(videoPath, options = {}) {
  const execFn = typeof options.execFn === 'function' ? options.execFn : lifecycle.runExecFileSync;
  if (!videoPath || typeof videoPath !== 'string' || !videoPath.trim()) {
    return {
      ok: false,
      error_code: 'QC_MISSING_ARGUMENT',
      error_message: 'Missing required video file path.'
    };
  }

  const resolvedPath = path.resolve(videoPath);
  if (!fs.existsSync(resolvedPath)) {
    return {
      ok: false,
      error_code: 'QC_FILE_NOT_FOUND',
      error_message: `Video file not found: ${capabilities.maskPathValue(resolvedPath)}`
    };
  }

  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    return {
      ok: false,
      error_code: 'QC_FILE_UNREADABLE',
      error_message: `Cannot stat video file: ${err.message}`
    };
  }

  if (!stat.isFile() || stat.size <= 0) {
    return {
      ok: false,
      error_code: 'QC_FILE_EMPTY',
      error_message: `Video file is empty or not a regular file (${stat.size} bytes).`
    };
  }

  let raw;
  try {
    raw = execFn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=index,codec_type,codec_name,width,height,duration,channels,sample_rate',
      '-show_entries', 'format=duration,size',
      '-of', 'json',
      config.toWinPath(resolvedPath)
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeoutKind: 'ffprobe'
    });
  } catch (err) {
    return {
      ok: false,
      error_code: 'QC_INVALID_CONTAINER',
      error_message: `ffprobe failed to inspect media container: ${capabilities.maskPathValue(err && err.message ? err.message : String(err))}`
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(raw || '{}'));
  } catch {
    return {
      ok: false,
      error_code: 'QC_INVALID_CONTAINER',
      error_message: 'ffprobe returned unreadable JSON metadata.'
    };
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find(s => s && s.codec_type === 'video') || null;
  const audioStream = streams.find(s => s && s.codec_type === 'audio') || null;

  const formatDuration = parseFloat(parsed.format && parsed.format.duration);
  const videoDuration = parseFloat(videoStream && videoStream.duration);
  const durationSec = Number.isFinite(formatDuration) && formatDuration > 0
    ? formatDuration
    : (Number.isFinite(videoDuration) && videoDuration > 0 ? videoDuration : 0);

  const width = Number(videoStream && videoStream.width) || 0;
  const height = Number(videoStream && videoStream.height) || 0;

  return {
    ok: true,
    resolvedPath,
    size_bytes: stat.size,
    has_video: Boolean(videoStream),
    has_audio: Boolean(audioStream),
    video_codec: (videoStream && videoStream.codec_name) || null,
    audio_codec: (audioStream && audioStream.codec_name) || null,
    width,
    height,
    duration_sec: roundMetric(durationSec, 3)
  };
}

function resolveStoryboardForQc(storyboardInput, options = {}) {
  if (!storyboardInput) return { ok: true, storyboard: null };
  if (typeof storyboardInput === 'object') {
    return { ok: true, storyboard: storyboardInput };
  }
  const resolved = config.resolveStoryboardFile(String(storyboardInput), options.projectDir || config.PROJECT_DIR);
  if (!resolved) {
    return {
      ok: false,
      error: {
        code: 'QC_STORYBOARD_NOT_FOUND',
        message: `Storyboard file not found for QC context: "${capabilities.maskPathValue(String(storyboardInput))}"`,
        fix_hint: 'Pass a valid --storyboard <path> or omit --storyboard for standalone video QC.'
      }
    };
  }
  try {
    const data = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    return { ok: true, storyboard: data };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'QC_INVALID_STORYBOARD',
        message: `Failed to parse storyboard JSON: ${err.message}`,
        fix_hint: 'Fix the JSON syntax in the storyboard file and re-run ./videogen qc.'
      }
    };
  }
}

/**
 * Run deterministic FFmpeg post-render content quality checks on a video file.
 *
 * @param {string} videoPath
 * @param {object} [options={}]
 * @returns {object} Compact machine-readable QC report
 */
function runVideoQc(videoPath, options = {}) {
  const maskedPath = videoPath ? capabilities.maskPathValue(path.resolve(String(videoPath))) : '';
  const errors = [];
  const warnings = [];

  const sbRes = resolveStoryboardForQc(options.storyboard || null, options);
  if (!sbRes.ok) {
    errors.push(sbRes.error);
    return {
      ok: false,
      code: sbRes.error.code,
      passed: false,
      mode: 'standard',
      video_path: maskedPath,
      duration_sec: 0,
      width: 0,
      height: 0,
      has_audio: false,
      metrics: {
        black_sec: 0,
        black_ratio: 0,
        freeze_sec: 0,
        freeze_ratio: 0,
        silence_sec: 0,
        silence_ratio: 0
      },
      errors,
      warnings,
      next_step: sbRes.error.fix_hint
    };
  }

  const modeInfo = resolveQcMode(sbRes.storyboard, options);
  const probe = probeMediaForQc(videoPath, options);

  if (!probe.ok) {
    errors.push({
      code: probe.error_code,
      message: probe.error_message,
      fix_hint: 'Verify the rendered video path and re-run ./videogen assemble before uploading.'
    });
    return {
      ok: false,
      code: probe.error_code,
      passed: false,
      mode: modeInfo.modeLabel,
      video_path: maskedPath,
      duration_sec: 0,
      width: 0,
      height: 0,
      has_audio: false,
      metrics: {
        black_sec: 0,
        black_ratio: 0,
        freeze_sec: 0,
        freeze_ratio: 0,
        silence_sec: 0,
        silence_ratio: 0
      },
      errors,
      warnings,
      next_step: 'Re-render or re-assemble the master video, then re-run ./videogen qc <video.mp4> --json'
    };
  }

  if (!probe.has_video) {
    errors.push({
      code: 'QC_NO_VIDEO_STREAM',
      message: 'Media container contains no video stream.',
      fix_hint: 'Re-assemble the video from valid shot clips/frames.'
    });
  }
  if (probe.duration_sec <= 0) {
    errors.push({
      code: 'QC_INVALID_DURATION',
      message: `Video duration must be positive (got ${probe.duration_sec}s).`,
      fix_hint: 'Check source clips and re-run ./videogen assemble.'
    });
  }
  if (probe.has_video && (probe.width <= 0 || probe.height <= 0)) {
    errors.push({
      code: 'QC_INVALID_DIMENSIONS',
      message: `Video stream has invalid dimensions (${probe.width}x${probe.height}).`,
      fix_hint: 'Inspect input shots with ffprobe and re-assemble.'
    });
  }

  if (errors.length > 0) {
    return {
      ok: false,
      code: 'QC_FAILED',
      passed: false,
      mode: modeInfo.modeLabel,
      video_path: capabilities.maskPathValue(probe.resolvedPath),
      duration_sec: probe.duration_sec,
      width: probe.width,
      height: probe.height,
      has_audio: probe.has_audio,
      metrics: {
        black_sec: 0,
        black_ratio: 0,
        freeze_sec: 0,
        freeze_ratio: 0,
        silence_sec: 0,
        silence_ratio: 0
      },
      errors,
      warnings,
      next_step: 'Fix broken render/assembly output, then re-run ./videogen qc before publishing.'
    };
  }

  // Single-pass FFmpeg filter analysis: blackdetect + freezedetect (+ silencedetect when audio exists)
  const filterCfg = {
    blackDuration: options.blackDuration !== undefined ? options.blackDuration : DEFAULT_QC_FILTER_PARAMS.blackDuration,
    blackPixTh: options.blackPixTh !== undefined ? options.blackPixTh : DEFAULT_QC_FILTER_PARAMS.blackPixTh,
    freezeNoise: options.freezeNoise !== undefined ? options.freezeNoise : DEFAULT_QC_FILTER_PARAMS.freezeNoise,
    freezeDuration: options.freezeDuration !== undefined ? options.freezeDuration : DEFAULT_QC_FILTER_PARAMS.freezeDuration,
    silenceNoise: options.silenceNoise !== undefined ? options.silenceNoise : DEFAULT_QC_FILTER_PARAMS.silenceNoise,
    silenceDuration: options.silenceDuration !== undefined ? options.silenceDuration : DEFAULT_QC_FILTER_PARAMS.silenceDuration
  };

  const ffmpegArgs = [
    '-nostdin',
    '-v', 'info',
    '-i', config.toWinPath(probe.resolvedPath),
    '-vf', `blackdetect=d=${filterCfg.blackDuration}:pix_th=${filterCfg.blackPixTh},freezedetect=n=${filterCfg.freezeNoise}:d=${filterCfg.freezeDuration}`
  ];
  if (probe.has_audio) {
    ffmpegArgs.push('-af', `silencedetect=n=${filterCfg.silenceNoise}:d=${filterCfg.silenceDuration}`);
  }
  ffmpegArgs.push('-f', 'null', '-');

  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : lifecycle.runSpawnSync;
  const runRes = spawnFn('ffmpeg', ffmpegArgs, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'ignore', 'pipe'],
    timeoutKind: 'ffmpeg'
  });

  if (!runRes || runRes.error || runRes.status !== 0) {
    const errMsg = (runRes && runRes.error && runRes.error.message)
      || (runRes && runRes.stderr ? String(runRes.stderr).trim().split(/\r?\n/).slice(-3).join(' | ') : '')
      || `ffmpeg exited with status ${runRes ? runRes.status : 'unknown'}`;
    errors.push({
      code: 'QC_FFMPEG_ERROR',
      message: `FFmpeg QC analysis failed: ${capabilities.maskPathValue(errMsg)}`,
      fix_hint: 'Ensure ffmpeg is installed and the video file is not corrupted.'
    });
    return {
      ok: false,
      code: 'QC_FFMPEG_ERROR',
      passed: false,
      mode: modeInfo.modeLabel,
      video_path: capabilities.maskPathValue(probe.resolvedPath),
      duration_sec: probe.duration_sec,
      width: probe.width,
      height: probe.height,
      has_audio: probe.has_audio,
      metrics: {
        black_sec: 0,
        black_ratio: 0,
        freeze_sec: 0,
        freeze_ratio: 0,
        silence_sec: 0,
        silence_ratio: 0
      },
      errors,
      warnings,
      next_step: 'Verify ffmpeg and re-assemble the master video before retrying ./videogen qc.'
    };
  }

  const stderr = String(runRes.stderr || '');
  const black = parseBlackDetect(stderr, probe.duration_sec);
  const freeze = parseFreezeDetect(stderr, probe.duration_sec);
  const silence = probe.has_audio
    ? parseSilenceDetect(stderr, probe.duration_sec)
    : { intervals: [], totalSec: 0, ratio: 0 };

  const thresholds = {
    ...DEFAULT_QC_THRESHOLDS,
    ...(options.thresholds && typeof options.thresholds === 'object' ? options.thresholds : {})
  };

  // 1. Black-frame evaluation (applies across all modes)
  if (black.ratio >= thresholds.blackErrorRatio) {
    errors.push({
      code: 'QC_EXCESSIVE_BLACK',
      message: `Excessive black frames detected: ${black.totalSec}s / ${probe.duration_sec}s (${Math.round(black.ratio * 100)}%).`,
      fix_hint: 'Inspect source renders with ./videogen verify and re-render dark/blank shots.'
    });
  } else if (black.ratio >= thresholds.blackWarnRatio) {
    warnings.push({
      code: 'QC_BLACK_SEGMENTS',
      message: `Moderate black segments detected: ${black.totalSec}s / ${probe.duration_sec}s (${Math.round(black.ratio * 100)}%).`,
      fix_hint: 'Review black fade/transition intervals if unintended.'
    });
  }

  // 2. Freeze-frame evaluation (downgraded to warning in static-cuts / image-mode)
  if (freeze.ratio >= thresholds.freezeErrorRatio) {
    if (modeInfo.staticCuts) {
      warnings.push({
        code: 'QC_STATIC_FREEZE',
        message: `Stationary frames detected (${freeze.totalSec}s / ${probe.duration_sec}s, ${Math.round(freeze.ratio * 100)}%), downgraded to warning in static-cuts/image mode.`,
        fix_hint: 'Expected for static-cut still sequences; no action required unless unintended.'
      });
    } else {
      errors.push({
        code: 'QC_EXCESSIVE_FREEZE',
        message: `Excessive frozen video detected: ${freeze.totalSec}s / ${probe.duration_sec}s (${Math.round(freeze.ratio * 100)}%).`,
        fix_hint: 'Re-render frozen shots or check FFmpeg concat timebases (use ./videogen assemble).'
      });
    }
  } else if (freeze.ratio >= thresholds.freezeWarnRatio) {
    warnings.push({
      code: modeInfo.staticCuts ? 'QC_STATIC_FREEZE' : 'QC_FREEZE_SEGMENTS',
      message: `Partial frozen video detected: ${freeze.totalSec}s / ${probe.duration_sec}s (${Math.round(freeze.ratio * 100)}%).`,
      fix_hint: modeInfo.staticCuts
        ? 'Expected for static-cut still sequences.'
        : 'Inspect frozen segments with ./videogen verify.'
    });
  }

  // 3. Audio / Silence evaluation (skipped in silent-cinema mode)
  if (!modeInfo.silentCinema) {
    if (!probe.has_audio) {
      errors.push({
        code: 'QC_MISSING_AUDIO',
        message: 'No audio stream found in voiced video.',
        fix_hint: 'Run ./videogen voice and ./videogen assemble, or set "tts": false for silent-cinema mode.'
      });
    } else if (silence.ratio >= thresholds.silenceErrorRatio) {
      errors.push({
        code: 'QC_EXCESSIVE_SILENCE',
        message: `Excessive silence detected in audio track: ${silence.totalSec}s / ${probe.duration_sec}s (${Math.round(silence.ratio * 100)}%).`,
        fix_hint: 'Check TTS voice files and audio_mix gains, then re-run ./videogen assemble (or pass --skip-qc to override).'
      });
    } else if (silence.ratio >= thresholds.silenceWarnRatio) {
      warnings.push({
        code: 'QC_SILENCE_SEGMENTS',
        message: `Notable silent gaps detected: ${silence.totalSec}s / ${probe.duration_sec}s (${Math.round(silence.ratio * 100)}%).`,
        fix_hint: 'Review narration pacing or voice_delay_sec settings.'
      });
    }
  }

  // 4. Optional storyboard duration & aspect ratio checks (warnings only)
  if (modeInfo.expectedDurationSec && modeInfo.expectedDurationSec > 0) {
    const ratioDiff = probe.duration_sec / modeInfo.expectedDurationSec;
    if (ratioDiff < 0.5 || ratioDiff > 2.0) {
      warnings.push({
        code: 'QC_DURATION_MISMATCH',
        message: `Actual duration (${probe.duration_sec}s) diverges significantly from storyboard nominal total (${modeInfo.expectedDurationSec}s).`,
        fix_hint: 'Verify all shots were assembled and TTS timings match expected duration.'
      });
    }
  }
  if (modeInfo.expectedAspectRatio) {
    const ar = modeInfo.expectedAspectRatio;
    const wrongPortrait = ar === '9:16' && probe.width > probe.height;
    const wrongLandscape = ar === '16:9' && probe.height > probe.width;
    if (wrongPortrait || wrongLandscape) {
      warnings.push({
        code: 'QC_ASPECT_MISMATCH',
        message: `Video dimensions (${probe.width}x${probe.height}) do not match storyboard aspect_ratio (${ar}).`,
        fix_hint: 'Check storyboard geometry.aspect_ratio and re-run ./videogen assemble.'
      });
    }
  }

  const passed = errors.length === 0;
  return {
    ok: passed,
    code: passed ? 'QC_PASSED' : 'QC_FAILED',
    passed,
    mode: modeInfo.modeLabel,
    video_path: capabilities.maskPathValue(probe.resolvedPath),
    duration_sec: probe.duration_sec,
    width: probe.width,
    height: probe.height,
    has_audio: probe.has_audio,
    metrics: {
      black_sec: black.totalSec,
      black_ratio: black.ratio,
      freeze_sec: freeze.totalSec,
      freeze_ratio: freeze.ratio,
      silence_sec: silence.totalSec,
      silence_ratio: silence.ratio
    },
    intervals: {
      black: black.intervals,
      freeze: freeze.intervals,
      silence: silence.intervals
    },
    errors,
    warnings,
    next_step: passed
      ? 'Video passed pre-upload QC gate and is ready for staging or publishing.'
      : 'Fix the reported QC errors and re-assemble before uploading (or pass --skip-qc to bypass intentionally).'
  };
}

function createQcFailedError(qcReport) {
  const details = (qcReport && Array.isArray(qcReport.errors) ? qcReport.errors : [])
    .map(e => `${e.code}: ${e.message}`)
    .join('; ');
  const err = new Error(
    `Pre-upload QC gate failed (${qcReport ? qcReport.code : 'QC_FAILED'}): ${details || 'video failed quality checks'}. ` +
    `Upload aborted fail-closed. Fix the render/assembly or pass --skip-qc to override.`
  );
  err.code = 'QC_FAILED';
  err.qc = qcReport;
  err.fatal = true;
  err.next_step = (qcReport && qcReport.next_step) || 'Fix QC errors and re-assemble, or pass --skip-qc.';
  return err;
}

/**
 * Run QC and throw fail-closed `QC_FAILED` error if any error condition is detected.
 */
function assertVideoQcPasses(videoPath, options = {}) {
  const report = runVideoQc(videoPath, options);
  if (!options.silent) {
    const m = report.metrics || {};
    const statusLabel = report.passed ? 'PASS' : 'FAIL';
    console.log(
      `    [${report.passed ? '✓' : '✗'}] [Pre-Upload QC ${statusLabel}] mode=${report.mode} | ` +
      `${report.width}x${report.height} | ${report.duration_sec}s | audio=${report.has_audio ? 'yes' : 'no'} | ` +
      `black=${Math.round((m.black_ratio || 0) * 100)}% | freeze=${Math.round((m.freeze_ratio || 0) * 100)}% | ` +
      `silence=${Math.round((m.silence_ratio || 0) * 100)}%`
    );
    for (const w of report.warnings) {
      console.warn(`        [QC WARN] ${w.code}: ${w.message}`);
    }
    for (const e of report.errors) {
      console.error(`        [QC ERROR] ${e.code}: ${e.message}`);
    }
  }
  if (!report.passed) {
    throw createQcFailedError(report);
  }
  return report;
}

module.exports = {
  DEFAULT_QC_FILTER_PARAMS,
  DEFAULT_QC_THRESHOLDS,
  resolveQcMode,
  parseBlackDetect,
  parseFreezeDetect,
  parseSilenceDetect,
  probeMediaForQc,
  runVideoQc,
  createQcFailedError,
  assertVideoQcPasses
};

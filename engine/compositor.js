const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');

const durationCache = new Map();
const MAX_DURATION_CACHE = 1000;

function escapeFfmpegSubtitlePath(filePath) {
  return config.toWinPath(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\\\:')
    .replace(/'/g, "'\\\\\\''");
}

function getDuration(filePath) {
  if (!filePath) return 0.0;
  const key = String(filePath);
  let st;
  try {
    st = fs.statSync(key);
  } catch {
    durationCache.delete(key);
    return 0.0;
  }
  const cached = durationCache.get(key);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.duration;
  }
  try {
    const winPath = config.toWinPath(filePath);
    const out = lifecycle.runExecFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      winPath
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfprobeTimeoutMs() }).trim();
    const val = parseFloat(out);
    const res = isNaN(val) ? 0.0 : val;
    if (res > 0) {
      if (durationCache.size >= MAX_DURATION_CACHE && !durationCache.has(key)) {
        const oldestKey = durationCache.keys().next().value;
        durationCache.delete(oldestKey);
      }
      durationCache.set(key, { size: st.size, mtimeMs: st.mtimeMs, duration: res });
    }
    return res;
  } catch {
    return 0.0;
  }
}

function hasAudioStream(filePath) {
  try {
    const winPath = config.toWinPath(filePath);
    const out = lifecycle.runExecFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=index',
      '-of', 'csv=p=0',
      winPath
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfprobeTimeoutMs() }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function probeVideoStream(filePath, optionsOrExecFn = {}) {
  const opts = typeof optionsOrExecFn === 'function'
    ? { execFn: optionsOrExecFn }
    : (optionsOrExecFn || {});
  const minBytes = typeof opts.minBytes === 'number' ? opts.minBytes : 1024;
  const execFn = typeof opts.execFn === 'function' ? opts.execFn : lifecycle.runExecFileSync;

  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, reason: 'file_not_found' };
  }
  const size = fs.statSync(filePath).size;
  if (size < minBytes) {
    return { valid: false, reason: 'file_too_small', size };
  }

  try {
    const fd = fs.openSync(filePath, 'r');
    const headBuf = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, headBuf, 0, 64, 0);
    fs.closeSync(fd);
    const headStr = headBuf.slice(0, bytesRead).toString('utf8').trim().toLowerCase();
    if (headStr.startsWith('<!doctype') || headStr.startsWith('<html') || headStr.startsWith('<?xml')) {
      return { valid: false, reason: 'html_redirect_or_text_response', size };
    }
  } catch (err) {
    return { valid: false, reason: `read_header_failed: ${err.message}` };
  }

  try {
    const winPath = config.toWinPath(filePath);
    const raw = execFn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_type,codec_name,width,height',
      '-show_entries', 'format=duration',
      '-of', 'json',
      winPath
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: lifecycle.getFfprobeTimeoutMs() });
    const parsed = JSON.parse(raw || '{}');
    const vStream = (parsed.streams || []).find(s => s.codec_type === 'video');
    const duration = parseFloat(parsed.format && parsed.format.duration);
    if (!vStream) {
      return { valid: false, reason: 'no_video_stream', size };
    }
    if (!Number.isFinite(duration) || duration <= 0) {
      return { valid: false, reason: 'invalid_duration', size };
    }
    return {
      valid: true,
      codec: vStream.codec_name || 'unknown',
      width: Number(vStream.width) || 0,
      height: Number(vStream.height) || 0,
      duration,
      size
    };
  } catch (err) {
    return { valid: false, reason: `ffprobe_failed: ${err.message}`, size };
  }
}

function probeImageStream(filePath, optionsOrExecFn = {}) {
  const opts = typeof optionsOrExecFn === 'function'
    ? { execFn: optionsOrExecFn }
    : (optionsOrExecFn || {});
  const execFn = typeof opts.execFn === 'function' ? opts.execFn : lifecycle.runExecFileSync;

  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, reason: 'file_not_found' };
  }
  const size = fs.statSync(filePath).size;
  if (size < 32) {
    return { valid: false, reason: 'file_too_small', size };
  }

  try {
    const winPath = config.toWinPath(filePath);
    const raw = execFn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height',
      '-of', 'json',
      winPath
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: lifecycle.getFfprobeTimeoutMs() });
    const parsed = JSON.parse(raw || '{}');
    const vStream = (parsed.streams || []).find(s => s.codec_type === 'video');
    if (!vStream) {
      return { valid: false, reason: 'no_image_stream', size };
    }
    const width = Number(vStream.width) || 0;
    const height = Number(vStream.height) || 0;
    if (width <= 0 || height <= 0) {
      return { valid: false, reason: 'invalid_dimensions', size };
    }
    const pixFmt = String(vStream.pix_fmt || '').toLowerCase();
    const hasAlpha = /(rgba|bgra|argb|abgr|yuva|gbrap|^ya\d|pal8)/.test(pixFmt);
    return {
      valid: true,
      codec: vStream.codec_name || 'unknown',
      pixFmt,
      width,
      height,
      hasAlpha,
      size
    };
  } catch (err) {
    return { valid: false, reason: `ffprobe_failed: ${err.message}`, size };
  }
}

function safeCopyAlias(srcPath, destPath, options = {}) {
  const platform = options.platform || process.platform;
  const existsFn = typeof options.existsFn === 'function' ? options.existsFn : fs.existsSync;
  const statFn = typeof options.statFn === 'function' ? options.statFn : fs.statSync;
  const copyFn = typeof options.copyFn === 'function' ? options.copyFn : fs.copyFileSync;

  if (!srcPath || !destPath || !existsFn(srcPath)) return false;
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);
  if (resolvedSrc === resolvedDest) return false;

  const sameCaseInsensitivePath = resolvedSrc.toLowerCase() === resolvedDest.toLowerCase();
  if ((platform === 'win32' || platform === 'darwin') && sameCaseInsensitivePath) {
    return false;
  }

  if (existsFn(resolvedDest)) {
    try {
      const srcStat = statFn(resolvedSrc);
      const destStat = statFn(resolvedDest);
      if (srcStat && destStat && srcStat.dev === destStat.dev) {
        if ((srcStat.ino !== 0 && srcStat.ino === destStat.ino) || (sameCaseInsensitivePath && srcStat.ino === 0 && destStat.ino === 0)) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }

  copyFn(resolvedSrc, resolvedDest);
  return true;
}

/**
 * Pure helper: resolve opt-in FFmpeg 2-pass loudnorm settings from storyboard audio_mix.normalize or options.
 * Disabled by default for 100% backward compatibility.
 */
function resolveLoudnessConfig(sb = {}, options = {}) {
  const defaults = {
    enabled: false,
    target_lufs: -14,
    true_peak_dbtp: -1.5,
    lra: 11
  };

  const clampNum = (val, lo, hi, fallback) => {
    if (val === null || val === undefined || typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) {
      return fallback;
    }
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, n));
  };

  const raw = options && options.normalize !== undefined
    ? options.normalize
    : ((sb && sb.audio_mix && sb.audio_mix.normalize !== undefined)
      ? sb.audio_mix.normalize
      : false);

  if (raw === null || raw === undefined || raw === false) {
    return { ...defaults, enabled: false };
  }
  if (raw === true) {
    return { ...defaults, enabled: true };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : true;
    return {
      enabled,
      target_lufs: clampNum(raw.target_lufs, -70, -5, defaults.target_lufs),
      true_peak_dbtp: clampNum(raw.true_peak_dbtp, -9, 0, defaults.true_peak_dbtp),
      lra: clampNum(raw.lra, 1, 50, defaults.lra)
    };
  }
  return { ...defaults, enabled: false };
}

/**
 * Pure deterministic parser for FFmpeg loudnorm=print_format=json stderr output.
 */
function parseLoudnormJson(stderrText) {
  if (!stderrText || typeof stderrText !== 'string') return null;
  const matches = stderrText.match(/\{[^{}]*"input_i"\s*:[^{}]*\}/g);
  if (!matches || matches.length === 0) return null;
  const parseNum = (v) => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim().toLowerCase();
    if (s === '-inf' || s === 'inf' || s === '+inf' || s === 'nan') return null;
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
  };
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(matches[i]);
      if (obj && Object.prototype.hasOwnProperty.call(obj, 'input_i')) {
        return {
          input_i: parseNum(obj.input_i),
          input_tp: parseNum(obj.input_tp),
          input_lra: parseNum(obj.input_lra),
          input_thresh: parseNum(obj.input_thresh),
          target_offset: parseNum(obj.target_offset)
        };
      }
    } catch {}
  }
  return null;
}

/**
 * Pure builder for FFmpeg loudnorm Pass 1 (analysis) argument array.
 */
function buildLoudnormPass1Args(filePath, opts = {}) {
  const cfg = resolveLoudnessConfig({}, { normalize: opts.target_lufs !== undefined || opts.true_peak_dbtp !== undefined || opts.lra !== undefined ? { enabled: true, ...opts } : true });
  return [
    '-nostdin',
    '-hide_banner',
    '-i', config.toWinPath(filePath),
    '-vn',
    '-af', `loudnorm=I=${cfg.target_lufs}:TP=${cfg.true_peak_dbtp}:LRA=${cfg.lra}:print_format=json`,
    '-f', 'null',
    '-'
  ];
}

/**
 * Pure builder for FFmpeg loudnorm Pass 2 (linear 2-pass apply) argument array.
 */
function buildLoudnormPass2Args(inputPath, outputPath, measured, opts = {}) {
  const cfg = resolveLoudnessConfig({}, { normalize: opts.target_lufs !== undefined || opts.true_peak_dbtp !== undefined || opts.lra !== undefined ? { enabled: true, ...opts } : true });
  const extractFinite = (a, b) => {
    const v = a !== undefined ? a : b;
    if (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) {
      return NaN;
    }
    return Number(v);
  };
  const mI = extractFinite(measured.integrated_lufs, measured.input_i);
  const mTP = extractFinite(measured.true_peak_dbtp, measured.input_tp);
  const mLRA = extractFinite(measured.lra, measured.input_lra);
  const mThresh = extractFinite(measured.threshold, measured.input_thresh);
  const offset = measured.target_offset === undefined ? 0 : extractFinite(measured.target_offset, undefined);

  if (![mI, mTP, mLRA, mThresh, offset].every(Number.isFinite)) {
    throw new Error('buildLoudnormPass2Args: measured loudness values must all be finite numbers');
  }

  const filter =
    `loudnorm=I=${cfg.target_lufs}:TP=${cfg.true_peak_dbtp}:LRA=${cfg.lra}:` +
    `measured_I=${mI.toFixed(2)}:measured_TP=${mTP.toFixed(2)}:measured_LRA=${mLRA.toFixed(2)}:` +
    `measured_thresh=${mThresh.toFixed(2)}:offset=${offset.toFixed(2)}:linear=true:print_format=summary`;

  return [
    '-nostdin',
    '-y',
    '-i', config.toWinPath(inputPath),
    '-c:v', 'copy',
    '-af', filter,
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-movflags', '+faststart',
    config.toWinPath(outputPath)
  ];
}

/**
 * Measure integrated loudness (LUFS), true peak (dBTP), and loudness range (LRA) via FFmpeg loudnorm Pass 1.
 */
function measureAudioLoudness(filePath, opts = {}) {
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : lifecycle.runSpawnSync;
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, reason: 'file_not_found', raw: null };
  }
  const args = buildLoudnormPass1Args(filePath, opts);
  const res = spawnFn('ffmpeg', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeoutMs || lifecycle.getFfmpegTimeoutMs()
  });
  if (res.error) {
    return { ok: false, reason: `ffmpeg_error: ${res.error.message}`, raw: null };
  }
  const parsed = parseLoudnormJson(String(res.stderr || ''));
  if (!parsed) {
    return { ok: false, reason: `loudnorm_parse_failed (exit=${res.status})`, raw: null };
  }
  const allFinite = [
    parsed.input_i,
    parsed.input_tp,
    parsed.input_lra,
    parsed.input_thresh,
    parsed.target_offset
  ].every(v => typeof v === 'number' && Number.isFinite(v));
  if (!allFinite) {
    return {
      ok: false,
      reason: 'silent_or_unmeasurable_audio',
      integrated_lufs: parsed.input_i,
      true_peak_dbtp: parsed.input_tp,
      lra: parsed.input_lra,
      threshold: parsed.input_thresh,
      target_offset: parsed.target_offset,
      raw: parsed
    };
  }
  return {
    ok: true,
    integrated_lufs: parsed.input_i,
    true_peak_dbtp: parsed.input_tp,
    lra: parsed.input_lra,
    threshold: parsed.input_thresh,
    target_offset: parsed.target_offset,
    raw: parsed
  };
}

/**
 * Apply 2-pass FFmpeg loudnorm atomically (temp file + rename) and log LUFS / dBTP / LRA telemetry.
 */
function applyLoudnessNormalization(inputPath, outputPath, opts = {}) {
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : lifecycle.runSpawnSync;
  const cfg = resolveLoudnessConfig({}, {
    normalize: {
      enabled: true,
      target_lufs: opts.target_lufs,
      true_peak_dbtp: opts.true_peak_dbtp,
      lra: opts.lra
    }
  });

  const before = measureAudioLoudness(inputPath, { ...cfg, spawnFn, timeoutMs: opts.timeoutMs });
  if (!before.ok) {
    console.warn(`[!] [Audio Loudness] Bỏ qua chuẩn hóa 2-pass (${before.reason}): ${path.basename(inputPath)}`);
    if (path.resolve(inputPath) !== path.resolve(outputPath) && fs.existsSync(inputPath)) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.copyFileSync(inputPath, outputPath);
    }
    return {
      ok: false,
      skipped: true,
      reason: before.reason,
      outputPath,
      target: cfg,
      before,
      after: before
    };
  }

  const outDir = path.dirname(outputPath);
  fs.mkdirSync(outDir, { recursive: true });
  const ext = path.extname(outputPath) || '.mp4';
  const tmpOut = path.join(outDir, `.loudnorm_${process.pid}_${Date.now()}${ext}`);

  try {
    const pass2Args = buildLoudnormPass2Args(inputPath, tmpOut, before, cfg);
    const res = spawnFn('ffmpeg', pass2Args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs || lifecycle.getFfmpegTimeoutMs()
    });
    if (res.error || res.status !== 0 || !fs.existsSync(tmpOut)) {
      const detail = res.error ? res.error.message : String(res.stderr || '').trim().slice(-400);
      throw new Error(`FFmpeg 2-pass loudnorm thất bại (exit=${res.status}): ${detail}`);
    }
    fs.renameSync(tmpOut, outputPath);
  } finally {
    if (fs.existsSync(tmpOut)) {
      try { fs.unlinkSync(tmpOut); } catch {}
    }
  }

  const after = measureAudioLoudness(outputPath, { ...cfg, spawnFn, timeoutMs: opts.timeoutMs });
  const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : 'N/A');
  console.log(
    `[✓] [Audio Loudness] 2-Pass Normalized (${path.basename(outputPath)}): ` +
    `Before ${fmt(before.integrated_lufs)} LUFS / ${fmt(before.true_peak_dbtp)} dBTP / LRA ${fmt(before.lra)} -> ` +
    `After ${fmt(after.integrated_lufs)} LUFS / ${fmt(after.true_peak_dbtp)} dBTP / LRA ${fmt(after.lra)} ` +
    `(Target: ${cfg.target_lufs} LUFS, ${cfg.true_peak_dbtp} dBTP, LRA ${cfg.lra})`
  );

  return {
    ok: true,
    skipped: false,
    outputPath,
    target: cfg,
    before,
    after
  };
}

/**
 * Detect whether a storyboard uses Silent-Cinema / Music-Driven mode (no TTS voiceover).
 */
function isSilentCinemaStoryboard(sb, env = process.env) {
  if (!sb || typeof sb !== 'object') return false;
  if (String(sb.mode || '').trim().toLowerCase() === 'cinema_silent') return true;
  if (sb.tts === false) return true;
  if (sb.project && (String(sb.project.mode || '').trim().toLowerCase() === 'cinema_silent' || sb.project.tts === false)) return true;
  const rawTts = (sb.voice && sb.voice.provider) || sb.tts_provider || (env && env.TTS_PROVIDER) || '';
  if (typeof rawTts === 'string' && rawTts.trim().toLowerCase() === 'none') return true;
  return false;
}

/**
 * Locate a verified Unicode-capable TTF font (supports full Vietnamese UTF-8 diacritics).
 */
function resolveUnicodeFont(options = {}) {
  const style = options.style || 'regular';
  const preferredPath = options.preferredPath || null;
  const existsFn = typeof options.existsFn === 'function' ? options.existsFn : (p) => fs.existsSync(p);

  const byStyle = {
    bold: [
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf',
      '/mnt/c/Windows/Fonts/timesbd.ttf',
      '/mnt/c/Windows/Fonts/georgiab.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
      '/mnt/c/Windows/Fonts/segoeuib.ttf',
      'C:\\Windows\\Fonts\\timesbd.ttf',
      '/System/Library/Fonts/Supplemental/Times New Roman Bold.ttf'
    ],
    italic: [
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Italic.ttf',
      '/mnt/c/Windows/Fonts/timesi.ttf',
      '/mnt/c/Windows/Fonts/georgiai.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      'C:\\Windows\\Fonts\\timesi.ttf',
      '/System/Library/Fonts/Supplemental/Times New Roman Italic.ttf'
    ],
    regular: [
      '/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf',
      '/mnt/c/Windows/Fonts/times.ttf',
      '/mnt/c/Windows/Fonts/georgia.ttf',
      '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
      '/mnt/c/Windows/Fonts/segoeui.ttf',
      'C:\\Windows\\Fonts\\times.ttf',
      '/System/Library/Fonts/Supplemental/Times New Roman.ttf'
    ]
  };

  const candidates = [];
  if (preferredPath) candidates.push(preferredPath);
  candidates.push(...(byStyle[style] || byStyle.regular));
  if (style !== 'regular') candidates.push(...byStyle.regular);

  for (const c of candidates) {
    try {
      if (c && existsFn(c)) return c;
    } catch {}
  }
  return null;
}

/**
 * Word-wrap card text cleanly so long quotes fit within frame safe margins.
 */
function wrapCardText(text, maxCharsPerLine = 48) {
  if (!text) return '';
  const paragraphs = String(text).split(/\r?\n/);
  const wrapped = [];
  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      wrapped.push('');
      continue;
    }
    let current = words[0];
    for (let i = 1; i < words.length; i++) {
      if (current.length + 1 + words[i].length <= maxCharsPerLine) {
        current += ' ' + words[i];
      } else {
        wrapped.push(current);
        current = words[i];
      }
    }
    wrapped.push(current);
  }
  return wrapped.join('\n');
}

function escapeFilterFilePath(filePath) {
  return config.toWinPath(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\''");
}

function buildFadeAlphaExpr(start, end, fade) {
  const s = Number(start);
  const e = Number(end);
  const f = Math.max(0.05, Math.min(Number(fade) || 0.8, Math.max(0.1, (e - s) / 2)));
  const fadeInEnd = (s + f).toFixed(3);
  const fadeOutStart = (e - f).toFixed(3);
  const sStr = s.toFixed(3);
  const eStr = e.toFixed(3);
  const fStr = f.toFixed(3);
  return `if(lt(t\\,${sStr})\\,0\\,if(lt(t\\,${fadeInEnd})\\,(t-${sStr})/${fStr}\\,if(lt(t\\,${fadeOutStart})\\,1\\,if(lt(t\\,${eStr})\\,(${eStr}-t)/${fStr}\\,0))))`;
}

/**
 * Pure builder for the Silent-Cinema FFmpeg filter_complex graph:
 * - Normalizes every clip to uniform resolution/fps/yuv420p
 * - Joins clips via configurable xfade cross-dissolve (default 0.35s) + acrossfade, or clean concat when xfadeDuration === 0
 * - Mixes diegetic Flow SFX with continuous BGM + smooth fade-in/out matched to exact total video duration
 * - Optionally overlays Unicode-safe title_card (with optional transparent PNG logo and translucent scrim) and closing_card with smooth fade-in/out
 */
function buildSilentCinemaFilterGraph({
  clips,
  width = 1920,
  height = 1080,
  fps = 30,
  xfadeDuration = 0.35,
  sfxVolume = 0.35,
  hasBgm = false,
  bgmVolume = 0.85,
  bgmFadeIn = 1.5,
  bgmFadeOut = 3.0,
  titleCard = null,
  closingCard = null
}) {
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error('buildSilentCinemaFilterGraph: clips array must be non-empty');
  }

  const filterParts = [];
  const safeDurations = clips.map(c => Math.max(0.1, Number(c.duration) || 10.0));
  const minClipDur = Math.min(...safeDurations);
  const effectiveXfade = (clips.length > 1 && Number(xfadeDuration) > 0)
    ? Math.min(Number(xfadeDuration), Math.max(0.05, minClipDur / 2 - 0.05))
    : 0;

  // 1. Normalize video & audio streams for every clip
  // setpts can clear frame-rate metadata. Apply fps afterwards so xfade sees a constant rate.
  for (let i = 0; i < clips.length; i++) {
    const dur = safeDurations[i];
    filterParts.push(
      `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setpts=PTS-STARTPTS,fps=${fps},format=yuv420p,setsar=1[v${i}]`
    );
    if (clips[i].hasAudio) {
      filterParts.push(
        `[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`
      );
    } else {
      filterParts.push(
        `anullsrc=r=48000:cl=stereo:d=${dur.toFixed(3)},aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`
      );
    }
  }

  // 2. Join clips with xfade/acrossfade or clean concat
  const xfadeOffsets = [];
  let totalDuration = safeDurations[0];
  let currentVideoLabel = '[v0]';
  let currentAudioLabel = '[a0]';

  if (clips.length > 1) {
    if (effectiveXfade > 0) {
      let runningDur = safeDurations[0];
      for (let i = 1; i < clips.length; i++) {
        const offset = Math.max(0.05, runningDur - effectiveXfade);
        xfadeOffsets.push(Number(offset.toFixed(3)));
        const nextV = i === clips.length - 1 ? '[v_joined]' : `[vx${i}]`;
        const nextA = i === clips.length - 1 ? '[a_sfx_raw]' : `[ax${i}]`;
        filterParts.push(
          `${currentVideoLabel}[v${i}]xfade=transition=fade:duration=${effectiveXfade.toFixed(3)}:offset=${offset.toFixed(3)}${nextV}`
        );
        filterParts.push(
          `${currentAudioLabel}[a${i}]acrossfade=d=${effectiveXfade.toFixed(3)}:c1=tri:c2=tri${nextA}`
        );
        currentVideoLabel = nextV;
        currentAudioLabel = nextA;
        runningDur = offset + safeDurations[i];
      }
      totalDuration = runningDur;
    } else {
      const concatPairs = [];
      for (let i = 0; i < clips.length; i++) {
        concatPairs.push(`[v${i}][a${i}]`);
      }
      filterParts.push(`${concatPairs.join('')}concat=n=${clips.length}:v=1:a=1[v_joined][a_sfx_raw]`);
      currentVideoLabel = '[v_joined]';
      currentAudioLabel = '[a_sfx_raw]';
      totalDuration = safeDurations.reduce((sum, d) => sum + d, 0);
    }
  }

  // 3. Optional Opening Title Card & Closing Quote Card (UTF-8 safe via textfile + verified Unicode font)
  let overlayStep = 0;
  const pushDrawtext = ({ textFile, fontPath, fontSize, yExpr, start, end, fade, box = false, lineSpacing = 14 }) => {
    const outLabel = `[vo${++overlayStep}]`;
    const escapedTextFile = escapeFilterFilePath(textFile);
    const fontOpt = fontPath ? `fontfile='${escapeFilterFilePath(fontPath)}':` : '';
    const alphaExpr = buildFadeAlphaExpr(start, end, fade);
    const boxOpt = box ? `:box=1:boxcolor=black@0.42:boxborderw=26` : '';
    filterParts.push(
      `${currentVideoLabel}drawtext=${fontOpt}textfile='${escapedTextFile}':` +
      `fontcolor=0xFFFDF5:fontsize=${fontSize}:line_spacing=${lineSpacing}:` +
      `x=(w-text_w)/2:y=${yExpr}:` +
      `shadowcolor=black@0.85:shadowx=2:shadowy=2${boxOpt}:` +
      `alpha='${alphaExpr}'${outLabel}`
    );
    currentVideoLabel = outLabel;
  };

  const hasLogoInput = Boolean(
    titleCard && (titleCard.hasLogo || titleCard.logoPath || titleCard.logo_path || typeof titleCard.logoInputIdx === 'number')
  );
  const resolvedLogoInputIdx = hasLogoInput
    ? (typeof titleCard.logoInputIdx === 'number' ? titleCard.logoInputIdx : (hasBgm ? clips.length + 1 : clips.length))
    : -1;

  if (titleCard && (titleCard.titleTextFile || hasLogoInput)) {
    const tStart = typeof titleCard.start === 'number' ? titleCard.start : 1.0;
    const tEnd = typeof titleCard.end === 'number' ? titleCard.end : Math.min(totalDuration, tStart + 4.0);
    const tFade = typeof titleCard.fade === 'number' ? titleCard.fade : 0.8;
    const effectiveFade = Math.max(0.05, Math.min(tFade, Math.max(0.1, (tEnd - tStart) / 2)));
    const fadeOutStart = Math.max(tStart, tEnd - effectiveFade);
    const overlayEnd = Number((tEnd + 0.25).toFixed(3));
    const hasTitle = Boolean(titleCard.titleTextFile);
    const hasSub = Boolean(titleCard.subtitleTextFile);
    const titleSize = Number(titleCard.font_size || titleCard.fontSize) || Math.round(height * 0.068);
    const subSize = Number(titleCard.subtitle_font_size || titleCard.subtitleFontSize) || Math.round(height * 0.032);
    const subGap = Math.round(subSize * 0.85);

    const rawLogoHeight = Number(titleCard.logo_height !== undefined ? titleCard.logo_height : titleCard.logoHeight);
    const logoHeight = Math.max(
      16,
      Math.min(
        Math.round(height * 0.45),
        Number.isFinite(rawLogoHeight) && rawLogoHeight > 0 ? Math.round(rawLogoHeight) : 130
      )
    );
    const rawLogoGap = Number(titleCard.logo_gap !== undefined ? titleCard.logo_gap : titleCard.logoGap);
    const logoGap = Number.isFinite(rawLogoGap) && rawLogoGap >= 0 ? Math.round(rawLogoGap) : 22;

    let logoY = Math.round(height * 0.30);
    let titleYExpr = hasSub ? '(h*0.41-text_h/2)' : '(h*0.48-text_h/2)';
    let subYExpr = '(h*0.52-text_h/2)';
    let textTopY = Math.round((hasSub ? height * 0.41 : height * 0.48) - titleSize / 2);
    let textBottomY = hasSub
      ? Math.round(height * 0.52 + subSize / 2)
      : Math.round(height * 0.48 + titleSize / 2);

    if (hasLogoInput) {
      const textBlockH = hasTitle ? (titleSize + (hasSub ? subGap + subSize : 0)) : 0;
      const totalBlockH = logoHeight + (hasTitle ? logoGap + textBlockH : 0);
      const blockCenterY = Math.round(height * 0.48);
      logoY = Math.max(Math.round(height * 0.06), Math.round(blockCenterY - totalBlockH / 2));
      if (hasTitle) {
        const titleTopY = logoY + logoHeight + logoGap;
        const titleCenterY = titleTopY + Math.round(titleSize / 2);
        titleYExpr = `(${titleCenterY}-text_h/2)`;
        textTopY = titleTopY;
        if (hasSub) {
          const subTopY = titleTopY + titleSize + subGap;
          const subCenterY = subTopY + Math.round(subSize / 2);
          subYExpr = `(${subCenterY}-text_h/2)`;
          textBottomY = subTopY + subSize;
        } else {
          textBottomY = titleTopY + titleSize;
        }
      }
    }

    // Subtle soft dark translucent scrim behind opening title text for crisp legibility over bright backgrounds
    const enableScrim = hasTitle && titleCard.scrim !== false;
    if (enableScrim) {
      const rawScrimOpacity = Number(
        titleCard.scrim_opacity !== undefined ? titleCard.scrim_opacity : titleCard.scrimOpacity
      );
      const scrimOpacity = Number.isFinite(rawScrimOpacity)
        ? Math.max(0, Math.min(0.85, rawScrimOpacity))
        : 0.42;

      if (scrimOpacity > 0) {
        const scrimCoreW = Math.max(64, Math.round(width * 0.60));
        const scrimCoreH = Math.max(36, (textBottomY - textTopY) + Math.round(height * 0.08));
        const blurSigma = Math.max(6, Math.round(height * 0.032));
        const blurPad = blurSigma * 3;
        const scrimTotalW = Math.min(width, scrimCoreW + blurPad * 2);
        const scrimTotalH = Math.min(height, scrimCoreH + blurPad * 2);
        const safeBlurSigma = Math.max(2, Math.min(blurSigma, Math.floor(Math.min(scrimTotalW, scrimTotalH) / 6)));
        const coreWClamped = Math.max(16, Math.min(scrimCoreW, scrimTotalW - 4));
        const coreHClamped = Math.max(16, Math.min(scrimCoreH, scrimTotalH - 4));
        const padX = Math.max(0, Math.floor((scrimTotalW - coreWClamped) / 2));
        const padY = Math.max(0, Math.floor((scrimTotalH - coreHClamped) / 2));
        const textMidY = Math.round((textTopY + textBottomY) / 2);
        const scrimOverlayX = Math.max(0, Math.floor((width - scrimTotalW) / 2));
        const scrimOverlayY = Math.max(0, Math.min(height - scrimTotalH, Math.round(textMidY - scrimTotalH / 2)));

        const scrimLabel = '[title_scrim]';
        const outLabel = `[vo${++overlayStep}]`;
        filterParts.push(
          `color=c=black:s=${coreWClamped}x${coreHClamped}:r=1:d=1,format=rgba,` +
          `colorchannelmixer=aa=${scrimOpacity.toFixed(2)},` +
          `pad=${scrimTotalW}:${scrimTotalH}:${padX}:${padY}:black@0,` +
          `gblur=sigma=${safeBlurSigma}:planes=0xF,` +
          `loop=loop=-1:size=1:start=0,settb=1/1000000,setpts=N/(${fps}*TB),trim=0:${overlayEnd},` +
          `fade=t=in:st=${tStart.toFixed(3)}:d=${effectiveFade.toFixed(3)}:alpha=1,` +
          `fade=t=out:st=${fadeOutStart.toFixed(3)}:d=${effectiveFade.toFixed(3)}:alpha=1${scrimLabel}`
        );
        filterParts.push(
          `${currentVideoLabel}${scrimLabel}overlay=x=${scrimOverlayX}:y=${scrimOverlayY}:format=auto:eof_action=pass:enable='between(t,${tStart.toFixed(3)},${tEnd.toFixed(3)})'${outLabel}`
        );
        currentVideoLabel = outLabel;
      }
    }

    // Optional transparent PNG logo overlay centered cleanly above the opening title text
    if (hasLogoInput) {
      const maxLogoW = Math.max(32, Math.round(width * 0.8));
      const logoLabel = '[title_logo]';
      const outLabel = `[vo${++overlayStep}]`;
      filterParts.push(
        `[${resolvedLogoInputIdx}:v]format=rgba,` +
        `scale=${maxLogoW}:${logoHeight}:force_original_aspect_ratio=decrease:flags=lanczos,` +
        `fps=${fps},trim=0:${overlayEnd},setpts=PTS-STARTPTS,` +
        `fade=t=in:st=${tStart.toFixed(3)}:d=${effectiveFade.toFixed(3)}:alpha=1,` +
        `fade=t=out:st=${fadeOutStart.toFixed(3)}:d=${effectiveFade.toFixed(3)}:alpha=1${logoLabel}`
      );
      filterParts.push(
        `${currentVideoLabel}${logoLabel}overlay=x=(W-w)/2:y=${logoY}:format=auto:eof_action=pass:enable='between(t,${tStart.toFixed(3)},${tEnd.toFixed(3)})'${outLabel}`
      );
      currentVideoLabel = outLabel;
    }

    if (hasTitle) {
      pushDrawtext({
        textFile: titleCard.titleTextFile,
        fontPath: titleCard.fontPath,
        fontSize: titleSize,
        yExpr: titleYExpr,
        start: tStart,
        end: tEnd,
        fade: tFade,
        box: false
      });

      if (hasSub) {
        pushDrawtext({
          textFile: titleCard.subtitleTextFile,
          fontPath: titleCard.italicFontPath || titleCard.fontPath,
          fontSize: subSize,
          yExpr: subYExpr,
          start: tStart + 0.2,
          end: tEnd,
          fade: tFade,
          box: false
        });
      }
    }
  }

  if (closingCard && closingCard.textFile) {
    const defaultDur = typeof closingCard.duration === 'number' ? closingCard.duration : 6.0;
    const cEnd = typeof closingCard.end === 'number'
      ? Math.min(totalDuration, closingCard.end)
      : Math.max(0.5, totalDuration - 0.3);
    const cStart = typeof closingCard.start === 'number'
      ? Math.max(0, closingCard.start)
      : Math.max(0, cEnd - defaultDur);
    const cFade = typeof closingCard.fade === 'number' ? closingCard.fade : 1.0;
    const closeSize = Number(closingCard.font_size || closingCard.fontSize) || Math.round(height * 0.034);
    const yExpr = closingCard.position === 'center' ? '(h*0.48-text_h/2)' : '(h*0.77-text_h/2)';

    pushDrawtext({
      textFile: closingCard.textFile,
      fontPath: closingCard.italicFontPath || closingCard.fontPath,
      fontSize: closeSize,
      yExpr,
      start: cStart,
      end: cEnd,
      fade: cFade,
      box: closingCard.box !== false,
      lineSpacing: 16
    });
  }

  const finalVideoLabel = '[v_out]';
  filterParts.push(`${currentVideoLabel}format=yuv420p${finalVideoLabel}`);

  // 4. Audio mixing: Flow diegetic SFX + continuous BGM with smooth fade-in/out
  const bgmInputIdx = clips.length;
  const effectiveSfxVol = Number.isFinite(Number(sfxVolume)) ? Number(sfxVolume) : 0.35;
  const effectiveBgmVol = Number.isFinite(Number(bgmVolume)) ? Number(bgmVolume) : 0.85;
  const finalAudioLabel = '[a_out]';

  if (hasBgm && effectiveBgmVol > 0) {
    const fadeInDur = Math.max(0.1, Math.min(Number(bgmFadeIn) || 1.5, totalDuration / 3));
    const fadeOutDur = Math.max(0.1, Math.min(Number(bgmFadeOut) || 3.0, totalDuration / 3));
    const fadeOutStart = Math.max(0, totalDuration - fadeOutDur);
    filterParts.push(`${currentAudioLabel}volume=${effectiveSfxVol}[a_sfx]`);
    filterParts.push(
      `[${bgmInputIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
      `atrim=0:${totalDuration.toFixed(3)},asetpts=PTS-STARTPTS,` +
      `volume=${effectiveBgmVol},afade=t=in:st=0:d=${fadeInDur.toFixed(3)},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutDur.toFixed(3)}[a_bgm]`
    );
    filterParts.push(
      `[a_sfx][a_bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95${finalAudioLabel}`
    );
  } else {
    filterParts.push(`${currentAudioLabel}volume=${effectiveSfxVol}${finalAudioLabel}`);
  }

  return {
    filterComplex: filterParts.join(';'),
    videoOutputLabel: finalVideoLabel,
    audioOutputLabel: finalAudioLabel,
    totalDuration: Number(totalDuration.toFixed(3)),
    effectiveXfade,
    xfadeOffsets
  };
}

/**
 * Assemble Silent-Cinema / Music-Driven master video in a single high-quality H.264 pass.
 */
async function compositeSilentCinema({
  videoFiles,
  outputVideoPath,
  width = 1920,
  height = 1080,
  fps = 30,
  xfadeDuration = 0.35,
  sfxVolume = 0.35,
  bgmPath = null,
  bgmVolume = 0.85,
  bgmStartSec = 0,
  bgmFadeIn = 1.5,
  bgmFadeOut = 3.0,
  titleCard = null,
  closingCard = null,
  loudness = null
}) {
  if (!Array.isArray(videoFiles) || videoFiles.length === 0) {
    throw new Error('compositeSilentCinema: Không có video clips để ghép!');
  }

  const assembleBase = path.join(config.PROJECT_DIR, 'renders', 'temp_assemble');
  if (!fs.existsSync(assembleBase)) fs.mkdirSync(assembleBase, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(assembleBase, 'cinema_'));
  lifecycle.registerTempDir(tempDir);

  try {
    // MD5 duplicate video guard
    const seenVideoHashes = new Map();
    const clips = [];
    for (let i = 0; i < videoFiles.length; i++) {
      const vf = videoFiles[i];
      if (!vf || !fs.existsSync(vf)) {
        throw new Error(`Không tìm thấy clip thứ ${i + 1}: ${vf}`);
      }
      const probe = probeVideoStream(vf);
      if (!probe.valid) {
        throw new Error(`Clip thứ ${i + 1} (${path.basename(vf)}) không hợp lệ qua ffprobe: ${probe.reason}`);
      }
      const vHash = await lifecycle.hashFileMd5Stream(vf);
      if (seenVideoHashes.has(vHash)) {
        const prevIdx = seenVideoHashes.get(vHash);
        throw new Error(`PHÁT HIỆN LỖI LẶP VIDEO (Video Doubling): Phân cảnh ${i + 1} (${path.basename(vf)}) trùng md5 100% với Phân cảnh ${prevIdx + 1}! MD5: ${vHash}.`);
      }
      seenVideoHashes.set(vHash, i);
      clips.push({
        videoFile: vf,
        duration: probe.duration,
        hasAudio: hasAudioStream(vf)
      });
    }

    const boldFont = resolveUnicodeFont({ style: 'bold' });
    const italicFont = resolveUnicodeFont({ style: 'italic' });
    const regularFont = resolveUnicodeFont({ style: 'regular' });

    const effectiveBgm = (bgmPath && bgmPath !== 'none' && bgmVolume > 0 && fs.existsSync(bgmPath)) ? bgmPath : null;

    let resolvedLogoPath = null;
    if (titleCard && (titleCard.logo_path || titleCard.logoPath)) {
      const rawLogo = String(titleCard.logo_path || titleCard.logoPath).trim();
      if (rawLogo) {
        const candidateLogo = path.isAbsolute(rawLogo) ? rawLogo : path.resolve(config.PROJECT_DIR, rawLogo);
        const logoProbe = probeImageStream(candidateLogo);
        if (logoProbe.valid) {
          resolvedLogoPath = candidateLogo;
        } else {
          console.warn(`[!] Cảnh báo: Bỏ qua title_card.logo_path không hợp lệ (${rawLogo}): ${logoProbe.reason}`);
        }
      }
    }

    let resolvedTitleCard = null;
    if (titleCard && (titleCard.title || resolvedLogoPath)) {
      let titleTextFile = null;
      if (titleCard.title) {
        titleTextFile = path.join(tempDir, 'title_main.txt');
        fs.writeFileSync(titleTextFile, String(titleCard.title).trim(), 'utf8');
      }
      let subtitleTextFile = null;
      if (titleCard.subtitle) {
        subtitleTextFile = path.join(tempDir, 'title_sub.txt');
        fs.writeFileSync(subtitleTextFile, String(titleCard.subtitle).trim(), 'utf8');
      }
      const { logo_path: _lp, logoPath: _lpc, ...restTitleCard } = titleCard;
      resolvedTitleCard = {
        ...restTitleCard,
        titleTextFile,
        subtitleTextFile,
        fontPath: titleCard.font_path || boldFont || regularFont,
        italicFontPath: titleCard.subtitle_font_path || italicFont || regularFont,
        ...(resolvedLogoPath ? {
          hasLogo: true,
          logoPath: resolvedLogoPath,
          logoInputIdx: effectiveBgm ? clips.length + 1 : clips.length
        } : {})
      };
    }

    let resolvedClosingCard = null;
    if (closingCard && closingCard.text) {
      const closeTextFile = path.join(tempDir, 'closing_quote.txt');
      const wrapped = wrapCardText(closingCard.text, closingCard.max_chars_per_line || 48);
      fs.writeFileSync(closeTextFile, wrapped, 'utf8');
      resolvedClosingCard = {
        ...closingCard,
        textFile: closeTextFile,
        fontPath: closingCard.font_path || regularFont,
        italicFontPath: closingCard.font_path || italicFont || regularFont
      };
    }

    const graph = buildSilentCinemaFilterGraph({
      clips,
      width,
      height,
      fps,
      xfadeDuration,
      sfxVolume,
      hasBgm: Boolean(effectiveBgm),
      bgmVolume,
      bgmFadeIn,
      bgmFadeOut,
      titleCard: resolvedTitleCard,
      closingCard: resolvedClosingCard
    });

    const outDir = path.dirname(outputVideoPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const winOutputVideoPath = config.toWinPath(outputVideoPath);

    console.log(`\n=== CHẾ ĐỘ DỰNG ĐIỆN ẢNH KHÔNG LỜI THOẠI (SILENT CINEMA / MUSIC-DRIVEN) ===`);
    console.log(`Số clips: ${clips.length} | Chuẩn hóa: ${width}x${height} @ ${fps}fps | Xfade: ${graph.effectiveXfade}s`);
    if (resolvedLogoPath) {
      console.log(`Logo mở đầu: ${path.basename(resolvedLogoPath)}`);
    }
    console.log(`Hòa âm: Flow SFX (${(sfxVolume * 100).toFixed(0)}%) + BGM (${effectiveBgm ? `${(bgmVolume * 100).toFixed(0)}% — ${path.basename(effectiveBgm)}` : 'TẮT'})`);
    console.log(`Dự kiến tổng thời lượng: ${graph.totalDuration.toFixed(2)}s`);

    const ffmpegArgs = ['-nostdin', '-y'];
    for (const vf of videoFiles) {
      ffmpegArgs.push('-i', config.toWinPath(vf));
    }
    if (effectiveBgm) {
      if (Number(bgmStartSec) > 0) {
        ffmpegArgs.push('-ss', String(bgmStartSec));
      }
      ffmpegArgs.push('-stream_loop', '-1', '-i', config.toWinPath(effectiveBgm));
    }
    if (resolvedLogoPath) {
      ffmpegArgs.push('-loop', '1', '-i', config.toWinPath(resolvedLogoPath));
    }

    ffmpegArgs.push(
      '-filter_complex', graph.filterComplex,
      '-map', graph.videoOutputLabel,
      '-map', graph.audioOutputLabel,
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '17',
      '-pix_fmt', 'yuv420p',
      '-r', String(fps),
      '-c:a', 'aac',
      '-b:a', '192k',
      '-movflags', '+faststart',
      winOutputVideoPath
    );

    try {
      lifecycle.runExecFileSync('ffmpeg', ffmpegArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: lifecycle.getFfmpegTimeoutMs()
      });
    } catch (err) {
      console.error(`[!] Lỗi ffmpeg xuất silent-cinema master:`, err.stderr ? err.stderr.toString() : err.message);
      throw err;
    }

    const verification = probeVideoStream(outputVideoPath);
    if (!verification.valid) {
      throw new Error(`Master video xuất ra không vượt qua kiểm định ffprobe: ${verification.reason}`);
    }

    let loudnessTelemetry = null;
    const loudnessCfg = loudness && typeof loudness === 'object' ? loudness : null;
    if (loudnessCfg && loudnessCfg.enabled) {
      loudnessTelemetry = applyLoudnessNormalization(outputVideoPath, outputVideoPath, loudnessCfg);
    }

    const finalSize = (fs.statSync(outputVideoPath).size / 1024 / 1024).toFixed(2);
    console.log(`\n============================================================`);
    console.log(`✓ XUẤT THÀNH PHẨM SILENT-CINEMA MASTER THÀNH CÔNG:`);
    console.log(`  File: ${outputVideoPath}`);
    console.log(`  Độ phân giải: ${verification.width}x${verification.height} | Thời lượng: ${verification.duration.toFixed(2)}s | Dung lượng: ${finalSize} MB`);
    console.log(`============================================================`);

    return {
      outputVideoPath,
      duration: verification.duration,
      width: verification.width,
      height: verification.height,
      sizeMB: finalSize,
      timelines: clips,
      xfadeOffsets: graph.xfadeOffsets,
      ...(loudnessTelemetry ? { loudness: loudnessTelemetry } : {})
    };
  } finally {
    try {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      if (fs.existsSync(assembleBase) && fs.readdirSync(assembleBase).length === 0) {
        fs.rmdirSync(assembleBase);
      }
    } catch {}
    lifecycle.unregisterTempDir(tempDir);
  }
}

/**
 * Composite entire project in a single H.264 encoding pass:
 * Video clips concat + Voiceover padding/concat + Ambient mixing + Subtitle burn + Deterministic scratch cleanup
 */
async function compositeVideo({
  videoFiles,
  audioFiles = [],
  assSubtitlePath,
  subtitles_path,
  outputVideoPath,
  voiceVolume = 1.0,
  ambientVolume = 0.25,
  sfxLowpassHz = 300,
  bgmPath = null,
  bgmVolume = 0.15,
  bgmStartSec = 0,
  delays = [],
  aspectRatio = '16:9',
  burnSubtitles = true,
  loudness = null
}) {
  const assembleBase = path.join(config.PROJECT_DIR, 'renders', 'temp_assemble');
  if (!fs.existsSync(assembleBase)) fs.mkdirSync(assembleBase, { recursive: true });
  // Per-invocation isolated scratch directory (A09)
  const tempDir = fs.mkdtempSync(path.join(assembleBase, 'job_'));
  lifecycle.registerTempDir(tempDir);

  try {
    // 0. MD5 duplicate check across audio files (Voice Doubling Prevention)
    const seenAudioHashes = new Map();
    for (let i = 0; i < audioFiles.length; i++) {
      const aFile = audioFiles[i];
      if (aFile && fs.existsSync(aFile)) {
        const hash = await lifecycle.hashFileMd5Stream(aFile);
        if (seenAudioHashes.has(hash)) {
          const prevIdx = seenAudioHashes.get(hash);
          throw new Error(`PHÁT HIỆN LỖI LẶP VOICE (Voice Doubling): Phân cảnh ${i + 1} (${path.basename(aFile)}) trùng md5 100% với Phân cảnh ${prevIdx + 1}! MD5: ${hash}. Dừng quy trình xuất master.`);
        }
        seenAudioHashes.set(hash, i);
      }
    }

    // 0b. MD5 duplicate check across video files (Video Doubling Prevention)
    const seenVideoHashes = new Map();
    for (let i = 0; i < videoFiles.length; i++) {
      const vFile = videoFiles[i];
      if (vFile && fs.existsSync(vFile)) {
        const vHash = await lifecycle.hashFileMd5Stream(vFile);
        if (seenVideoHashes.has(vHash)) {
          const prevIdx = seenVideoHashes.get(vHash);
          throw new Error(`PHÁT HIỆN LỖI LẶP VIDEO (Video Doubling): Phân cảnh ${i + 1} (${path.basename(vFile)}) trùng md5 100% với Phân cảnh ${prevIdx + 1}! MD5: ${vHash}. Dừng quy trình xuất master.`);
        }
        seenVideoHashes.set(vHash, i);
      }
    }

    const activeSubPath = subtitles_path !== undefined ? subtitles_path : assSubtitlePath;
    const effectiveBurnSubtitles = Boolean(burnSubtitles && activeSubPath && fs.existsSync(activeSubPath));
    const hasVoiceTrack = Boolean(audioFiles && audioFiles.some(f => f && fs.existsSync(f)));

    console.log(`=== BẮT ĐẦU QUÁ TRÌNH GHÉP NỐI & HẬU KỲ (COMPOSITOR) ===`);
    console.log(`Số phân cảnh video: ${videoFiles.length}`);
    console.log(`Số file voiceover: ${audioFiles.length}`);
    console.log(`Tỷ lệ khung hình: ${aspectRatio} | Hardsub: ${effectiveBurnSubtitles ? 'BẬT' : 'TẮT (Clean Footage)'}`);

    // 1. Measure video durations & prepare audio padding if voice track is present
    const paddedAudioList = path.join(tempDir, 'audio_concat.txt');
    let audioConcatContent = '';
    const timelines = [];

    for (let i = 0; i < videoFiles.length; i++) {
      const vFile = videoFiles[i];
      const vDur = getDuration(vFile);
      const aFile = audioFiles[i];
      const paddedAudio = path.join(tempDir, `padded_${String(i + 1).padStart(2, '0')}.wav`);

      let aDur = 0;
      const delaySec = (delays && delays[i] !== undefined) ? delays[i] : 0.3;
      const delayMs = Math.round(delaySec * 1000);

      if (hasVoiceTrack) {
        if (aFile && fs.existsSync(aFile)) {
          aDur = getDuration(aFile);
          const winAFile = config.toWinPath(aFile);
          const winPaddedAudio = config.toWinPath(paddedAudio);
          lifecycle.runExecFileSync('ffmpeg', [
            '-nostdin',
            '-y',
            '-i', winAFile,
            '-af', `adelay=${delayMs}|${delayMs},apad=whole_dur=${vDur}`,
            '-ar', '44100',
            '-ac', '2',
            '-t', String(vDur),
            winPaddedAudio
          ], { stdio: 'ignore', timeout: lifecycle.getFfmpegTimeoutMs() });
        } else {
          const winPaddedAudio = config.toWinPath(paddedAudio);
          lifecycle.runExecFileSync('ffmpeg', [
            '-nostdin',
            '-y',
            '-f', 'lavfi',
            '-i', 'anullsrc=r=44100:cl=stereo',
            '-t', String(vDur),
            winPaddedAudio
          ], { stdio: 'ignore', timeout: lifecycle.getFfmpegTimeoutMs() });
        }
        const winPadded = config.toWinPath(paddedAudio).replace(/\\/g, '/').replace(/'/g, "'\\''");
        audioConcatContent += `file '${winPadded}'\n`;
      }

      timelines.push({
        shotIndex: i + 1,
        videoFile: vFile,
        duration: vDur,
        audioDuration: aDur,
        hasAudio: hasAudioStream(vFile)
      });
    }

    // 2. Concatenate padded voiceover into master_voice.wav (only when voice track exists)
    const masterVoice = path.join(tempDir, 'master_voice.wav');
    const winMasterVoice = config.toWinPath(masterVoice);
    if (hasVoiceTrack) {
      fs.writeFileSync(paddedAudioList, audioConcatContent, 'utf8');
      const winPaddedAudioList = config.toWinPath(paddedAudioList);
      lifecycle.runExecFileSync('ffmpeg', [
        '-nostdin',
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', winPaddedAudioList,
        '-c:a', 'pcm_s16le',
        winMasterVoice
      ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfmpegTimeoutMs() });
      console.log(`[✓] Đã tạo master voice track: ${getDuration(masterVoice).toFixed(2)}s`);
    }

    // 3. Single-Pass Final Compositing: Video concat + 1080p Lanczos upscale + Optional Subtitle burn + Multi-bus Audio Mix
    // Eliminates redundant two-pass H.264 re-encoding bottleneck during clip assembly
    console.log(`[-] Đang nối clip, hòa âm đa tầng, upscale 1080p Full HD${effectiveBurnSubtitles ? ' và burn phụ đề ASS' : ''} (1-Pass H.264)...`);
    const outDir = path.dirname(outputVideoPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const shouldBurnSubtitles = effectiveBurnSubtitles;
    const winAssSubtitlePath = shouldBurnSubtitles ? escapeFfmpegSubtitlePath(activeSubPath) : '';
    const winOutputVideoPath = config.toWinPath(outputVideoPath);

    const isVertical = aspectRatio === '9:16';
    const scaleFilter = isVertical ? 'scale=1080:1920:flags=lanczos' : 'scale=1920:1080:flags=lanczos';
    const subFilter = shouldBurnSubtitles ? `,subtitles='${winAssSubtitlePath}'` : '';

    // Resolve BGM (Background Music)
    const defaultBgm = path.join(config.PROJECT_DIR, 'assets', 'bgm.mp3');
    const isBgmDisabled = bgmPath === 'none' || bgmVolume <= 0;
    const effectiveBgm = isBgmDisabled ? null : ((bgmPath && fs.existsSync(bgmPath)) ? bgmPath : (fs.existsSync(defaultBgm) ? defaultBgm : null));
    const winBgm = effectiveBgm ? config.toWinPath(effectiveBgm) : null;
    const parsedBgmStart = Number(bgmStartSec);
    const safeBgmStartSec = (Number.isFinite(parsedBgmStart) && parsedBgmStart > 0) ? parsedBgmStart : 0;
    const rawDur = timelines.reduce((sum, item) => sum + (item.duration || 0), 0);
    const fadeOutStart = Math.max(0, rawDur - 2.0).toFixed(2);

    const ffmpegArgs = ['-nostdin', '-y'];
    for (const vf of videoFiles) {
      ffmpegArgs.push('-i', config.toWinPath(vf));
    }

    let nextInputIdx = videoFiles.length;
    let voiceInputIdx = -1;
    if (hasVoiceTrack) {
      voiceInputIdx = nextInputIdx++;
      ffmpegArgs.push('-i', winMasterVoice);
    }

    let bgmInputIdx = -1;
    if (effectiveBgm) {
      bgmInputIdx = nextInputIdx++;
      if (safeBgmStartSec > 0) {
        ffmpegArgs.push('-ss', String(safeBgmStartSec));
      }
      ffmpegArgs.push('-stream_loop', '-1', '-i', winBgm);
    }

    // Build video & ambient SFX chain in 1 pass
    const filterParts = [];
    let sfxSourceLabel = '';

    if (videoFiles.length === 1) {
      filterParts.push(`[0:v]${scaleFilter},setsar=1${subFilter}[v]`);
      if (timelines[0].hasAudio) {
        sfxSourceLabel = '[0:a]';
      } else {
        const dur0 = Math.max(0.1, timelines[0].duration || 1.0);
        filterParts.push(`anullsrc=r=44100:cl=stereo:d=${dur0}[a_null_0]`);
        sfxSourceLabel = '[a_null_0]';
      }
    } else {
      const concatPairs = [];
      for (let idx = 0; idx < videoFiles.length; idx++) {
        filterParts.push(`[${idx}:v]${scaleFilter},setsar=1[v${idx}]`);
        if (timelines[idx].hasAudio) {
          concatPairs.push(`[v${idx}][${idx}:a]`);
        } else {
          const durIdx = Math.max(0.1, timelines[idx].duration || 1.0);
          filterParts.push(`anullsrc=r=44100:cl=stereo:d=${durIdx}[a_null_${idx}]`);
          concatPairs.push(`[v${idx}][a_null_${idx}]`);
        }
      }
      if (shouldBurnSubtitles) {
        filterParts.push(`${concatPairs.join('')}concat=n=${videoFiles.length}:v=1:a=1[v_cat][a_cat]`);
        filterParts.push(`[v_cat]subtitles='${winAssSubtitlePath}'[v]`);
      } else {
        filterParts.push(`${concatPairs.join('')}concat=n=${videoFiles.length}:v=1:a=1[v][a_cat]`);
      }
      sfxSourceLabel = '[a_cat]';
    }

    const sfxLowpassFilter = (hasVoiceTrack && Number(sfxLowpassHz) > 0) ? `lowpass=f=${Number(sfxLowpassHz)},` : '';

    if (hasVoiceTrack && effectiveBgm) {
      console.log(`    [-] Hòa âm đa tầng 3 nguồn: Dải âm gốc Flow (${(ambientVolume * 100).toFixed(0)}% SFX${sfxLowpassFilter ? ` lowpass=${Number(sfxLowpassHz)}Hz` : ''}) + Voiceover (${(voiceVolume * 100).toFixed(0)}% Lời thoại) + BGM (${(bgmVolume * 100).toFixed(0)}% Nhạc nền)...`);
      filterParts.push(
        `${sfxSourceLabel}${sfxLowpassFilter}volume=${ambientVolume}[a_sfx]`,
        `[${voiceInputIdx}:a]volume=${voiceVolume}[a_voice]`,
        `[${bgmInputIdx}:a]volume=${bgmVolume},afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=2[a_bgm]`,
        `[a_sfx][a_voice][a_bgm]amix=inputs=3:duration=first:dropout_transition=2:normalize=0[a]`
      );
    } else if (hasVoiceTrack && !effectiveBgm) {
      console.log(`    [-] Hòa âm đa tầng 2 nguồn: Dải âm gốc Flow (${(ambientVolume * 100).toFixed(0)}% SFX${sfxLowpassFilter ? ` lowpass=${Number(sfxLowpassHz)}Hz` : ''}) + Voiceover (${(voiceVolume * 100).toFixed(0)}% Lời thoại)...`);
      filterParts.push(
        `${sfxSourceLabel}${sfxLowpassFilter}volume=${ambientVolume}[a_sfx]`,
        `[${voiceInputIdx}:a]volume=${voiceVolume}[a_voice]`,
        `[a_sfx][a_voice]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[a]`
      );
    } else if (!hasVoiceTrack && effectiveBgm) {
      console.log(`    [-] Hòa âm 2 nguồn: Dải âm gốc Flow (${(ambientVolume * 100).toFixed(0)}% SFX) + BGM (${(bgmVolume * 100).toFixed(0)}% Nhạc nền)...`);
      filterParts.push(
        `${sfxSourceLabel}volume=${ambientVolume}[a_sfx]`,
        `[${bgmInputIdx}:a]volume=${bgmVolume},afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=2[a_bgm]`,
        `[a_sfx][a_bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[a]`
      );
    } else {
      console.log(`    [-] Sử dụng toàn bộ dải âm thanh SFX gốc từ Google Flow (Phim thuần SFX, không có thoại)...`);
      filterParts.push(`${sfxSourceLabel}volume=1.0[a]`);
    }

    const filterStr = filterParts.join(';');
    ffmpegArgs.push(
      '-filter_complex', filterStr,
      '-map', '[v]',
      '-map', '[a]',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '17',
      '-c:a', 'aac',
      '-b:a', '192k',
      winOutputVideoPath
    );

    try {
      lifecycle.runExecFileSync('ffmpeg', ffmpegArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: lifecycle.getFfmpegTimeoutMs()
      });
    } catch (err) {
      console.error(`[!] Lỗi ffmpeg xuất master:`, err.stderr ? err.stderr.toString() : err.message);
      throw err;
    }

    let loudnessTelemetry = null;
    const loudnessCfg = loudness && typeof loudness === 'object' ? loudness : null;
    if (loudnessCfg && loudnessCfg.enabled) {
      loudnessTelemetry = applyLoudnessNormalization(outputVideoPath, outputVideoPath, loudnessCfg);
    }

    const finalDur = getDuration(outputVideoPath);
    const finalSize = (fs.statSync(outputVideoPath).size / 1024 / 1024).toFixed(2);
    console.log(`\n============================================================`);
    console.log(`✓ XUẤT THÀNH PHẨM MASTER THÀNH CÔNG:`);
    console.log(`  File: ${outputVideoPath}`);
    console.log(`  Thời lượng: ${finalDur.toFixed(2)}s | Dung lượng: ${finalSize} MB`);
    console.log(`============================================================`);

    return {
      outputVideoPath,
      duration: finalDur,
      sizeMB: finalSize,
      timelines,
      ...(loudnessTelemetry ? { loudness: loudnessTelemetry } : {})
    };
  } finally {
    // Deterministic cleanup of THIS invocation's scratch files only (A09)
    try {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      if (fs.existsSync(assembleBase) && fs.readdirSync(assembleBase).length === 0) {
        fs.rmdirSync(assembleBase);
      }
    } catch {}
    lifecycle.unregisterTempDir(tempDir);
  }
}

/**
 * Extract verification keyframes at specific timestamps
 */
function extractVerificationFrames(videoPath, timestamps, outputDir) {
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  const frames = [];
  const winVideoPath = config.toWinPath(videoPath);

  for (const t of timestamps) {
    const cleanT = config.sanitizeIdentifier(String(t).replace(/:/g, '_'), 'frame');
    const outFile = path.resolve(outputDir, `frame_${cleanT}.jpg`);
    if (!config.isPathContained(outputDir, outFile)) {
      throw new Error(`Unsafe verification frame path outside outputDir: ${outFile}`);
    }
    const winOutFile = config.toWinPath(outFile);
    try {
      lifecycle.runExecFileSync('ffmpeg', [
        '-nostdin',
        '-y',
        '-ss', String(t),
        '-i', winVideoPath,
        '-update', '1',
        '-frames:v', '1',
        winOutFile
      ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfmpegTimeoutMs() });
      if (fs.existsSync(outFile)) {
        frames.push({ timestamp: t, path: outFile });
      }
    } catch (e) {
      console.warn(`[!] Không thể trích xuất frame tại ${t}:`, e.message);
    }
  }

  return frames;
}

/**
 * Verify integrity and extract QA snapshots for all rendered scene clips.
 * Resolves both modern episode-scoped directories (`renders/<episode>/shot_*.mp4`)
 * and legacy top-level `renders/shot_*.mp4` clips.
 */
function verifyRenderedShots(rendersDir = config.RENDERS_DIR, qaDir = null) {
  const targetQa = qaDir || path.join(rendersDir, 'qa_inspect');
  if (!fs.existsSync(targetQa)) fs.mkdirSync(targetQa, { recursive: true });

  const SKIP_SUBDIRS = new Set(['qa_inspect', 'diagnostics', 'shorts', '.locks']);
  const entries = fs.readdirSync(rendersDir, { withFileTypes: true });
  const clipTargets = [];

  for (const ent of entries) {
    if (ent.isFile() && ent.name.startsWith('shot_') && ent.name.endsWith('.mp4')) {
      clipTargets.push({
        episode: null,
        sid: ent.name.replace(/\.mp4$/, ''),
        mp4Path: path.join(rendersDir, ent.name)
      });
    } else if (ent.isDirectory() && !SKIP_SUBDIRS.has(ent.name) && !ent.name.startsWith('temp_') && !ent.name.startsWith('.')) {
      const epDir = path.join(rendersDir, ent.name);
      try {
        const epFiles = fs.readdirSync(epDir)
          .filter(f => f.startsWith('shot_') && f.endsWith('.mp4'))
          .sort();
        for (const f of epFiles) {
          clipTargets.push({
            episode: ent.name,
            sid: f.replace(/\.mp4$/, ''),
            mp4Path: path.join(epDir, f)
          });
        }
      } catch {}
    }
  }

  clipTargets.sort((a, b) => {
    const keyA = a.episode ? `${a.episode}/${a.sid}` : a.sid;
    const keyB = b.episode ? `${b.episode}/${b.sid}` : b.sid;
    return keyA.localeCompare(keyB);
  });

  const results = [];

  for (const target of clipTargets) {
    const { episode, sid, mp4Path } = target;
    const safePrefix = episode ? `${config.sanitizeIdentifier(episode, 'ep')}_${config.sanitizeIdentifier(sid, 'shot')}` : config.sanitizeIdentifier(sid, 'shot');
    const snapPath = path.resolve(targetQa, `${safePrefix}_mid.jpg`);
    if (!config.isPathContained(targetQa, snapPath)) {
      throw new Error(`Unsafe QA snapshot path outside targetQa: ${snapPath}`);
    }
    const size = fs.statSync(mp4Path).size;

    if (size > 50000) {
      if (!fs.existsSync(snapPath)) {
        try {
          lifecycle.runExecFileSync('ffmpeg', [
            '-nostdin',
            '-y',
            '-ss', '00:00:04',
            '-i', config.toWinPath(mp4Path),
            '-frames:v', '1',
            '-q:v', '2',
            config.toWinPath(snapPath)
          ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfmpegTimeoutMs() });
        } catch {}
      }
      const ok = fs.existsSync(snapPath) && fs.statSync(snapPath).size > 10000;
      results.push({
        ...(episode ? { episode } : {}),
        shotId: sid,
        sizeMb: (size / 1024 / 1024).toFixed(2),
        verified: ok,
        snapshot: snapPath
      });
    } else {
      results.push({
        ...(episode ? { episode } : {}),
        shotId: sid,
        sizeMb: (size / 1024 / 1024).toFixed(2),
        verified: false,
        error: 'File corrupt or too small'
      });
    }
  }

  return results;
}

/**
 * Render a 2D still image into a Ken Burns animated MP4 clip matching shot duration.
 */
function renderMotionStill({
  imagePath,
  duration,
  outputPath,
  effect = 'zoom_in',
  fps = 30,
  width = 1920,
  height = 1080
}) {
  const winImagePath = config.toWinPath(imagePath);
  const winOutputPath = config.toWinPath(outputPath);
  const frames = Math.max(1, Math.ceil(duration * fps));

  let filter = '';
  switch (effect) {
    case 'zoom_out':
      filter = `zoompan=z='max(1.25-0.0015*on,1.0)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
      break;
    case 'pan_left':
      filter = `zoompan=z=1.15:x='max(0,(iw-iw/zoom)*(1-on/${frames}))':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
      break;
    case 'pan_right':
      filter = `zoompan=z=1.15:x='min(iw-iw/zoom,(iw-iw/zoom)*(on/${frames}))':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
      break;
    case 'zoom_in':
    default:
      filter = `zoompan=z='min(zoom+0.0015,1.25)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`;
      break;
  }

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  lifecycle.runExecFileSync('ffmpeg', [
    '-nostdin',
    '-y',
    '-loop', '1',
    '-i', winImagePath,
    '-vf', `${filter},format=yuv420p`,
    '-t', duration.toFixed(3),
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    winOutputPath
  ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: lifecycle.getFfmpegTimeoutMs() });
  return outputPath;
}

/**
 * Assemble Minimalist Explainer Master Video via FFmpeg Concat Demuxer (Static Hard Cuts, 0 Ken Burns)
 * Rapid 1-pass assembly in ~0.5s - 1.0s directly synchronized to master audio.
 */
function assembleStaticCuts({
  shots, // Array of { imagePath, duration }
  audioMasterPath,
  outputPath,
  aspectRatio = '16:9'
}) {
  if (!shots || shots.length === 0) {
    throw new Error('assembleStaticCuts: Mảng shots rỗng!');
  }
  if (!fs.existsSync(audioMasterPath)) {
    throw new Error(`assembleStaticCuts: Không tìm thấy file audio master tại: ${audioMasterPath}`);
  }

  // 0. MD5 Image Doubling Prevention
  const seenImageHashes = new Map();
  for (let i = 0; i < shots.length; i++) {
    const imgPath = shots[i].imagePath;
    if (!fs.existsSync(imgPath)) {
      throw new Error(`[!] Không tìm thấy ảnh cho shot ${i + 1}: ${imgPath}`);
    }
    const hash = lifecycle.hashFileMd5ChunkedSync(imgPath);
    if (seenImageHashes.has(hash)) {
      const prevIdx = seenImageHashes.get(hash);
      throw new Error(`PHÁT HIỆN LỖI TRÙNG ẢNH (Image Doubling): Shot ${i + 1} (${path.basename(imgPath)}) trùng md5 100% với Shot ${prevIdx + 1}! MD5: ${hash}. Dừng quy trình xuất master.`);
    }
    seenImageHashes.set(hash, i);
  }

  // 1. Build ffconcat version 1.0 with escaped file paths (A14)
  const concatLines = ['ffconcat version 1.0'];
  for (const s of shots) {
    const winImg = config.toWinPath(s.imagePath).replace(/\\/g, '/').replace(/'/g, "'\\''");
    concatLines.push(`file '${winImg}'`);
    concatLines.push(`duration ${Number(s.duration).toFixed(3)}`);
  }
  const lastImg = shots[shots.length - 1].imagePath;
  const winLast = config.toWinPath(lastImg).replace(/\\/g, '/').replace(/'/g, "'\\''");
  concatLines.push(`file '${winLast}'`);

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  // Per-invocation unique concat plan to prevent cross-process collisions (A09)
  const concatFile = path.join(outDir, `concat_plan_${process.pid}_${Date.now()}.txt`);
  fs.writeFileSync(concatFile, concatLines.join('\n'), 'utf8');

  const isShorts = aspectRatio === '9:16';
  const scaleFilter = isShorts
    ? 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,format=yuv420p'
    : 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,format=yuv420p';

  console.log(`[-] Running 1-pass FFmpeg Concat Demuxer for ${shots.length} static cuts...`);
  try {
    lifecycle.runExecFileSync('ffmpeg', [
      '-nostdin',
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', config.toWinPath(concatFile),
      '-i', config.toWinPath(audioMasterPath),
      '-vf', scaleFilter,
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '18',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      config.toWinPath(outputPath)
    ], { stdio: ['ignore', 'inherit', 'inherit'], timeout: lifecycle.getFfmpegTimeoutMs() });
  } finally {
    try {
      if (fs.existsSync(concatFile)) fs.unlinkSync(concatFile);
    } catch {}
  }

  console.log(`[✓] Master video created: ${outputPath} (${(fs.statSync(outputPath).size / (1024 * 1024)).toFixed(2)} MB)`);
  return outputPath;
}

/**
 * High-level orchestration to assemble an entire storyboard (Static cuts demuxer, Silent-Cinema, or Video clip concat).
 */
async function assembleStoryboard(sb, options = {}) {
  const {
    noSubs = false,
    sbPath = '',
    resolution = null,
    audioMix = null,
    allowPartial = false,
    voiceDir = null
  } = options;

  const shots = sb.shots || [];
  const baseName = sbPath ? path.basename(sbPath, '.json') : 'storyboard';
  const safeBaseName = config.sanitizeIdentifier(baseName, 'storyboard');
  const rawEpisodeName = sb.series_id || (sb.project && sb.project.id ? sb.project.id : '') || sb.project_name || baseName;
  const episodeName = config.sanitizeIdentifier(rawEpisodeName, 'storyboard');
  let epRenderDir = path.resolve(config.RENDERS_DIR, episodeName);
  if (!config.isPathContained(config.RENDERS_DIR, epRenderDir)) {
    throw new Error(`Đường dẫn thư mục render không an toàn: ${epRenderDir}`);
  }
  let audioDir = path.resolve(config.AUDIO_DIR, episodeName);
  if (!config.isPathContained(config.AUDIO_DIR, audioDir)) {
    throw new Error(`Đường dẫn thư mục audio không an toàn: ${audioDir}`);
  }
  const fallbackAudioDir = path.resolve(config.AUDIO_DIR, safeBaseName);
  if (!fs.existsSync(audioDir) && config.isPathContained(config.AUDIO_DIR, fallbackAudioDir) && fs.existsSync(fallbackAudioDir)) {
    audioDir = fallbackAudioDir;
  }
  const candidateAudioDirs = Array.from(new Set([
    voiceDir,
    audioDir,
    path.resolve(config.AUDIO_DIR, episodeName),
    fallbackAudioDir
  ].filter(Boolean)));
  const findAudioFile = (filename) => {
    for (const dir of candidateAudioDirs) {
      const candidate = path.join(dir, filename);
      if (fs.existsSync(candidate)) return candidate;
    }
    return path.join(voiceDir || audioDir, filename);
  };
  const resolveShotId = (shot, index) => {
    const rawShotId = (shot && shot.id) || `shot_${String(index + 1).padStart(2, '0')}`;
    return config.sanitizeIdentifier(String(rawShotId), `shot_${index + 1}`);
  };
  const resolveMasterOutputPath = (fileName) => {
    const outPath = path.resolve(config.OUTPUT_DIR, fileName);
    if (!config.isPathContained(config.OUTPUT_DIR, outPath)) {
      throw new Error(`Đường dẫn xuất master video không an toàn: ${outPath}`);
    }
    return outPath;
  };
  const findStillImageForShot = (shot, shotId) => {
    const possibleImgs = [
      path.join(epRenderDir, `${shotId}.png`),
      path.join(epRenderDir, `${shotId}.jpg`),
      path.join(config.RENDERS_DIR, `${shotId}.png`),
      path.join(config.RENDERS_DIR, `${shotId}.jpg`),
      (shot && shot.image ? path.resolve(config.PROJECT_DIR, shot.image) : null)
    ].filter(Boolean);
    return possibleImgs.find(p => fs.existsSync(p)) || null;
  };

  const effectiveAudioMix = audioMix
    ? { ...(sb.audio_mix || {}), ...audioMix }
    : (sb.audio_mix || {});
  const effectiveSb = audioMix ? { ...sb, audio_mix: effectiveAudioMix } : sb;
  const rawResolution = resolution || sb.resolution || (sb.project && sb.project.resolution) || '1080p';
  const effectiveResolution = config.sanitizeIdentifier(String(rawResolution), '1080p');

  const isShorts = (sb.aspect_ratio === '9:16') ||
                   (sb.geometry && sb.geometry.aspect_ratio === '9:16') ||
                   (sb.format === 'shorts_40s') ||
                   (sb.project && (sb.project.mode === 'shorts' || sb.project.aspect_ratio === '9:16'));
  const noHardsub = noSubs ||
                    sb.hardsub === false ||
                    (sb.subtitles && (sb.subtitles.hardsub === false || sb.subtitles.enabled === false)) ||
                    (sb.project && sb.project.hardsub === false);
  const loudnessCfg = resolveLoudnessConfig(effectiveSb, options);

  const isSilentCinema = isSilentCinemaStoryboard(sb, options.env);
  const requestsMotion = (
    sb.pacing === 'motion_video' ||
    Boolean(sb.visuals && sb.visuals.pacing === 'motion_video') ||
    shots.some(s => Boolean(s && s.motion_effect))
  );
  const isExplicitStaticCuts = (
    sb.pacing === 'static_cuts' ||
    sb.pacing === 'hard_cuts' ||
    Boolean(sb.visuals && (sb.visuals.pacing === 'static_cuts' || sb.visuals.pacing === 'hard_cuts')) ||
    sb.format === 'minimalist_explainer' ||
    sb.motion === 'none'
  );
  const isImageMode = (
    sb.render_mode === 'image' ||
    Boolean(sb.visuals && sb.visuals.engine === 'image_mode')
  );

  // 1. Static Cuts Demuxer mode (Minimalist Explainer / Static Hard Cuts / Image Mode)
  const isStaticCuts = isExplicitStaticCuts || (isImageMode && !isSilentCinema && !requestsMotion);
  if (isStaticCuts) {
    console.log(`\n=== CHẾ ĐỘ DỰNG TĨNH SIÊU TỐC (STATIC HARD CUTS / 1-PASS DEMUXER) ===`);
    const resolvedStaticEntries = [];
    const missingStaticShots = [];
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const shotId = resolveShotId(s, i);
      const foundImg = findStillImageForShot(s, shotId);
      if (!foundImg) {
        missingStaticShots.push(shotId);
        if (allowPartial) {
          console.warn(`    [!] --allow-partial: Bỏ qua ảnh tĩnh bị thiếu cho shot ${shotId} trong ${epRenderDir}`);
          continue;
        }
        continue;
      }
      resolvedStaticEntries.push({ shot: s, shotId, imagePath: foundImg });
    }

    if (missingStaticShots.length > 0 && !allowPartial) {
      throw new Error(
        `[!] Không tìm thấy ảnh cho ${missingStaticShots.length} shot bắt buộc (${missingStaticShots.join(', ')}) trong ${epRenderDir} (dùng --allow-partial để bỏ qua).`
      );
    }
    if (resolvedStaticEntries.length === 0) {
      throw new Error(`[!] Không tìm thấy ảnh tĩnh nào trong ${epRenderDir} để ghép nối!`);
    }

    const resolvedSbAudioMaster = sb.audio_master
      ? (path.isAbsolute(sb.audio_master) ? sb.audio_master : path.resolve(config.PROJECT_DIR, sb.audio_master))
      : null;
    let masterAudio = (resolvedSbAudioMaster && fs.existsSync(resolvedSbAudioMaster))
      ? resolvedSbAudioMaster
      : findAudioFile('master_voice_tight.wav');
    if (!fs.existsSync(masterAudio)) {
      masterAudio = findAudioFile('master_voice.wav');
    }
    if (!fs.existsSync(masterAudio)) {
      masterAudio = findAudioFile('master_voice_clauses.wav');
    }
    if (!fs.existsSync(masterAudio)) {
      try {
        const ttsModule = require('./tts');
        const primaryAudioDir = voiceDir || audioDir;
        const builtMaster = ttsModule.buildMasterClauseAudio(sb, primaryAudioDir, sbPath);
        if (builtMaster && fs.existsSync(builtMaster)) {
          masterAudio = builtMaster;
        }
      } catch {}
    }

    let sidecarTimings = null;
    try {
      const timingsFile = findAudioFile('clause_timings.json');
      if (timingsFile && fs.existsSync(timingsFile)) {
        sidecarTimings = JSON.parse(fs.readFileSync(timingsFile, 'utf8'));
      }
    } catch {}
    const sidecarDurations = (sidecarTimings && sidecarTimings.shot_durations && typeof sidecarTimings.shot_durations === 'object')
      ? sidecarTimings.shot_durations
      : {};
    const staticShots = resolvedStaticEntries.map(({ shot: s, shotId, imagePath }) => {
      const aFile = findAudioFile(`voice_${shotId}.mp3`);
      const audioDur = fs.existsSync(aFile) ? getDuration(aFile) : 0;
      const sidecarDur = Number(sidecarDurations[shotId] ?? sidecarDurations[s && s.id]);
      const shotDur = (Number.isFinite(sidecarDur) && sidecarDur > 0)
        ? sidecarDur
        : (Number(s.duration || s.duration_seconds || s.duration_sec) || (audioDur > 0 ? audioDur : 2.5));
      return { imagePath, duration: shotDur };
    });

    const rawStaticTitle = (sb.project && sb.project.id) ? sb.project.id : episodeName;
    const safeStaticTitle = config.sanitizeIdentifier(String(rawStaticTitle), episodeName);
    const masterOutPath = resolveMasterOutputPath(`${safeStaticTitle}_Master_${effectiveResolution}.mp4`);
    const assembledPath = assembleStaticCuts({
      shots: staticShots,
      audioMasterPath: masterAudio,
      outputPath: masterOutPath,
      aspectRatio: sb.aspect_ratio || (sb.geometry && sb.geometry.aspect_ratio) || (sb.project && sb.project.aspect_ratio) || '16:9'
    });
    if (loudnessCfg.enabled) {
      applyLoudnessNormalization(assembledPath, assembledPath, loudnessCfg);
    }
    return {
      outputVideoPath: assembledPath,
      duration: getDuration(assembledPath),
      mode: 'static_cuts'
    };
  }

  // 1b. Silent-Cinema / Music-Driven Assembly mode (mode === "cinema_silent" or tts === false)
  if (isSilentCinema) {
    const outputRes = sb.output_resolution || (sb.geometry && sb.geometry.output_resolution) || null;
    const isVert = isShorts || sb.ratio === '9:16';
    const targetW = (outputRes && Number(outputRes.width)) || (isVert ? 1080 : 1920);
    const targetH = (outputRes && Number(outputRes.height)) || (isVert ? 1920 : 1080);
    const targetFps = Number(sb.fps || (sb.geometry && sb.geometry.fps)) || 30;
    const xfadeDuration = typeof sb.xfade_duration === 'number' ? sb.xfade_duration : 0.35;

    const cinemaVideoFiles = [];
    const missingCinemaShots = [];
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const shotId = resolveShotId(s, i);
      let vFile = path.resolve(epRenderDir, `${shotId}.mp4`);
      if (!config.isPathContained(epRenderDir, vFile)) {
        throw new Error(`Đường dẫn clip render không an toàn: ${vFile}`);
      }
      if (!fs.existsSync(vFile)) {
        const fallbackVFile = path.resolve(config.RENDERS_DIR, `${shotId}.mp4`);
        if (config.isPathContained(config.RENDERS_DIR, fallbackVFile) && fs.existsSync(fallbackVFile)) {
          vFile = fallbackVFile;
        }
      }
      if (!fs.existsSync(vFile)) {
        const foundImg = findStillImageForShot(s, shotId);
        if (foundImg) {
          const shotDur = Number(s.duration || s.duration_seconds || s.duration_sec) || 2.5;
          const motionEffects = ['zoom_in', 'pan_left', 'zoom_out', 'pan_right'];
          const effect = s.motion_effect || motionEffects[i % motionEffects.length];
          console.log(`    [-] [Silent-Cinema Motion Stills] Chuyển đổi ảnh tĩnh ${path.basename(foundImg)} sang clip Ken Burns ${shotDur.toFixed(2)}s (${effect})...`);
          renderMotionStill({
            imagePath: foundImg,
            duration: shotDur,
            outputPath: vFile,
            effect,
            fps: targetFps,
            width: targetW,
            height: targetH
          });
        }
      }
      if (!fs.existsSync(vFile)) {
        missingCinemaShots.push(shotId);
        if (allowPartial) {
          console.warn(`    [!] --allow-partial: Bỏ qua video clip bị thiếu cho ${shotId} tại ${epRenderDir}`);
          continue;
        }
        continue;
      }
      cinemaVideoFiles.push(vFile);
    }

    if (missingCinemaShots.length > 0 && !allowPartial) {
      throw new Error(
        `Thiếu video clip cho ${missingCinemaShots.length} shot bắt buộc (${missingCinemaShots.join(', ')}) tại ${epRenderDir}. Vui lòng chạy ./videogen render trước (hoặc dùng --allow-partial).`
      );
    }
    if (cinemaVideoFiles.length === 0) {
      throw new Error(`Không tìm thấy video clip nào tại ${epRenderDir}. Vui lòng chạy ./videogen render trước.`);
    }

    const sfxVol = typeof effectiveAudioMix.sfx_volume === 'number'
      ? effectiveAudioMix.sfx_volume
      : (typeof sb.sfx_volume === 'number' ? sb.sfx_volume : 0.35);
    const bgmVol = typeof effectiveAudioMix.bgm_volume === 'number'
      ? effectiveAudioMix.bgm_volume
      : (typeof sb.bgm_volume === 'number' ? sb.bgm_volume : 0.85);
    const rawBgmPath = effectiveAudioMix.bgm_path || sb.bgm_path || sb.bgm || null;
    const resolvedBgmPath = rawBgmPath && rawBgmPath !== 'none'
      ? (path.isAbsolute(rawBgmPath) ? rawBgmPath : path.resolve(config.PROJECT_DIR, rawBgmPath))
      : null;

    const rawTitle = (sb.project && sb.project.id) || sb.project_name || sb.series_id || episodeName || 'master';
    const safeTitle = config.sanitizeIdentifier(String(rawTitle), 'master');
    const masterOutput = resolveMasterOutputPath(`${safeTitle}_Master.mp4`);
    if (!fs.existsSync(config.OUTPUT_DIR)) fs.mkdirSync(config.OUTPUT_DIR, { recursive: true });

    const res = await module.exports.compositeSilentCinema({
      videoFiles: cinemaVideoFiles,
      outputVideoPath: masterOutput,
      width: targetW,
      height: targetH,
      fps: targetFps,
      xfadeDuration,
      sfxVolume: sfxVol,
      bgmPath: resolvedBgmPath,
      bgmVolume: bgmVol,
      bgmStartSec: typeof effectiveAudioMix.bgm_start_sec === 'number' ? effectiveAudioMix.bgm_start_sec : (typeof sb.bgm_start_sec === 'number' ? sb.bgm_start_sec : 0),
      bgmFadeIn: typeof effectiveAudioMix.bgm_fade_in === 'number' ? effectiveAudioMix.bgm_fade_in : 1.5,
      bgmFadeOut: typeof effectiveAudioMix.bgm_fade_out === 'number' ? effectiveAudioMix.bgm_fade_out : 3.0,
      titleCard: sb.title_card || null,
      closingCard: sb.closing_card || null,
      loudness: loudnessCfg
    });

    const lowercaseAlias = resolveMasterOutputPath(`${safeTitle}_master.mp4`);
    try {
      safeCopyAlias(masterOutput, lowercaseAlias);
    } catch {}
    return {
      outputVideoPath: masterOutput,
      duration: (res && typeof res.duration === 'number') ? res.duration : getDuration(masterOutput),
      ...(res && typeof res === 'object' ? res : {})
    };
  }

  // 2. Video Clips Concat mode
  const videoFiles = [];
  const audioFiles = [];
  const timelines = [];
  const delays = [];
  const missingVideoShots = [];
  let count11LabsVoice = 0;
  let countMissingVoice = 0;

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const shotId = resolveShotId(s, i);
    let vFile = path.resolve(epRenderDir, `${shotId}.mp4`);
    if (!config.isPathContained(epRenderDir, vFile)) {
      throw new Error(`Đường dẫn clip render không an toàn: ${vFile}`);
    }
    if (!fs.existsSync(vFile)) {
      const fallbackVFile = path.resolve(config.RENDERS_DIR, `${shotId}.mp4`);
      if (config.isPathContained(config.RENDERS_DIR, fallbackVFile) && fs.existsSync(fallbackVFile)) {
        vFile = fallbackVFile;
      }
    }
    const aFile = findAudioFile(`voice_${shotId}.mp3`);

    if (!fs.existsSync(vFile)) {
      const foundImg = findStillImageForShot(s, shotId);
      if (foundImg) {
        const audioDur = fs.existsSync(aFile) ? getDuration(aFile) : 0;
        const shotDur = audioDur > 0 ? (audioDur + 0.3) : (Number(s.duration || s.duration_seconds || s.duration_sec) || 2.5);
        const motionEffects = ['zoom_in', 'pan_left', 'zoom_out', 'pan_right'];
        const effect = s.motion_effect || motionEffects[i % motionEffects.length];
        console.log(`    [-] [Motion Stills] Chuyển đổi ảnh tĩnh ${path.basename(foundImg)} sang clip Ken Burns ${shotDur.toFixed(2)}s (${effect})...`);
        renderMotionStill({
          imagePath: foundImg,
          duration: shotDur,
          outputPath: vFile,
          effect,
          width: isShorts ? 1080 : 1920,
          height: isShorts ? 1920 : 1080
        });
      }
    }

    if (fs.existsSync(vFile)) {
      videoFiles.push(vFile);

      const hasSubOrVo = !!(s.dialogue || s.vietnamese_subtitles || s.japanese_voiceover || s.voice || s.text || (s.audio && (s.audio.voiceover || s.audio.japanese_voiceover)));
      const hasAudioFile = hasSubOrVo && fs.existsSync(aFile);

      if (hasAudioFile) {
        count11LabsVoice++;
        audioFiles.push(aFile);
      } else {
        if (hasSubOrVo) {
          countMissingVoice++;
          console.warn(`    [!] CẢNH BÁO: ${shotId} có phụ đề/lời thoại nhưng chưa có file voice tại ${aFile}!`);
        }
        audioFiles.push(null);
      }

      const delaySec = (s.voice && typeof s.voice.voice_delay_sec === 'number')
        ? s.voice.voice_delay_sec
        : ((s.audio && typeof s.audio.voice_delay_sec === 'number') ? s.audio.voice_delay_sec : 0.0);
      delays.push(delaySec);

      timelines.push({
        shotId: (s && s.id) || shotId,
        duration: getDuration(vFile),
        audioDuration: hasAudioFile ? getDuration(aFile) : 0,
        voiceDelaySec: delaySec
      });
    } else {
      missingVideoShots.push(shotId);
      if (allowPartial) {
        console.warn(`    [!] --allow-partial: Bỏ qua video clip bị thiếu cho shot ${shotId}.`);
      }
    }
  }

  if (missingVideoShots.length > 0 && !allowPartial) {
    throw new Error(
      `Thiếu video clips cho ${missingVideoShots.length} shot bắt buộc (${missingVideoShots.join(', ')}) trong ${epRenderDir}! ` +
      `Vui lòng chạy ./videogen render trước hoặc dùng --allow-partial.`
    );
  }

  if (videoFiles.length === 0) {
    throw new Error(`Không tìm thấy file video/clip nào trong ${epRenderDir} hoặc renders/! Vui lòng chạy ./videogen render trước.`);
  }

  console.log(`[-] Tìm thấy ${videoFiles.length} video clips (${count11LabsVoice} shots có file voiceover).`);
  const assTargetDir = fs.existsSync(epRenderDir) ? epRenderDir : config.RENDERS_DIR;
  const assPath = path.resolve(assTargetDir, 'subtitles.ass');
  if (!config.isPathContained(config.RENDERS_DIR, assPath)) {
    throw new Error(`Unsafe subtitle output path outside RENDERS_DIR: ${assPath}`);
  }

  const subtitlesModule = require('./subtitles');
  const vttPath = path.join(epRenderDir, 'subtitles.vtt');
  if (!noHardsub) {
    subtitlesModule.generateSubtitles(sb, timelines, assPath, { vttPath, vttBaseDir: config.RENDERS_DIR });
  } else if (subtitlesModule.isWebVttEnabled(sb)) {
    subtitlesModule.generateWebVtt(sb, timelines, vttPath, { baseDir: config.RENDERS_DIR });
  }

  const rawTitle = (sb.project && sb.project.id) || sb.project_name || sb.series_id || episodeName || ((sb.project && sb.project.title) || sb.title || 'master');
  const safeTitle = config.sanitizeIdentifier(String(rawTitle), 'master');
  const masterOutput = resolveMasterOutputPath(`${safeTitle}_master_${effectiveResolution}.mp4`);
  if (!fs.existsSync(config.OUTPUT_DIR)) fs.mkdirSync(config.OUTPUT_DIR, { recursive: true });

  const ambientVol = typeof effectiveAudioMix.sfx_volume === 'number'
    ? effectiveAudioMix.sfx_volume
    : (typeof effectiveAudioMix.ambient_volume === 'number' ? effectiveAudioMix.ambient_volume : 0.15);
  const sfxLowpassHz = typeof effectiveAudioMix.sfx_lowpass_hz === 'number' ? effectiveAudioMix.sfx_lowpass_hz : 300;
  const voiceVol = typeof effectiveAudioMix.voice_volume === 'number' ? effectiveAudioMix.voice_volume : 1.0;
  const bgmVol = typeof effectiveAudioMix.bgm_volume === 'number' ? effectiveAudioMix.bgm_volume : (typeof sb.bgm_volume === 'number' ? sb.bgm_volume : 0.15);
  const bgmStartSec = typeof effectiveAudioMix.bgm_start_sec === 'number'
    ? effectiveAudioMix.bgm_start_sec
    : (typeof sb.bgm_start_sec === 'number' ? sb.bgm_start_sec : 0);
  const bgmPath = effectiveAudioMix.bgm_path || sb.bgm || null;

  const res = await module.exports.compositeVideo({
    videoFiles,
    audioFiles,
    assSubtitlePath: noHardsub ? null : assPath,
    subtitles_path: noHardsub ? null : assPath,
    outputVideoPath: masterOutput,
    ambientVolume: ambientVol,
    sfxLowpassHz,
    voiceVolume: voiceVol,
    bgmVolume: bgmVol,
    bgmStartSec,
    bgmPath: bgmPath,
    delays,
    aspectRatio: isShorts ? '9:16' : '16:9',
    burnSubtitles: !noHardsub,
    loudness: loudnessCfg
  });

  // Also keep a canonical alias ${safeTitle}_master.mp4 for backward compatibility
  const legacyAlias = resolveMasterOutputPath(`${safeTitle}_master.mp4`);
  try {
    safeCopyAlias(masterOutput, legacyAlias);
  } catch {}
  return {
    outputVideoPath: masterOutput,
    duration: (res && typeof res.duration === 'number') ? res.duration : getDuration(masterOutput),
    ...(res && typeof res === 'object' ? res : {})
  };
}

module.exports = {
  escapeFfmpegSubtitlePath,
  getDuration,
  hasAudioStream,
  probeVideoStream,
  probeImageStream,
  safeCopyAlias,
  resolveLoudnessConfig,
  parseLoudnormJson,
  buildLoudnormPass1Args,
  buildLoudnormPass2Args,
  measureAudioLoudness,
  applyLoudnessNormalization,
  isSilentCinemaStoryboard,
  resolveUnicodeFont,
  wrapCardText,
  buildSilentCinemaFilterGraph,
  compositeSilentCinema,
  compositeVideo,
  assembleStaticCuts,
  assembleStoryboard,
  renderMotionStill,
  extractVerificationFrames,
  verifyRenderedShots
};

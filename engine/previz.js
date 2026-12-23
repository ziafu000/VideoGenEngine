const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const config = require('./config');
const lifecycle = require('./lifecycle');
const forma = require('./forma');
const providerHelpers = require('./providers/helpers');

const TEMPLATE_SCRIPT = path.join(__dirname, 'blender_templates', 'universal_previz.py');

const VALID_STYLES = ['clay', 'lit', 'wireframe', 'lookdev'];
const VALID_DEVICES = ['auto', 'cuda', 'optix', 'cpu'];
const VALID_ENVIRONMENTS = ['default', 'studio_light', 'dark_lookdev', 'grid'];
const VALID_MATERIAL_PRESETS = ['glass', 'brushed_metal', 'polished_chrome', 'anodized', 'coated_lens', 'matte'];

const GRADE_PRESETS = Object.freeze({
  neutral_ink: Object.freeze({
    rs: 0,
    gs: 0,
    bs: 0.02,
    rm: 0,
    bm: 0.015,
    saturation: 0.96,
    black_lift: 0.015
  }),
  warm_studio: Object.freeze({
    rs: 0.02,
    gs: 0.005,
    bs: -0.02,
    rm: 0.025,
    bm: -0.02,
    saturation: 1.04,
    black_lift: 0.01
  })
});

const GRADE_NUMERIC_BOUNDS = Object.freeze({
  rs: [-1, 1],
  gs: [-1, 1],
  bs: [-1, 1],
  rm: [-1, 1],
  bm: [-1, 1],
  saturation: [0, 3],
  black_lift: [0, 0.5]
});

function parseVersionTuple(str) {
  const m = String(str || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return [0, 0, 0];
  return [parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0, parseInt(m[3], 10) || 0];
}

function compareVersionDesc(a, b) {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  for (let i = 0; i < 3; i++) {
    if (vb[i] !== va[i]) return vb[i] - va[i];
  }
  return 0;
}

function probeBlenderCandidate(binPath) {
  if (!binPath) return null;
  try {
    const res = spawnSync(binPath, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000
    });
    if (!res.error && res.status === 0) {
      const firstLine = String(res.stdout || '').trim().split(/\r?\n/)[0] || 'Blender';
      return {
        bin: binPath,
        version: firstLine,
        isWinExe: /\.exe$/i.test(binPath)
      };
    }
  } catch {}
  return null;
}

/**
 * Discover installed Blender binary across Linux/macOS/Windows/WSL.
 * Order: BLENDER_BIN -> `blender` on PATH -> macOS app bundle / Windows & WSL Program Files (highest version first).
 */
function findBlenderBinary(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const probeFn = typeof options.probeFn === 'function' ? options.probeFn : probeBlenderCandidate;
  const candidates = [];

  if (env.BLENDER_BIN && String(env.BLENDER_BIN).trim()) {
    candidates.push(String(env.BLENDER_BIN).trim());
  }

  candidates.push('blender');

  // Native macOS app bundle fallback
  if (platform === 'darwin') {
    candidates.push('/Applications/Blender.app/Contents/MacOS/Blender');
  }

  // WSL / Windows Program Files fallback (highest version first)
  const blenderRoots = platform === 'win32'
    ? ['C:\\Program Files\\Blender Foundation']
    : ['/mnt/c/Program Files/Blender Foundation'];

  for (const rootDir of blenderRoots) {
    try {
      if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory()) {
        const subdirs = fs.readdirSync(rootDir)
          .filter(d => /^Blender\b/i.test(d))
          .sort(compareVersionDesc);
        for (const sub of subdirs) {
          const exe = path.join(rootDir, sub, 'blender.exe');
          if (fs.existsSync(exe)) candidates.push(exe);
        }
      }
    } catch {}
  }

  const seen = new Set();
  for (const c of candidates) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    const info = probeFn(c);
    if (info) return info;
  }

  return null;
}

function makeEven(n, fallback) {
  const v = Math.max(64, Math.round(Number(n) || fallback));
  return v % 2 === 0 ? v : v + 1;
}

function resolveDimensionsFromRatio(ratio) {
  const r = String(ratio || '16:9').trim();
  if (r === '9:16') return { width: 720, height: 1280 };
  if (r === '1:1') return { width: 720, height: 720 };
  if (r === '4:5') return { width: 720, height: 900 };
  return { width: 1280, height: 720 };
}

const PREVIZ_MIN_MP4_BYTES = 512;

function clampNumber(val, min, max, fallback) {
  if (val === null || val === undefined || typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * Strictly validate an optional #RRGGBB hex backdrop color to prevent FFmpeg filter injection.
 */
function validateBackdropColor(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new Error(`Invalid previz backdrop_color: expected #RRGGBB hex string, got ${typeof raw}`);
  }
  const trimmed = raw.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    throw new Error(`Invalid previz backdrop_color "${raw}": must match strict #RRGGBB hex format`);
  }
  return trimmed.toUpperCase();
}

/**
 * Strictly validate structured color-grade config (preset name or bounded numeric object).
 * Rejects raw FFmpeg filter strings and unknown fields.
 */
function normalizeGradeConfig(raw) {
  if (raw === null || raw === undefined || raw === '') return null;

  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (key === 'none' || key === '') return null;
    if (!Object.prototype.hasOwnProperty.call(GRADE_PRESETS, key)) {
      throw new Error(
        `Invalid previz grade preset "${raw}": allowed presets are neutral_ink, warm_studio, none (or a bounded numeric object)`
      );
    }
    return { preset: key, ...GRADE_PRESETS[key] };
  }

  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const allowedKeys = Object.keys(GRADE_NUMERIC_BOUNDS);
    const inputKeys = Object.keys(raw);

    let presetKey = 'custom';
    let base = {
      rs: 0,
      gs: 0,
      bs: 0,
      rm: 0,
      bm: 0,
      saturation: 1,
      black_lift: 0
    };

    if (Object.prototype.hasOwnProperty.call(raw, 'preset') && raw.preset !== undefined && raw.preset !== null) {
      if (typeof raw.preset !== 'string') {
        throw new Error(`Invalid previz grade preset: expected string, got ${typeof raw.preset}`);
      }
      const key = raw.preset.trim().toLowerCase();
      if (key === 'none' || key === '') {
        const extraKeys = inputKeys.filter(k => k !== 'preset');
        if (extraKeys.length > 0) {
          throw new Error(`Invalid previz grade property "${extraKeys[0]}": cannot combine preset "none" with numeric fields`);
        }
        return null;
      }
      if (key === 'custom') {
        presetKey = 'custom';
      } else if (Object.prototype.hasOwnProperty.call(GRADE_PRESETS, key)) {
        presetKey = key;
        base = { ...GRADE_PRESETS[key] };
      } else {
        throw new Error(
          `Invalid previz grade preset "${raw.preset}": allowed presets are neutral_ink, warm_studio, custom, none`
        );
      }
    }

    const resolved = { preset: presetKey, ...base };
    for (const k of inputKeys) {
      if (k === 'preset') continue;
      if (!allowedKeys.includes(k)) {
        throw new Error(`Invalid previz grade property "${k}": allowed fields are ${allowedKeys.join(', ')}`);
      }
      const val = raw[k];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`Invalid previz grade.${k}: must be a finite number`);
      }
      const [lo, hi] = GRADE_NUMERIC_BOUNDS[k];
      if (val < lo || val > hi) {
        throw new Error(`Invalid previz grade.${k}=${val}: must be within [${lo}, ${hi}]`);
      }
      resolved[k] = val;
    }
    return resolved;
  }

  throw new Error(`Invalid previz grade: expected preset string or numeric object, got ${typeof raw}`);
}

/**
 * Pure helper: compile validated grade config into safe FFmpeg video filter expressions.
 */
function buildGradeFilterChain(grade) {
  if (!grade) return [];
  const norm = normalizeGradeConfig(grade);
  if (!norm) return [];

  const filters = [];
  const hasBalance =
    norm.rs !== 0 || norm.gs !== 0 || norm.bs !== 0 || norm.rm !== 0 || norm.bm !== 0;
  if (hasBalance) {
    filters.push(
      `colorbalance=rs=${Number(norm.rs).toFixed(4)}:gs=${Number(norm.gs).toFixed(4)}:` +
      `bs=${Number(norm.bs).toFixed(4)}:rm=${Number(norm.rm).toFixed(4)}:bm=${Number(norm.bm).toFixed(4)}`
    );
  }
  if (norm.saturation !== 1) {
    filters.push(`eq=saturation=${Number(norm.saturation).toFixed(4)}`);
  }
  if (norm.black_lift > 0) {
    filters.push(`curves=all='0/${Number(norm.black_lift).toFixed(4)} 1/1'`);
  }
  return filters;
}

/**
 * Validate and clamp a declarative PBR material preset or structured object.
 */
function normalizeMaterialSpec(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (!VALID_MATERIAL_PRESETS.includes(key)) {
      throw new Error(
        `Invalid previz material preset "${raw}": allowed presets are ${VALID_MATERIAL_PRESETS.join(', ')}`
      );
    }
    return key;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {};
    if (raw.base_color !== undefined) {
      if (typeof raw.base_color === 'string') {
        out.base_color = validateBackdropColor(raw.base_color);
      } else if (Array.isArray(raw.base_color) && raw.base_color.length >= 3) {
        out.base_color = [
          clampNumber(raw.base_color[0], 0, 1, 0.7),
          clampNumber(raw.base_color[1], 0, 1, 0.7),
          clampNumber(raw.base_color[2], 0, 1, 0.7),
          clampNumber(raw.base_color[3] !== undefined ? raw.base_color[3] : 1, 0, 1, 1)
        ];
      }
    }
    if (raw.metallic !== undefined) out.metallic = clampNumber(raw.metallic, 0, 1, 0);
    if (raw.roughness !== undefined) out.roughness = clampNumber(raw.roughness, 0, 1, 0.5);
    if (raw.transmission !== undefined) out.transmission = clampNumber(raw.transmission, 0, 1, 0);
    if (raw.ior !== undefined) out.ior = clampNumber(raw.ior, 1.0, 2.5, 1.45);
    if (raw.coat !== undefined) out.coat = clampNumber(raw.coat, 0, 1, 0);
    if (raw.specular !== undefined) out.specular = clampNumber(raw.specular, 0, 1, 0.5);
    return out;
  }
  throw new Error(`Invalid previz material spec: expected preset string or object`);
}

function normalizeAssetSpec(asset) {
  if (!asset || typeof asset !== 'object') return asset;
  const copy = { ...asset };
  if (copy.material !== undefined) {
    copy.material = normalizeMaterialSpec(copy.material);
  }
  if (copy.part_materials && typeof copy.part_materials === 'object' && !Array.isArray(copy.part_materials)) {
    const normMap = {};
    for (const [k, v] of Object.entries(copy.part_materials)) {
      if (v !== undefined && v !== null) {
        normMap[String(k)] = normalizeMaterialSpec(v);
      }
    }
    copy.part_materials = normMap;
  }
  return copy;
}

/**
 * Validate optional single-still frame index (>= 0 integer, clamped to totalFrames - 1).
 */
function parseStillFrame(raw, totalFrames) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'boolean') {
    throw new Error('Invalid --still frame: must be a non-negative integer');
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid --still frame "${raw}": must be a non-negative integer`);
  }
  const idx = parseInt(str, 10);
  if (!Number.isInteger(idx) || idx < 0) {
    throw new Error(`Invalid --still frame "${raw}": must be >= 0`);
  }
  const maxIdx = Math.max(0, totalFrames - 1);
  return Math.min(idx, maxIdx);
}

/**
 * Validate optional frame slice [start, end) with strict 0 <= start < end <= totalFrames.
 */
function parseFramesSlice(raw, totalFrames) {
  if (raw === null || raw === undefined || raw === '') return null;
  let start;
  let end;
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d+):(\d+)$/);
    if (!m) {
      throw new Error(`Invalid --frames slice "${raw}": expected "<start>:<end>" with non-negative integers`);
    }
    start = parseInt(m[1], 10);
    end = parseInt(m[2], 10);
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    start = Number(raw.start);
    end = Number(raw.end);
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new Error('Invalid frames slice object: start and end must be integers');
    }
  } else {
    throw new Error(`Invalid --frames slice: expected "start:end" string or { start, end }`);
  }

  if (start < 0 || start >= end || end > totalFrames) {
    throw new Error(
      `Invalid --frames slice ${start}:${end}: must satisfy 0 <= start < end <= ${totalFrames}`
    );
  }
  return { start, end };
}

/**
 * Pure helper: resolve normalized 3D previz configuration for a shot.
 */
function resolvePrevizConfig(shot = {}, sb = {}, options = {}) {
  const sbPreviz = (sb && typeof sb.previz === 'object' && sb.previz) ? sb.previz : {};
  const shotPreviz = (shot && typeof shot.previz === 'object' && shot.previz) ? shot.previz : {};

  const rawStyle = options.style || shotPreviz.style || sbPreviz.style || 'clay';
  const normStyle = String(rawStyle).trim().toLowerCase();
  const style = VALID_STYLES.includes(normStyle) ? normStyle : 'clay';

  const rawFps = options.fps ?? shotPreviz.fps ?? sbPreviz.fps ?? 24;
  const fps = Math.max(1, Math.min(60, parseInt(rawFps, 10) || 24));

  const rawDur = shotPreviz.duration_seconds
    ?? shotPreviz.duration
    ?? shot.duration_seconds
    ?? shot.duration_sec
    ?? shot.duration
    ?? sb.clip_duration
    ?? (sb.project && sb.project.duration_per_clip)
    ?? (sb.timeline && sb.timeline.duration_per_shot_sec)
    ?? 5;
  const parsedDur = parseFloat(rawDur);
  const duration_seconds = (!isNaN(parsedDur) && parsedDur > 0) ? parsedDur : 5;
  const total_frames = Math.max(2, Math.round(duration_seconds * fps));

  const ratio = shotPreviz.ratio
    || shotPreviz.aspect_ratio
    || (sb.geometry && sb.geometry.aspect_ratio)
    || sb.aspect_ratio
    || sb.ratio
    || (sb.project && sb.project.aspect_ratio)
    || '16:9';

  const baseDim = resolveDimensionsFromRatio(ratio);
  const width = makeEven(shotPreviz.width ?? sbPreviz.width ?? baseDim.width, baseDim.width);
  const height = makeEven(shotPreviz.height ?? sbPreviz.height ?? baseDim.height, baseDim.height);

  const camera = (shotPreviz.camera && typeof shotPreviz.camera === 'object')
    ? { ...shotPreviz.camera }
    : ((sbPreviz.camera && typeof sbPreviz.camera === 'object') ? { ...sbPreviz.camera } : { preset: 'orbit' });

  const assets = Array.isArray(shotPreviz.assets)
    ? shotPreviz.assets.map(a => normalizeAssetSpec(a))
    : [];

  const defaultDevice = style === 'lookdev' ? 'auto' : 'cpu';
  const rawDevice = options.device
    ?? (options.gpu ? 'cuda' : undefined)
    ?? shotPreviz.device
    ?? sbPreviz.device
    ?? defaultDevice;
  const normDevice = String(rawDevice).trim().toLowerCase();
  const device = VALID_DEVICES.includes(normDevice) ? normDevice : defaultDevice;

  const defaultDenoise = style === 'lookdev';
  const denoise = options.denoise !== undefined
    ? Boolean(options.denoise)
    : (shotPreviz.denoise !== undefined
      ? Boolean(shotPreviz.denoise)
      : (sbPreviz.denoise !== undefined ? Boolean(sbPreviz.denoise) : defaultDenoise));

  const defaultSamples = style === 'lookdev' ? 48 : 12;
  const rawSamples = options.samples ?? shotPreviz.samples ?? sbPreviz.samples ?? defaultSamples;
  const parsedSamples = parseInt(rawSamples, 10);
  const samples = Math.max(4, Math.min(256, Number.isFinite(parsedSamples) ? parsedSamples : defaultSamples));

  const rawTimeout = options.timeoutMs ?? options.timeout_ms ?? shotPreviz.timeout_ms ?? sbPreviz.timeout_ms ?? 600000;
  const parsedTimeout = parseInt(rawTimeout, 10);
  const timeout_ms = Math.max(30000, Math.min(3600000, Number.isFinite(parsedTimeout) ? parsedTimeout : 600000));

  const rawSeed = options.seed ?? shotPreviz.seed ?? sbPreviz.seed ?? 7;
  const parsedSeed = parseInt(rawSeed, 10);
  const seed = Number.isFinite(parsedSeed) ? parsedSeed : 7;

  const defaultEnvironment = style === 'lookdev' ? 'dark_lookdev' : 'default';
  const rawEnvironment = options.environment ?? shotPreviz.environment ?? sbPreviz.environment ?? defaultEnvironment;
  const normEnv = String(rawEnvironment).trim().toLowerCase();
  const environment = VALID_ENVIRONMENTS.includes(normEnv) ? normEnv : defaultEnvironment;

  const rawBackdrop = options.backdropColor ?? options.backdrop_color ?? shotPreviz.backdrop_color ?? sbPreviz.backdrop_color ?? null;
  const backdrop_color = validateBackdropColor(rawBackdrop);

  const rawGrade = options.grade !== undefined
    ? options.grade
    : (shotPreviz.grade !== undefined ? shotPreviz.grade : sbPreviz.grade);
  const grade = normalizeGradeConfig(rawGrade);

  const rawStill = options.still !== undefined ? options.still : null;
  const rawFrames = options.frames !== undefined ? options.frames : null;
  const still = parseStillFrame(rawStill, total_frames);
  const frames = parseFramesSlice(rawFrames, total_frames);
  if (still !== null && frames !== null) {
    throw new Error('Cannot combine --still and --frames in the same previz invocation');
  }

  const resume = Boolean(
    options.resume !== undefined
      ? options.resume
      : (shotPreviz.resume ?? sbPreviz.resume ?? false)
  );

  return {
    style,
    fps,
    duration_seconds,
    total_frames,
    ratio,
    width,
    height,
    camera,
    assets,
    ground: shotPreviz.ground !== undefined ? Boolean(shotPreviz.ground) : (sbPreviz.ground !== false),
    ground_size: Number(shotPreviz.ground_size || sbPreviz.ground_size || 40),
    samples,
    device,
    denoise,
    seed,
    environment,
    backdrop_color,
    grade,
    timeout_ms,
    still,
    frames,
    resume,
    export_keyframes: Boolean(
      options.exportKeyframes !== undefined
        ? options.exportKeyframes
        : (shotPreviz.export_keyframes ?? sbPreviz.export_keyframes ?? false)
    ),
    export_depth: Boolean(
      options.exportDepth !== undefined
        ? options.exportDepth
        : (shotPreviz.export_depth ?? sbPreviz.export_depth ?? false)
    )
  };
}

/**
 * Pure helper: compute deterministic MD5 cache key (v2) for a shot's 3D previz render.
 * Includes all visual-affecting fields and excludes execution-only/volatile flags (device, resume, force, still, frames, timeout_ms).
 */
function computePrevizHash(shot = {}, sb = {}, resolvedAssets = [], options = {}) {
  const cfg = options.resolvedConfig || resolvePrevizConfig(shot, sb, options);
  const assetDescriptors = (Array.isArray(resolvedAssets) ? resolvedAssets : cfg.assets || []).map(asset => {
    if (!asset || typeof asset !== 'object') return asset;
    const copy = normalizeAssetSpec(asset);
    delete copy.forma_cached;
    delete copy.forma_stats;
    delete copy.forma_preview;
    delete copy.force;
    if (copy.path && fs.existsSync(copy.path)) {
      try {
        const stat = fs.statSync(copy.path);
        const fileHash = crypto.createHash('md5').update(fs.readFileSync(copy.path)).digest('hex').slice(0, 12);
        copy._fileSig = `${stat.size}:${Math.trunc(stat.mtimeMs)}:${fileHash}`;
      } catch {}
    }
    return copy;
  });

  const payload = JSON.stringify({
    v: 2,
    style: cfg.style,
    fps: cfg.fps,
    duration_seconds: cfg.duration_seconds,
    width: cfg.width,
    height: cfg.height,
    camera: cfg.camera,
    ground: cfg.ground,
    ground_size: cfg.ground_size,
    samples: cfg.samples,
    denoise: cfg.denoise,
    seed: cfg.seed,
    environment: cfg.environment,
    backdrop_color: cfg.backdrop_color,
    grade: cfg.grade,
    export_keyframes: cfg.export_keyframes,
    export_depth: cfg.export_depth,
    assets: assetDescriptors
  });

  return crypto.createHash('md5').update(payload).digest('hex');
}

function resolveEpisodeAndShot(shot, sb, options = {}) {
  const sbPath = options.sbPath || '';
  const baseName = sbPath ? path.basename(sbPath, '.json') : 'storyboard';
  const rawEpisode = options.episodeName
    || (sb && sb.series_id)
    || (sb && sb.project && sb.project.id)
    || (sb && sb.project_name)
    || baseName;
  const episodeName = config.sanitizeIdentifier(rawEpisode, 'storyboard');
  const rawShotId = options.shotId || (shot && shot.id) || 'shot_01';
  const shotId = config.sanitizeIdentifier(rawShotId, 'shot_01');
  return { episodeName, shotId };
}

function resolveMeshPath(rawPath, sbDir) {
  if (!rawPath) return null;
  if (path.isAbsolute(rawPath)) return path.resolve(rawPath);
  const fromSb = sbDir ? path.resolve(sbDir, rawPath) : null;
  const fromProject = path.resolve(config.PROJECT_DIR, rawPath);
  if (fromSb && fs.existsSync(fromSb)) return fromSb;
  return fromProject;
}

/**
 * Pure builder for FFmpeg MP4 encoding arguments with optional RGBA backdrop compositing and structured color grading.
 */
function buildPrevizEncodeArgs({
  framesPattern,
  outputMp4,
  fps,
  width = 1280,
  height = 720,
  startNumber = 1,
  backdropColor = null,
  grade = null
}) {
  const validatedBackdrop = validateBackdropColor(backdropColor);
  const gradeFilters = buildGradeFilterChain(grade);
  const startArgs = startNumber > 1 ? ['-start_number', String(startNumber)] : [];

  if (validatedBackdrop) {
    const hexColor = `0x${validatedBackdrop.slice(1)}`;
    const postChain = gradeFilters.length > 0 ? `,${gradeFilters.join(',')}` : '';
    const filterComplex = `[0:v]format=rgb24[bg];[bg][1:v]overlay=shortest=1:format=rgb${postChain},format=yuv420p[vout]`;
    return [
      '-nostdin', '-y',
      '-f', 'lavfi', '-i', `color=c=${hexColor}:s=${width}x${height}:r=${fps},format=rgb24`,
      '-framerate', String(fps),
      ...startArgs,
      '-i', config.toWinPath(framesPattern),
      '-filter_complex', filterComplex,
      '-map', '[vout]',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-r', String(fps),
      config.toWinPath(outputMp4)
    ];
  }

  const args = [
    '-nostdin', '-y',
    '-framerate', String(fps),
    ...startArgs,
    '-i', config.toWinPath(framesPattern)
  ];
  if (gradeFilters.length > 0) {
    args.push('-vf', `${gradeFilters.join(',')},format=yuv420p`);
  }
  args.push(
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-r', String(fps),
    config.toWinPath(outputMp4)
  );
  return args;
}

/**
 * Pure builder for FFmpeg single-still PNG post-processing (backdrop compositing and/or structured color grade).
 */
function buildStillPostProcessArgs({
  inputPng,
  outputPng,
  width = 1280,
  height = 720,
  backdropColor = null,
  grade = null
}) {
  const validatedBackdrop = validateBackdropColor(backdropColor);
  const gradeFilters = buildGradeFilterChain(grade);

  if (validatedBackdrop) {
    const hexColor = `0x${validatedBackdrop.slice(1)}`;
    const postChain = gradeFilters.length > 0 ? `,${gradeFilters.join(',')}` : '';
    const filterComplex = `[0:v]format=rgb24[bg];[bg][1:v]overlay=shortest=1:format=rgb${postChain}[vout]`;
    return [
      '-nostdin', '-y',
      '-f', 'lavfi', '-i', `color=c=${hexColor}:s=${width}x${height}:d=1,format=rgb24`,
      '-i', config.toWinPath(inputPng),
      '-filter_complex', filterComplex,
      '-map', '[vout]',
      '-frames:v', '1',
      '-update', '1',
      config.toWinPath(outputPng)
    ];
  }

  if (gradeFilters.length > 0) {
    return [
      '-nostdin', '-y',
      '-i', config.toWinPath(inputPng),
      '-vf', gradeFilters.join(','),
      '-frames:v', '1',
      '-update', '1',
      config.toWinPath(outputPng)
    ];
  }

  return null;
}

function encodeFrameSequenceToMp4(framesPattern, outputMp4, fps, extraOpts = {}) {
  const args = buildPrevizEncodeArgs({
    framesPattern,
    outputMp4,
    fps,
    width: extraOpts.width,
    height: extraOpts.height,
    startNumber: extraOpts.startNumber || 1,
    backdropColor: extraOpts.backdropColor || null,
    grade: extraOpts.grade || null
  });
  lifecycle.runExecFileSync('ffmpeg', args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: lifecycle.getFfmpegTimeoutMs()
  });
}

function postProcessStillPng(inputPng, outputPng, opts = {}) {
  const args = buildStillPostProcessArgs({
    inputPng,
    outputPng,
    width: opts.width,
    height: opts.height,
    backdropColor: opts.backdropColor || null,
    grade: opts.grade || null
  });
  if (!args) {
    if (path.resolve(inputPng) !== path.resolve(outputPng)) {
      fs.copyFileSync(inputPng, outputPng);
    }
    return;
  }
  const samePath = path.resolve(inputPng) === path.resolve(outputPng);
  const targetPng = samePath
    ? path.join(path.dirname(outputPng), `.still_tmp_${process.pid}_${Date.now()}.png`)
    : outputPng;
  const finalArgs = samePath
    ? buildStillPostProcessArgs({
        inputPng,
        outputPng: targetPng,
        width: opts.width,
        height: opts.height,
        backdropColor: opts.backdropColor || null,
        grade: opts.grade || null
      })
    : args;

  try {
    lifecycle.runExecFileSync('ffmpeg', finalArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: lifecycle.getFfmpegTimeoutMs()
    });
    if (samePath) {
      fs.renameSync(targetPng, outputPng);
    }
  } finally {
    if (samePath && fs.existsSync(targetPng)) {
      try { fs.unlinkSync(targetPng); } catch {}
    }
  }
}

/**
 * Spawn Blender asynchronously so [previz] per-frame progress and device logs stream live while honoring timeout_ms.
 */
function runBlenderProcess(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let stdoutBuf = '';

    const child = lifecycle.trackChildProcess(spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe']
    }));

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 3000).unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      stdoutBuf += text;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        if (line.trim().startsWith('[previz]')) {
          console.log(`  ${line.trim()}`);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error: err, timedOut });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBuf.trim().startsWith('[previz]')) {
        console.log(`  ${stdoutBuf.trim()}`);
      }
      resolve({
        status: code,
        stdout,
        stderr,
        error: timedOut ? new Error(`Blender process timed out after ${timeoutMs}ms`) : null,
        timedOut
      });
    });
  });
}

/**
 * Render a 3D previz MP4 (or single still / frame slice, plus optional start/end PNG keyframes and depth MP4) for one shot.
 */
async function renderPrevizForShot(shot, sb = {}, options = {}) {
  const force = Boolean(options.force);
  const rendersRoot = options.rendersDir ? path.resolve(options.rendersDir) : config.RENDERS_DIR;
  const sbPath = options.sbPath || '';
  const sbDir = options.sbDir || (sbPath ? path.dirname(path.resolve(sbPath)) : config.PROJECT_DIR);

  const { episodeName, shotId } = resolveEpisodeAndShot(shot, sb, options);
  const previzDir = path.resolve(rendersRoot, episodeName, 'previz');
  if (!config.isPathContained(rendersRoot, previzDir)) {
    throw new Error(`Đường dẫn thư mục 3D previz không an toàn: ${previzDir}`);
  }
  fs.mkdirSync(previzDir, { recursive: true });

  const resolvedConfig = resolvePrevizConfig(shot, sb, options);
  const isStillMode = resolvedConfig.still !== null;
  const isSliceMode = resolvedConfig.frames !== null;
  const isFullShot = !isStillMode && !isSliceMode;

  // Compile any Forma-Pipe / Forma-File specs into cached .glb assets automatically
  const resolvedAssets = resolvedConfig.assets.map((asset, idx) => {
    if (!asset || typeof asset !== 'object') return asset;
    if (asset.forma_pipe || asset.forma_file) {
      return forma.ensureAssetFromSpec(
        { name: asset.name || `${shotId}_asset_${idx + 1}`, ...asset },
        sbDir
      );
    }
    if (asset.path) {
      return { ...asset, path: resolveMeshPath(asset.path, sbDir) };
    }
    return { ...asset };
  });

  const hash = computePrevizHash(shot, sb, resolvedAssets, { resolvedConfig });
  const mp4Path = path.join(previzDir, `${shotId}_previz.mp4`);
  const hashFile = path.join(previzDir, `.${shotId}.hash`);
  const startKeyframe = (isFullShot && resolvedConfig.export_keyframes) ? path.join(previzDir, `${shotId}_start.png`) : null;
  const endKeyframe = (isFullShot && resolvedConfig.export_keyframes) ? path.join(previzDir, `${shotId}_end.png`) : null;
  const depthMp4Path = (isFullShot && resolvedConfig.export_depth) ? path.join(previzDir, `${shotId}_depth.mp4`) : null;

  // Deterministic MD5 cache hit check (full-shot mode only; still & frame-slice modes never read or overwrite full-shot cache)
  if (isFullShot && !force && fs.existsSync(mp4Path) && fs.existsSync(hashFile)) {
    const storedHash = fs.readFileSync(hashFile, 'utf8').trim();
    const kfOk = !resolvedConfig.export_keyframes || (fs.existsSync(startKeyframe) && fs.existsSync(endKeyframe));
    const depthOk = !resolvedConfig.export_depth || fs.existsSync(depthMp4Path);
    if (storedHash === hash && kfOk && depthOk) {
      const probe = providerHelpers.verifyVideoFileWithFfprobe(mp4Path, { minBytes: PREVIZ_MIN_MP4_BYTES });
      if (probe.valid) {
        console.log(`[✓] [3D Previz] ${shotId}: Cache hit (${hash.slice(0, 8)}, ${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s), bỏ qua.`);
        return {
          ok: true,
          shotId,
          mp4Path,
          startKeyframe,
          endKeyframe,
          depthMp4Path,
          cached: true,
          hash,
          probe
        };
      }
    }
  }

  const blenderInfo = options.blenderInfo || findBlenderBinary();
  if (!blenderInfo) {
    throw new Error('Không tìm thấy Blender (blender / BLENDER_BIN). Cài đặt Blender 4.2+ LTS để dùng 3D Previz.');
  }

  if (!fs.existsSync(TEMPLATE_SCRIPT)) {
    throw new Error(`Không tìm thấy script Blender template: ${TEMPLATE_SCRIPT}`);
  }

  const useResumeDir = isFullShot && resolvedConfig.resume;
  const tempWorkDir = path.join(previzDir, `.tmp_${shotId}_${process.pid}_${Date.now()}`);
  const resumeFramesDir = path.join(previzDir, `.frames_${shotId}_${hash.slice(0, 8)}`);
  const framesDir = useResumeDir ? resumeFramesDir : path.join(tempWorkDir, 'frames');
  const depthFramesDir = path.join(tempWorkDir, 'depth_frames');
  const jobJsonPath = path.join(tempWorkDir, 'job.json');

  const toBlenderPath = (p) => (p && blenderInfo.isWinExe ? config.toWinPath(p, { forceWin: true }) : p);

  fs.mkdirSync(tempWorkDir, { recursive: true });
  lifecycle.registerTempDir(tempWorkDir);
  fs.mkdirSync(framesDir, { recursive: true });
  if (isFullShot && resolvedConfig.export_depth) {
    fs.mkdirSync(depthFramesDir, { recursive: true });
  }

  let fullShotVerified = false;

  try {
    const blenderAssets = resolvedAssets.map(a => {
      if (!a || typeof a !== 'object') return a;
      const out = { ...a };
      if (out.path) out.path = toBlenderPath(out.path);
      return out;
    });

    const jobSpec = {
      shot_id: shotId,
      width: resolvedConfig.width,
      height: resolvedConfig.height,
      fps: resolvedConfig.fps,
      duration_seconds: resolvedConfig.duration_seconds,
      total_frames: resolvedConfig.total_frames,
      style: resolvedConfig.style,
      environment: resolvedConfig.environment,
      device: resolvedConfig.device,
      denoise: resolvedConfig.denoise,
      seed: resolvedConfig.seed,
      ground: resolvedConfig.ground,
      ground_size: resolvedConfig.ground_size,
      samples: resolvedConfig.samples,
      camera: resolvedConfig.camera,
      assets: blenderAssets,
      frames_dir: toBlenderPath(framesDir),
      still_frame: isStillMode ? resolvedConfig.still : null,
      frame_slice: isSliceMode ? [resolvedConfig.frames.start, resolvedConfig.frames.end] : null,
      resume: useResumeDir,
      export_keyframes: isFullShot && resolvedConfig.export_keyframes,
      start_keyframe_path: toBlenderPath(startKeyframe),
      end_keyframe_path: toBlenderPath(endKeyframe),
      export_depth: isFullShot && resolvedConfig.export_depth,
      depth_frames_dir: toBlenderPath(depthFramesDir)
    };

    fs.writeFileSync(jobJsonPath, JSON.stringify(jobSpec, null, 2), 'utf8');

    const modeDesc = isStillMode
      ? `still=${resolvedConfig.still}`
      : (isSliceMode ? `frames=${resolvedConfig.frames.start}:${resolvedConfig.frames.end}` : `${resolvedConfig.duration_seconds}s${useResumeDir ? ' resume' : ''}`);
    console.log(
      `[-] [3D Previz] ${shotId}: Render Blender (${resolvedConfig.style}/${resolvedConfig.environment}, ` +
      `device=${resolvedConfig.device}, denoise=${resolvedConfig.denoise}, samples=${resolvedConfig.samples}, ` +
      `${resolvedConfig.width}x${resolvedConfig.height} @ ${resolvedConfig.fps}fps, ${modeDesc})...`
    );

    const blenderArgs = [
      ...(Array.isArray(blenderInfo.prefixArgs) ? blenderInfo.prefixArgs : []),
      '--background',
      '--factory-startup',
      '--python', toBlenderPath(TEMPLATE_SCRIPT),
      '--',
      toBlenderPath(jobJsonPath)
    ];

    const proc = await runBlenderProcess(blenderInfo.bin, blenderArgs, resolvedConfig.timeout_ms);

    if (proc.error) {
      throw new Error(`Lỗi khởi chạy Blender (${blenderInfo.bin}): ${proc.error.message}`);
    }

    const renderedPngs = fs.existsSync(framesDir)
      ? fs.readdirSync(framesDir).filter(f => /^frame_\d+\.png$/i.test(f)).sort()
      : [];

    if (proc.status !== 0 || renderedPngs.length === 0) {
      const errDetail = String(proc.stderr || proc.stdout || '').trim().slice(-800);
      throw new Error(`Blender previz thất bại cho ${shotId} (exit=${proc.status}, frames=${renderedPngs.length}): ${errDetail}`);
    }

    // Parse optional JSON summary line from Blender stdout for device/engine telemetry
    let blenderMeta = null;
    const outLines = String(proc.stdout || '').trim().split(/\r?\n/);
    for (let i = outLines.length - 1; i >= 0; i--) {
      const line = outLines[i].trim();
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.ok) {
            blenderMeta = parsed;
            break;
          }
        } catch {}
      }
    }

    // 1. Single-still preview mode: post-process and return PNG directly without touching full-shot cache
    if (isStillMode) {
      const expectedFrameNum = resolvedConfig.still + 1;
      const renderedStill = path.join(framesDir, `frame_${String(expectedFrameNum).padStart(4, '0')}.png`);
      const sourceStill = fs.existsSync(renderedStill) ? renderedStill : path.join(framesDir, renderedPngs[0]);
      const stillPath = path.join(previzDir, `${shotId}_still_${resolvedConfig.still}.png`);
      postProcessStillPng(sourceStill, stillPath, {
        width: resolvedConfig.width,
        height: resolvedConfig.height,
        backdropColor: resolvedConfig.backdrop_color,
        grade: resolvedConfig.grade
      });
      console.log(`  [✓] [3D Previz Still] ${shotId} frame ${resolvedConfig.still} -> ${stillPath}`);
      return {
        ok: true,
        mode: 'still',
        shotId,
        stillFrame: resolvedConfig.still,
        stillPath,
        cached: false,
        hash,
        blenderMeta
      };
    }

    // 2. Frame-slice preview mode: encode slice MP4 without touching full-shot cache
    if (isSliceMode) {
      const { start, end } = resolvedConfig.frames;
      const sliceMp4Path = path.join(previzDir, `${shotId}_frames_${start}_${end}.mp4`);
      const framePattern = path.join(framesDir, 'frame_%04d.png');
      encodeFrameSequenceToMp4(framePattern, sliceMp4Path, resolvedConfig.fps, {
        width: resolvedConfig.width,
        height: resolvedConfig.height,
        startNumber: start + 1,
        backdropColor: resolvedConfig.backdrop_color,
        grade: resolvedConfig.grade
      });
      const probe = providerHelpers.verifyVideoFileWithFfprobe(sliceMp4Path, { minBytes: PREVIZ_MIN_MP4_BYTES });
      if (!probe.valid) {
        throw new Error(`Video frame-slice previz không đạt kiểm định ffprobe (${probe.reason}): ${sliceMp4Path}`);
      }
      console.log(`  [✓] [3D Previz Slice] ${shotId} [${start}:${end}) -> ${sliceMp4Path} (${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);
      return {
        ok: true,
        mode: 'frames',
        shotId,
        frameSlice: { start, end },
        mp4Path: sliceMp4Path,
        cached: false,
        hash,
        probe,
        blenderMeta
      };
    }

    // 3. Full-shot encode PNG sequence -> H.264 MP4
    const framePattern = path.join(framesDir, 'frame_%04d.png');
    encodeFrameSequenceToMp4(framePattern, mp4Path, resolvedConfig.fps, {
      width: resolvedConfig.width,
      height: resolvedConfig.height,
      startNumber: 1,
      backdropColor: resolvedConfig.backdrop_color,
      grade: resolvedConfig.grade
    });

    const probe = providerHelpers.verifyVideoFileWithFfprobe(mp4Path, { minBytes: PREVIZ_MIN_MP4_BYTES });
    if (!probe.valid) {
      throw new Error(`Video 3D previz xuất ra không đạt kiểm định ffprobe (${probe.reason}): ${mp4Path}`);
    }

    // Post-process exported keyframes with matching backdrop/grade when configured
    if (resolvedConfig.export_keyframes && (resolvedConfig.backdrop_color || resolvedConfig.grade)) {
      for (const kfPath of [startKeyframe, endKeyframe]) {
        if (kfPath && fs.existsSync(kfPath)) {
          postProcessStillPng(kfPath, kfPath, {
            width: resolvedConfig.width,
            height: resolvedConfig.height,
            backdropColor: resolvedConfig.backdrop_color,
            grade: resolvedConfig.grade
          });
        }
      }
    }

    // Optional depth pass video
    if (resolvedConfig.export_depth) {
      const depthPngs = fs.existsSync(depthFramesDir)
        ? fs.readdirSync(depthFramesDir).filter(f => /^depth_\d+\.png$/i.test(f)).sort()
        : [];
      if (depthPngs.length > 0) {
        encodeFrameSequenceToMp4(path.join(depthFramesDir, 'depth_%04d.png'), depthMp4Path, resolvedConfig.fps, {
          width: resolvedConfig.width,
          height: resolvedConfig.height
        });
      }
    }

    fs.writeFileSync(hashFile, hash, 'utf8');
    fullShotVerified = true;
    console.log(`  [✓] [3D Previz] ${shotId} -> ${mp4Path} (${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);

    return {
      ok: true,
      mode: 'full',
      shotId,
      mp4Path,
      startKeyframe: startKeyframe && fs.existsSync(startKeyframe) ? startKeyframe : null,
      endKeyframe: endKeyframe && fs.existsSync(endKeyframe) ? endKeyframe : null,
      depthMp4Path: depthMp4Path && fs.existsSync(depthMp4Path) ? depthMp4Path : null,
      cached: false,
      hash,
      probe,
      blenderMeta
    };
  } finally {
    try {
      if (fs.existsSync(tempWorkDir)) {
        fs.rmSync(tempWorkDir, { recursive: true, force: true });
      }
      if (useResumeDir && fullShotVerified && fs.existsSync(resumeFramesDir)) {
        fs.rmSync(resumeFramesDir, { recursive: true, force: true });
      }
    } catch {}
    lifecycle.unregisterTempDir(tempWorkDir);
  }
}

/**
 * Render 3D previz videos for all shots in a storyboard that define a `previz` block.
 */
async function renderPrevizStoryboard(sb, options = {}) {
  const {
    targetShots = [],
    style = null,
    fps = null,
    device = undefined,
    gpu = undefined,
    denoise = undefined,
    environment = undefined,
    backdropColor = undefined,
    grade = undefined,
    samples = undefined,
    still = undefined,
    frames = undefined,
    resume = undefined,
    timeoutMs = undefined,
    force = false,
    sbPath = '',
    rendersDir = config.RENDERS_DIR
  } = options;

  const shots = Array.isArray(sb && sb.shots) ? sb.shots : [];
  const { episodeName } = resolveEpisodeAndShot({}, sb, { sbPath });
  const previzDir = path.resolve(rendersDir, episodeName, 'previz');

  const results = [];
  let rendered = 0;
  let cachedCount = 0;
  let skipped = 0;

  console.log(`=== BẮT ĐẦU 3D PREVIZ ENGINE (BLENDER) CHO: ${(sb && sb.title) || (sb && sb.project && sb.project.title) || episodeName} ===`);

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(rawShotId, `shot_${i + 1}`);

    if (targetShots.length > 0 && !targetShots.includes(shotId) && !targetShots.includes(rawShotId)) {
      continue;
    }

    if (!s.previz) {
      skipped++;
      continue;
    }

    const res = await renderPrevizForShot(s, sb, {
      sbPath,
      shotId,
      episodeName,
      style: style || undefined,
      fps: fps || undefined,
      device,
      gpu,
      denoise,
      environment,
      backdropColor,
      grade,
      samples,
      still,
      frames,
      resume,
      timeoutMs,
      force,
      rendersDir
    });
    results.push(res);
    if (res.cached) cachedCount++;
    else rendered++;
  }

  console.log(`\n✓ Hoàn tất 3D Previz: ${rendered} mới render, ${cachedCount} cache hit, ${skipped} bỏ qua (không có block previz).`);
  return {
    ok: true,
    episodeName,
    previzDir,
    rendered,
    cached: cachedCount,
    skipped,
    results
  };
}

module.exports = {
  VALID_STYLES,
  VALID_DEVICES,
  VALID_ENVIRONMENTS,
  VALID_MATERIAL_PRESETS,
  GRADE_PRESETS,
  findBlenderBinary,
  validateBackdropColor,
  normalizeGradeConfig,
  buildGradeFilterChain,
  normalizeMaterialSpec,
  parseStillFrame,
  parseFramesSlice,
  buildPrevizEncodeArgs,
  buildStillPostProcessArgs,
  resolvePrevizConfig,
  computePrevizHash,
  renderPrevizForShot,
  renderPrevizStoryboard
};

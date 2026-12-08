const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const config = require('./config');
const forma = require('./forma');
const flow = require('./flow');

const TEMPLATE_SCRIPT = path.join(__dirname, 'blender_templates', 'universal_previz.py');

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

/**
 * Pure helper: resolve normalized 3D previz configuration for a shot.
 */
function resolvePrevizConfig(shot = {}, sb = {}, options = {}) {
  const sbPreviz = (sb && typeof sb.previz === 'object' && sb.previz) ? sb.previz : {};
  const shotPreviz = (shot && typeof shot.previz === 'object' && shot.previz) ? shot.previz : {};

  const rawStyle = options.style || shotPreviz.style || sbPreviz.style || 'clay';
  const normStyle = String(rawStyle).trim().toLowerCase();
  const style = ['clay', 'lit', 'wireframe'].includes(normStyle) ? normStyle : 'clay';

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
    ? shotPreviz.assets.map(a => (a && typeof a === 'object' ? { ...a } : a))
    : [];

  return {
    style,
    fps,
    duration_seconds,
    ratio,
    width,
    height,
    camera,
    assets,
    ground: shotPreviz.ground !== undefined ? Boolean(shotPreviz.ground) : (sbPreviz.ground !== false),
    ground_size: Number(shotPreviz.ground_size || sbPreviz.ground_size || 40),
    samples: Math.max(4, Math.min(64, parseInt(shotPreviz.samples || sbPreviz.samples || 12, 10) || 12)),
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
 * Pure helper: compute deterministic MD5 cache key for a shot's 3D previz render.
 */
function computePrevizHash(shot = {}, sb = {}, resolvedAssets = [], options = {}) {
  const cfg = options.resolvedConfig || resolvePrevizConfig(shot, sb, options);
  const assetDescriptors = (Array.isArray(resolvedAssets) ? resolvedAssets : cfg.assets || []).map(asset => {
    if (!asset || typeof asset !== 'object') return asset;
    const copy = { ...asset };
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
    v: 1,
    style: cfg.style,
    fps: cfg.fps,
    duration_seconds: cfg.duration_seconds,
    width: cfg.width,
    height: cfg.height,
    camera: cfg.camera,
    ground: cfg.ground,
    ground_size: cfg.ground_size,
    samples: cfg.samples,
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

function encodeFrameSequenceToMp4(framesPattern, outputMp4, fps) {
  const args = [
    '-nostdin', '-y',
    '-framerate', String(fps),
    '-i', config.toWinPath(framesPattern),
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-r', String(fps),
    config.toWinPath(outputMp4)
  ];
  execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 120000 });
}

/**
 * Render a 3D previz MP4 (plus optional start/end PNG keyframes and depth MP4) for one shot.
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
  const startKeyframe = resolvedConfig.export_keyframes ? path.join(previzDir, `${shotId}_start.png`) : null;
  const endKeyframe = resolvedConfig.export_keyframes ? path.join(previzDir, `${shotId}_end.png`) : null;
  const depthMp4Path = resolvedConfig.export_depth ? path.join(previzDir, `${shotId}_depth.mp4`) : null;

  // Deterministic MD5 cache hit check
  if (!force && fs.existsSync(mp4Path) && fs.existsSync(hashFile)) {
    const storedHash = fs.readFileSync(hashFile, 'utf8').trim();
    const kfOk = !resolvedConfig.export_keyframes || (fs.existsSync(startKeyframe) && fs.existsSync(endKeyframe));
    const depthOk = !resolvedConfig.export_depth || fs.existsSync(depthMp4Path);
    if (storedHash === hash && kfOk && depthOk) {
      const probe = flow.verifyVideoFileWithFfprobe(mp4Path);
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

  const tempWorkDir = path.join(previzDir, `.tmp_${shotId}_${process.pid}_${Date.now()}`);
  const framesDir = path.join(tempWorkDir, 'frames');
  const depthFramesDir = path.join(tempWorkDir, 'depth_frames');
  const jobJsonPath = path.join(tempWorkDir, 'job.json');

  const toBlenderPath = (p) => (p && blenderInfo.isWinExe ? config.toWinPath(p, { forceWin: true }) : p);

  fs.mkdirSync(framesDir, { recursive: true });
  if (resolvedConfig.export_depth) {
    fs.mkdirSync(depthFramesDir, { recursive: true });
  }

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
      style: resolvedConfig.style,
      ground: resolvedConfig.ground,
      ground_size: resolvedConfig.ground_size,
      samples: resolvedConfig.samples,
      camera: resolvedConfig.camera,
      assets: blenderAssets,
      frames_dir: toBlenderPath(framesDir),
      export_keyframes: resolvedConfig.export_keyframes,
      start_keyframe_path: toBlenderPath(startKeyframe),
      end_keyframe_path: toBlenderPath(endKeyframe),
      export_depth: resolvedConfig.export_depth,
      depth_frames_dir: toBlenderPath(depthFramesDir)
    };

    fs.writeFileSync(jobJsonPath, JSON.stringify(jobSpec, null, 2), 'utf8');

    console.log(`[-] [3D Previz] ${shotId}: Render Blender (${resolvedConfig.style}, ${resolvedConfig.width}x${resolvedConfig.height} @ ${resolvedConfig.fps}fps, ${resolvedConfig.duration_seconds}s)...`);

    const blenderArgs = [
      '--background',
      '--factory-startup',
      '--python', toBlenderPath(TEMPLATE_SCRIPT),
      '--',
      toBlenderPath(jobJsonPath)
    ];

    const proc = spawnSync(blenderInfo.bin, blenderArgs, {
      encoding: 'utf8',
      timeout: 300000
    });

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

    // Encode PNG sequence -> H.264 MP4
    const framePattern = path.join(framesDir, 'frame_%04d.png');
    encodeFrameSequenceToMp4(framePattern, mp4Path, resolvedConfig.fps);

    const probe = flow.verifyVideoFileWithFfprobe(mp4Path);
    if (!probe.valid) {
      throw new Error(`Video 3D previz xuất ra không đạt kiểm định ffprobe (${probe.reason}): ${mp4Path}`);
    }

    // Optional depth pass video
    if (resolvedConfig.export_depth) {
      const depthPngs = fs.existsSync(depthFramesDir)
        ? fs.readdirSync(depthFramesDir).filter(f => /^depth_\d+\.png$/i.test(f)).sort()
        : [];
      if (depthPngs.length > 0) {
        encodeFrameSequenceToMp4(path.join(depthFramesDir, 'depth_%04d.png'), depthMp4Path, resolvedConfig.fps);
      }
    }

    fs.writeFileSync(hashFile, hash, 'utf8');
    console.log(`  [✓] [3D Previz] ${shotId} -> ${mp4Path} (${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);

    return {
      ok: true,
      shotId,
      mp4Path,
      startKeyframe: startKeyframe && fs.existsSync(startKeyframe) ? startKeyframe : null,
      endKeyframe: endKeyframe && fs.existsSync(endKeyframe) ? endKeyframe : null,
      depthMp4Path: depthMp4Path && fs.existsSync(depthMp4Path) ? depthMp4Path : null,
      cached: false,
      hash,
      probe
    };
  } finally {
    try {
      if (fs.existsSync(tempWorkDir)) {
        fs.rmSync(tempWorkDir, { recursive: true, force: true });
      }
    } catch {}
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
  findBlenderBinary,
  resolvePrevizConfig,
  computePrevizHash,
  renderPrevizForShot,
  renderPrevizStoryboard
};

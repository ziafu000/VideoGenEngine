const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const config = require('./config');

const VALID_VIEWS = new Set(['quad', 'front', 'back', 'right', 'left', 'top', 'iso']);
const VALID_UNITS = new Set(['m', 'cm', 'mm', 'um', 'in', 'ft']);

/**
 * Parse a Windows npm `.cmd`/`.bat` shim to extract its underlying Node.js JS entrypoint
 * so Node >= 20.12.2 can execute it directly via `process.execPath` without shell interpolation
 * or `EINVAL` on `.cmd` shims.
 */
function resolveWindowsCmdShim(cmdFilePath) {
  if (!cmdFilePath || !/\.(cmd|bat)$/i.test(cmdFilePath) || !fs.existsSync(cmdFilePath)) {
    return null;
  }
  try {
    const content = fs.readFileSync(cmdFilePath, 'utf8');
    const dir = path.dirname(cmdFilePath);
    const extractRelJs = (text) => {
      const m = text.match(/(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+\.(?:cjs|mjs|js))"/i)
        || text.match(/(?:%dp0%|%~dp0)[\\/]?([^\s"']+\.(?:cjs|mjs|js))/i);
      return m ? m[1] : null;
    };
    const tryResolveRel = (relPath) => {
      if (!relPath) return null;
      const rel = relPath.replace(/^[\\/]+/, '').replace(/[\\/]+/g, path.sep);
      const candidate = path.resolve(dir, rel);
      return fs.existsSync(candidate) ? { bin: process.execPath, prefixArgs: [candidate] } : null;
    };

    const lines = content.split(/\r?\n/);
    const invokeLines = lines.filter(l => /%\*/.test(l) && !/^\s*(?:rem\b|::)/i.test(l));

    if (invokeLines.length > 0) {
      for (const line of invokeLines) {
        const direct = tryResolveRel(extractRelJs(line));
        if (direct) return direct;

        const varMatches = Array.from(line.matchAll(/%([A-Za-z_][A-Za-z0-9_]*)%/g)).reverse();
        for (const vm of varMatches) {
          const varName = vm[1];
          const setRe = new RegExp(`^\\s*set\\s+"?${varName}=`, 'i');
          for (const candidateLine of lines) {
            if (!setRe.test(candidateLine)) continue;
            const resolved = tryResolveRel(extractRelJs(candidateLine));
            if (resolved) return resolved;
          }
        }
      }
      return null;
    }

    return tryResolveRel(extractRelJs(content));
  } catch {}
  return null;
}

/**
 * Resolve an executable candidate safely on native Windows (`win32`) as well as POSIX,
 * avoiding `ENOENT` on bare npm global shims and `EINVAL` on `.cmd` shims under Node >= 20.12.2.
 */
function resolveCandidateForSpawn(bin, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') {
    return { bin, prefixArgs: [] };
  }

  let resolvedPath = bin;
  if (!path.isAbsolute(bin) && !fs.existsSync(bin)) {
    try {
      const whereRes = spawnSync('where.exe', [bin], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000
      });
      if (!whereRes.error && whereRes.status === 0) {
        const lines = String(whereRes.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        // Prefer .exe first, then .cmd/.bat shim
        const exeHit = lines.find(l => /\.exe$/i.test(l));
        const cmdHit = lines.find(l => /\.(cmd|bat)$/i.test(l));
        resolvedPath = exeHit || cmdHit || lines[0] || bin;
      }
    } catch {}
  }

  if (/\.(cmd|bat)$/i.test(resolvedPath)) {
    return resolveWindowsCmdShim(resolvedPath);
  }

  return { bin: resolvedPath, prefixArgs: [] };
}

/**
 * Probe available Forma 3D (forma-3d / sculta-3d) executable without shell interpolation.
 * Discovery order: FORMA_BIN -> forma -> forma-3d -> sculta -> sculta-3d -> npx -y forma-3d.
 *
 * @param {Object} [options]
 * @param {boolean} [options.allowNpxFallback=true]
 * @param {Object} [options.env=process.env]
 * @returns {{ bin: string, prefixArgs: string[], version: string, label: string, isFallback: boolean } | null}
 */
function findFormaRunner(options = {}) {
  const allowNpxFallback = options.allowNpxFallback !== false;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const candidates = [];

  if (env.FORMA_BIN && String(env.FORMA_BIN).trim()) {
    candidates.push(String(env.FORMA_BIN).trim());
  }
  candidates.push('forma', 'forma-3d', 'sculta', 'sculta-3d');

  const seen = new Set();
  for (const rawBin of candidates) {
    if (!rawBin || seen.has(rawBin)) continue;
    seen.add(rawBin);
    try {
      const resolved = resolveCandidateForSpawn(rawBin, { platform });
      if (!resolved) continue;
      const res = spawnSync(resolved.bin, [...resolved.prefixArgs, '--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000
      });
      if (!res.error && res.status === 0) {
        const version = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
        return {
          bin: resolved.bin,
          prefixArgs: resolved.prefixArgs,
          version,
          label: rawBin,
          isFallback: false
        };
      }
    } catch {}
  }

  if (allowNpxFallback) {
    const npxLabel = platform === 'win32' ? 'npx.cmd' : 'npx';
    try {
      const resolved = resolveCandidateForSpawn(npxLabel, { platform });
      if (resolved) {
        const res = spawnSync(resolved.bin, [...resolved.prefixArgs, '--version'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 4000
        });
        if (!res.error && res.status === 0) {
          return {
            bin: resolved.bin,
            prefixArgs: [...resolved.prefixArgs, '-y', 'forma-3d'],
            version: 'npx-fallback',
            label: `${npxLabel} -y forma-3d`,
            isFallback: true
          };
        }
      }
    } catch {}
  }

  return null;
}

/**
 * Compute deterministic MD5 cache hash for a Forma-Pipe source and compilation options.
 */
function computePipeHash(pipeSource, options = {}) {
  const payload = JSON.stringify({
    source: String(pipeSource || '').replace(/\r\n/g, '\n').trim(),
    unit: String(options.unit || 'm'),
    scene: options.scene !== false,
    strict: options.strict !== false
  });
  return crypto.createHash('md5').update(payload).digest('hex');
}

/**
 * Compile a Forma-Pipe expression or .forma/.pipe file into a watertight .glb mesh
 * (with optional studio preview PNG) and deterministic MD5 caching.
 */
function generateAssetFromPipe(options = {}) {
  const {
    pipe = null,
    pipeFile = null,
    name = 'model',
    outPath = null,
    preview = false,
    view = 'quad',
    size = 512,
    unit = 'm',
    scene = true,
    strict = true,
    force = false,
    baseDir = config.PROJECT_DIR,
    runner: explicitRunner = null
  } = options;

  let pipeSource = '';
  let derivedName = name;

  if (pipeFile) {
    const resolvedPipeFile = path.resolve(String(pipeFile));
    if (!fs.existsSync(resolvedPipeFile)) {
      throw new Error(`Không tìm thấy file Forma-Pipe tại: ${resolvedPipeFile}`);
    }
    pipeSource = fs.readFileSync(resolvedPipeFile, 'utf8');
    if (!options.name) {
      derivedName = path.basename(resolvedPipeFile, path.extname(resolvedPipeFile));
    }
  } else if (typeof pipe === 'string' && pipe.trim()) {
    pipeSource = pipe;
  } else {
    throw new Error('Cần cung cấp chuỗi biểu thức "pipe" hoặc đường dẫn file "pipeFile" cho Forma 3D.');
  }

  const safeUnit = VALID_UNITS.has(String(unit)) ? String(unit) : 'm';
  const safeView = VALID_VIEWS.has(String(view)) ? String(view) : 'quad';
  const safeSize = Math.max(64, Math.min(2048, parseInt(size, 10) || 512));

  const hash = computePipeHash(pipeSource, { unit: safeUnit, scene, strict });
  const hash8 = hash.slice(0, 8);
  const safeName = config.sanitizeIdentifier(derivedName, 'model');
  const allowedRoot = path.resolve(baseDir);

  let resolvedOut;
  let isDefaultCachePath = false;
  if (outPath) {
    resolvedOut = path.isAbsolute(outPath)
      ? path.resolve(outPath)
      : path.resolve(allowedRoot, outPath);
    if (!config.isPathContained(allowedRoot, resolvedOut)) {
      throw new Error(`Đường dẫn xuất file 3D nằm ngoài vùng cho phép (${allowedRoot}): ${resolvedOut}`);
    }
  } else {
    isDefaultCachePath = true;
    const cacheDir = path.join(config.ASSETS_DIR, '3d', '_cache');
    resolvedOut = path.join(cacheDir, `${safeName}_${hash8}.glb`);
  }

  let previewPath = null;
  if (preview === true) {
    previewPath = path.join(
      path.dirname(resolvedOut),
      `${path.basename(resolvedOut, path.extname(resolvedOut))}_preview.png`
    );
    if (outPath && !config.isPathContained(allowedRoot, previewPath)) {
      throw new Error(`Đường dẫn xuất ảnh preview 3D nằm ngoài vùng cho phép (${allowedRoot}): ${previewPath}`);
    }
  } else if (typeof preview === 'string' && preview.trim()) {
    previewPath = path.isAbsolute(preview)
      ? path.resolve(preview)
      : path.resolve(allowedRoot, preview);
    if (!config.isPathContained(allowedRoot, previewPath)) {
      throw new Error(`Đường dẫn xuất ảnh preview 3D nằm ngoài vùng cho phép (${allowedRoot}): ${previewPath}`);
    }
  }

  const hashSidecar = `${resolvedOut}.hash`;
  const statsSidecar = `${resolvedOut}.stats.json`;

  // Check deterministic MD5 cache (including preview view/size match when preview is requested)
  if (!force && fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).size > 0) {
    const hashMatches = isDefaultCachePath
      || (fs.existsSync(hashSidecar) && fs.readFileSync(hashSidecar, 'utf8').trim() === hash);
    let cachedStats = null;
    try {
      if (fs.existsSync(statsSidecar)) {
        cachedStats = JSON.parse(fs.readFileSync(statsSidecar, 'utf8'));
      }
    } catch {}
    const previewMetaMatches = !previewPath || Boolean(
      cachedStats &&
      cachedStats.preview &&
      cachedStats.preview.view === safeView &&
      cachedStats.preview.size === safeSize &&
      (!cachedStats.preview.path || path.resolve(cachedStats.preview.path) === path.resolve(previewPath))
    );
    const previewReady = !previewPath || (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0 && previewMetaMatches);
    if (hashMatches && previewReady) {
      return {
        ok: true,
        glbPath: resolvedOut,
        previewPath,
        stats: cachedStats,
        cached: true,
        hash
      };
    }
  }

  const runner = explicitRunner || findFormaRunner();
  if (!runner) {
    throw new Error('Không tìm thấy Forma 3D engine (forma / forma-3d / sculta-3d / npx). Cài đặt: npm install -g forma-3d');
  }

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  if (previewPath) {
    fs.mkdirSync(path.dirname(previewPath), { recursive: true });
  }

  const evalArgs = [...runner.prefixArgs, 'eval'];
  if (scene) evalArgs.push('--scene');
  evalArgs.push('--unit', safeUnit);
  evalArgs.push(strict ? '--strict' : '--no-strict');
  evalArgs.push('--out', resolvedOut);
  if (previewPath) {
    evalArgs.push('--render', previewPath, '--view', safeView, '--size', String(safeSize));
  }
  evalArgs.push('--json', '-');

  const proc = spawnSync(runner.bin, evalArgs, {
    input: pipeSource.endsWith('\n') ? pipeSource : `${pipeSource}\n`,
    encoding: 'utf8',
    timeout: 60000
  });

  if (proc.error) {
    throw new Error(`Lỗi chạy Forma 3D (${runner.label}): ${proc.error.message}`);
  }

  let parsed = null;
  const stdoutText = String(proc.stdout || '').trim();
  if (stdoutText) {
    try {
      parsed = JSON.parse(stdoutText);
    } catch {
      // Try last JSON line if extra output appeared
      const lines = stdoutText.split(/\r?\n/).reverse();
      for (const line of lines) {
        if (line.trim().startsWith('{')) {
          try {
            parsed = JSON.parse(line.trim());
            break;
          } catch {}
        }
      }
    }
  }

  if (proc.status !== 0 || (parsed && parsed.ok === false)) {
    const detail = (parsed && (parsed.error || parsed.message || parsed.text))
      || String(proc.stderr || '').trim()
      || stdoutText
      || `exit code ${proc.status}`;
    throw new Error(`Forma 3D biên dịch thất bại: ${detail}`);
  }

  if (!fs.existsSync(resolvedOut) || fs.statSync(resolvedOut).size === 0) {
    throw new Error(`Forma 3D chạy xong nhưng không tạo được file đầu ra: ${resolvedOut}`);
  }

  const stats = parsed ? {
    ok: parsed.ok !== false,
    elapsed_ms: parsed.elapsed_ms,
    parts: parsed.parts || {},
    warnings: parsed.warnings || [],
    preview: previewPath ? { path: previewPath, view: safeView, size: safeSize } : null
  } : {
    ok: true,
    preview: previewPath ? { path: previewPath, view: safeView, size: safeSize } : null
  };

  try {
    fs.writeFileSync(hashSidecar, hash, 'utf8');
    fs.writeFileSync(statsSidecar, JSON.stringify(stats, null, 2), 'utf8');
  } catch {}

  return {
    ok: true,
    glbPath: resolvedOut,
    previewPath,
    stats,
    cached: false,
    hash,
    runner: runner.label
  };
}

/**
 * Resolve an asset entry in a previz spec. If it defines `forma_pipe` or `forma_file`,
 * compiles it with Forma (cached) and returns an updated asset spec with `path: glbPath`.
 */
function ensureAssetFromSpec(assetSpec, baseDir = config.PROJECT_DIR) {
  if (!assetSpec || typeof assetSpec !== 'object') return assetSpec;
  const hasPipe = typeof assetSpec.forma_pipe === 'string' && assetSpec.forma_pipe.trim().length > 0;
  const hasFile = typeof assetSpec.forma_file === 'string' && assetSpec.forma_file.trim().length > 0;
  if (!hasPipe && !hasFile) return assetSpec;

  let resolvedPipeFile = null;
  if (hasFile) {
    const rawFile = assetSpec.forma_file.trim();
    if (path.isAbsolute(rawFile)) {
      resolvedPipeFile = path.resolve(rawFile);
    } else {
      const fromBase = path.resolve(baseDir, rawFile);
      const fromProject = path.resolve(config.PROJECT_DIR, rawFile);
      resolvedPipeFile = fs.existsSync(fromBase) ? fromBase : fromProject;
    }
  }

  const res = generateAssetFromPipe({
    pipe: hasPipe ? assetSpec.forma_pipe : null,
    pipeFile: resolvedPipeFile,
    name: assetSpec.name || assetSpec.id || 'forma_prop',
    outPath: assetSpec.out_path || null,
    preview: Boolean(assetSpec.preview),
    view: assetSpec.view || 'quad',
    size: assetSpec.size || 512,
    unit: assetSpec.unit || 'm',
    scene: assetSpec.scene !== false,
    strict: assetSpec.strict !== false,
    force: Boolean(assetSpec.force),
    baseDir: config.PROJECT_DIR
  });

  return {
    ...assetSpec,
    path: res.glbPath,
    forma_hash: res.hash,
    forma_cached: res.cached,
    forma_preview: res.previewPath || null,
    forma_stats: res.stats || null
  };
}

module.exports = {
  findFormaRunner,
  resolveWindowsCmdShim,
  resolveCandidateForSpawn,
  computePipeHash,
  generateAssetFromPipe,
  ensureAssetFromSpec
};

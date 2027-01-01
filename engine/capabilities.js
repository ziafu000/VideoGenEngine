'use strict';

/**
 * engine/capabilities.js: Shared Hardware, Runtime & 6-Domain Capability Discovery.
 *
 * Powers `./videogen providers [--json]`, `./videogen doctor [--json]`, and `./videogen plan [--json]`
 * with a single zero-dependency source of truth across:
 *   - video (Visual/Video)
 *   - image
 *   - llm
 *   - tts (Voice/TTS)
 *   - previz_3d (Blender + Forma 3D)
 *   - publish (--stage-only vs isolated CDP targets)
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const config = require('./config');
const ttsProviders = require('./tts_providers');

const NATIVE_FETCH = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;

function execFileAsync(bin, args = [], options = {}) {
  const timeout = (options && typeof options.timeout === 'number' && options.timeout > 0) ? options.timeout : 2000;
  return new Promise((resolve) => {
    try {
      const child = execFile(
        bin,
        args,
        {
          encoding: 'utf8',
          timeout,
          windowsHide: true,
          ...(options && options.cwd ? { cwd: options.cwd } : {}),
          ...(options && options.env ? { env: options.env } : {})
        },
        (error, stdout, stderr) => {
          resolve({
            error: error || null,
            status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            stdout: stdout || '',
            stderr: stderr || ''
          });
        }
      );
      if (child && child.stdin && typeof child.stdin.end === 'function') {
        try { child.stdin.end(); } catch {}
      }
    } catch (error) {
      resolve({ error, status: 1, stdout: '', stderr: '' });
    }
  });
}

/**
 * Bounded HTTP JSON probe that destroys raw TCP sockets immediately on timeout when
 * running on native Node transport (avoiding undici's ~10s lingering connect-socket
 * handle), while automatically delegating to `fetch` when `options.fetchFn` is passed
 * or `globalThis.fetch` has been mocked in tests.
 */
async function probeJsonEndpoint(url, options = {}) {
  const timeoutMs = (options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0)
    ? options.timeoutMs
    : 1500;
  const explicitFetch = (options && typeof options.fetchFn === 'function') ? options.fetchFn : null;
  const useFetch = Boolean(explicitFetch || (typeof globalThis.fetch === 'function' && globalThis.fetch !== NATIVE_FETCH));

  if (useFetch) {
    const fn = explicitFetch || globalThis.fetch;
    try {
      const res = await fn(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res || !res.ok) {
        return { ok: false, status: (res && res.status) || 0, data: null };
      }
      const data = await res.json();
      return { ok: true, status: res.status || 200, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, status: 0, data: null };
  }
  const transport = parsed.protocol === 'https:' ? https : http;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const req = transport.request(parsed, { method: 'GET', agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 200 && status < 300) {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            done({ ok: true, status, data });
          } catch {
            done({ ok: false, status: 0, data: null });
          }
        } else {
          done({ ok: false, status, data: null });
        }
      });
      res.on('error', () => done({ ok: false, status: 0, data: null }));
    });
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      done({ ok: false, status: 0, data: null, timedOut: true });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('error', () => done({ ok: false, status: 0, data: null }));
    req.end();
  });
}

function maskPathValue(rawPath) {
  const str = String(rawPath || '');
  if (!str) return str;
  return str.replace(
    /((?:\/(?:home|Users)\/|\/mnt\/[a-zA-Z]\/Users\/|[a-zA-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)))([^\\/\s"'`]+)/gi,
    '$1<user>'
  );
}

function isLoopbackHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function maskHostBare(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) return 'Unset';
  if (isLoopbackHost(host)) return host;
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (ipv4Match) {
    return `${ipv4Match[1]}.${ipv4Match[2]}.*.*`;
  }
  return '<redacted-host>';
}

function maskUrlValue(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return str;
  try {
    const parsed = new URL(str);
    if (isLoopbackHost(parsed.hostname)) return str;
    const maskedHost = maskHostBare(parsed.hostname);
    const portPart = parsed.port ? `:${parsed.port}` : '';
    const suffix = (parsed.pathname === '/' && !str.endsWith('/') && !parsed.search && !parsed.hash)
      ? ''
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${parsed.protocol}//${maskedHost}${portPart}${suffix}`;
  } catch {
    const replaced = str.replace(/(https?:\/\/)([^/\s:]+)/i, (_, proto, host) => `${proto}${maskHostBare(host)}`);
    return maskPathValue(replaced);
  }
}

function normalizeProviderHealthStatus(pid, healthEntry, requiresBridge = false) {
  if (healthEntry && healthEntry.ready) return 'ready';
  if (healthEntry && healthEntry.status === 'invalid_config') return 'invalid_config';
  if (healthEntry && healthEntry.status === 'error') return 'error';
  if (pid === 'google-flow' || requiresBridge) return 'cdp_offline';
  return 'missing_env';
}

function detectPlatformInfo(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const isWsl = platform === 'linux' && (fs.existsSync('/mnt/c/Windows') || Boolean(process.env.WSL_DISTRO_NAME));
  const label = platform === 'win32'
    ? 'Windows Native (win32)'
    : platform === 'darwin'
      ? 'macOS (darwin)'
      : (isWsl ? 'Linux WSL2' : 'Linux Native');
  return { os: platform, arch, is_wsl: isWsl, label };
}

/**
 * Bounded, never-throwing local hardware detection (CPU, RAM, optional NVIDIA GPU VRAM / Apple Silicon).
 */
function detectHardware(options = {}) {
  const spawnFn = (options && typeof options.spawnSyncFn === 'function') ? options.spawnSyncFn : spawnSync;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const cpuCores = Array.isArray(os.cpus()) ? os.cpus().length : 1;
  const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;

  let gpu = {
    available: false,
    vendor: 'none',
    name: null,
    vram_mb: 0,
    vram_gb: 0
  };

  if (options && options.skipGpuProbe) {
    // Allow fast deterministic unit tests
  } else {
    try {
      const res = spawnFn('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      if (res && res.status === 0 && res.stdout && res.stdout.trim()) {
        const firstLine = res.stdout.trim().split(/\r?\n/)[0] || '';
        const parts = firstLine.split(',').map(s => s.trim());
        const gpuName = parts[0] || 'NVIDIA GPU';
        const vramMb = parseInt(parts[1] || '0', 10) || 0;
        gpu = {
          available: true,
          vendor: 'nvidia',
          name: gpuName,
          vram_mb: vramMb,
          vram_gb: vramMb > 0 ? Math.round((vramMb / 1024) * 10) / 10 : 0
        };
      }
    } catch {}
  }

  if (!gpu.available && platform === 'darwin' && arch === 'arm64') {
    gpu = {
      available: true,
      vendor: 'apple',
      name: 'Apple Silicon (MPS / Unified Memory)',
      vram_mb: null,
      vram_gb: totalRamGb
    };
  }

  let tier = 'cpu_only';
  if (gpu.available && gpu.vendor === 'nvidia') {
    if (gpu.vram_gb >= 12) tier = 'gpu_high';
    else if (gpu.vram_gb >= 6) tier = 'gpu_mid';
    else tier = 'gpu_low';
  } else if (gpu.available && gpu.vendor === 'apple') {
    tier = 'apple_silicon';
  }

  return {
    tier,
    cpu_cores: cpuCores,
    total_ram_gb: totalRamGb,
    gpu
  };
}

function detectBinaryVersion(bin, args = ['--version'], options = {}) {
  const spawnFn = (options && typeof options.spawnSyncFn === 'function') ? options.spawnSyncFn : spawnSync;
  const timeout = (options && options.timeout) || 2000;
  try {
    const res = spawnFn(bin, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (res && res.status === 0) {
      const out = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
      return { ok: true, bin: maskPathValue(bin), version: out || 'available' };
    }
  } catch {}
  return { ok: false, bin: maskPathValue(bin), version: null };
}

function detectPythonAndUv(options = {}) {
  const env = (options && options.env) || process.env;
  const pyBin = config.resolveTtsPython('vieneu', { env });
  const pyProbe = detectBinaryVersion(pyBin, ['--version'], options);
  const uvProbe = detectBinaryVersion('uv', ['--version'], { ...options, timeout: 1500 });
  return {
    ok: pyProbe.ok,
    bin: maskPathValue(pyBin),
    version: pyProbe.version,
    uv: {
      ok: uvProbe.ok,
      version: uvProbe.version
    }
  };
}

/**
 * Bounded read-only check whether a Python import module is available in the target Python runtime.
 */
function checkPythonPackage(pythonBin, importName, options = {}) {
  if (options && typeof options.checkPythonPkg === 'function') {
    return Boolean(options.checkPythonPkg(pythonBin, importName));
  }
  const spawnFn = (options && typeof options.spawnSyncFn === 'function') ? options.spawnSyncFn : spawnSync;
  try {
    const res = spawnFn(pythonBin, ['-c', `import importlib.util, sys; sys.exit(0 if importlib.util.find_spec(${JSON.stringify(importName)}) else 1)`], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'ignore', 'ignore']
    });
    return Boolean(res && res.status === 0);
  } catch {
    return false;
  }
}

/**
 * Single source of truth for TTS engine metadata lives in engine/tts_providers/.
 */
const TTS_ENGINE_CATALOG = Object.freeze(ttsProviders.getTtsCatalog());

function getTtsEngineSpec(providerId) {
  return ttsProviders.getTtsEngineSpec(providerId);
}

function probeTtsEngineStatus(spec, options = {}) {
  const res = ttsProviders.checkTtsPythonAvailability(spec.id, options);
  return {
    status: res.status,
    installed: spec.requiresBridge ? true : Boolean(res.ok),
    python_bin: res.python_bin !== undefined ? res.python_bin : null
  };
}

async function probeCdpEndpoint(url, options = {}) {
  if (options && typeof options.probeCdpFn === 'function') {
    return await options.probeCdpFn(url);
  }
  const timeoutMs = (options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0)
    ? options.timeoutMs
    : 1500;
  const res = await probeJsonEndpoint(`${url}/json/version`, {
    timeoutMs,
    fetchFn: options && options.fetchFn
  });
  if (res.ok) {
    return {
      online: true,
      browser: (res.data && res.data.Browser) || 'Chrome',
      status: 'ready'
    };
  }
  return {
    online: false,
    browser: null,
    status: 'cdp_offline',
    ...(res.status > 0 ? { httpStatus: res.status } : {})
  };
}

/**
 * Single parallel render-CDP discovery probe shared across doctor, providers, and plan.
 * Probes candidate local/configured render URLs concurrently, updates active config.CDP_*
 * globals only when no explicit options.env was injected, and optionally fetches /json/list once.
 */
async function discoverRenderCdp(options = {}) {
  const hasExplicitEnv = Boolean(options && options.hasExplicitEnv !== undefined
    ? options.hasExplicitEnv
    : (options && options.env));
  const env = hasExplicitEnv ? options.env : process.env;
  const cdpEnvOpt = hasExplicitEnv ? { env } : {};
  const cdpMod = (options && options.cdpModule) || require('./cdp');
  const platform = (options && options.platform) || process.platform;
  const timeoutMs = (options && typeof options.timeoutMs === 'number' && options.timeoutMs > 0)
    ? options.timeoutMs
    : 1500;

  const renderCfg = config.getCdpRenderConfig(cdpEnvOpt);
  const publishCfg = config.getCdpPublishConfig(cdpEnvOpt);
  const primaryUrl = cdpMod.resolveCdpUrl({ context: 'render', ...cdpEnvOpt });

  if (options && typeof options.probeCdpFn === 'function') {
    const mocked = (await options.probeCdpFn(primaryUrl)) || {};
    const online = Boolean(mocked.online);
    const pages = Array.isArray(mocked.pages) ? mocked.pages : [];
    const pageUrls = pages.filter(p => p && p.type === 'page').map(p => p.url || '');
    const hasFlowTab = mocked.hasFlowTab !== undefined
      ? Boolean(mocked.hasFlowTab)
      : pageUrls.some(u => u.includes('flow.google.com'));
    const hasElevenTab = mocked.hasElevenTab !== undefined
      ? Boolean(mocked.hasElevenTab)
      : pageUrls.some(u => u.includes('elevenlabs.io'));
    return {
      online,
      url: mocked.url || primaryUrl,
      browser: online ? (mocked.browser || 'Chrome') : null,
      httpStatus: online
        ? (mocked.httpStatus || 200)
        : (typeof mocked.httpStatus === 'number' ? mocked.httpStatus : 0),
      pages,
      hasFlowTab,
      hasElevenTab
    };
  }

  const candidateUrls = [primaryUrl];
  const hasExplicitPort = renderCfg.portSource !== 'default';
  const hostLower = String(renderCfg.host || '').trim().toLowerCase();
  const isLocalHost = isLoopbackHost(hostLower);
  if (!hasExplicitPort && (platform === 'win32' || platform === 'darwin' || isLocalHost)) {
    for (const port of [9222, 9223]) {
      if (port === publishCfg.port) continue;
      const localUrl = `http://127.0.0.1:${port}`;
      if (!candidateUrls.includes(localUrl)) {
        candidateUrls.push(localUrl);
      }
    }
  }

  const probes = await Promise.all(
    candidateUrls.map(async (url) => ({
      url,
      res: await probeJsonEndpoint(`${url}/json/version`, { timeoutMs, fetchFn: options && options.fetchFn })
    }))
  );

  const hit = probes.find((p) => p.res && p.res.ok);
  if (!hit) {
    const primaryRes = probes[0] && probes[0].res;
    return {
      online: false,
      url: primaryUrl,
      browser: null,
      httpStatus: (primaryRes && primaryRes.status) || 0,
      pages: [],
      hasFlowTab: false,
      hasElevenTab: false
    };
  }

  const activeUrl = hit.url;

  let pages = [];
  let hasFlowTab = false;
  let hasElevenTab = false;
  let pagesOnline = true;
  let pagesHttpStatus = hit.res.status || 200;
  if (options && options.includePages) {
    try {
      const listRes = await probeJsonEndpoint(`${activeUrl}/json/list`, {
        timeoutMs: Math.max(timeoutMs, 2000),
        fetchFn: options && options.fetchFn
      });
      if (listRes.ok && Array.isArray(listRes.data)) {
        pages = listRes.data;
        const pageUrls = pages.filter(p => p && p.type === 'page').map(p => p.url || '');
        hasFlowTab = pageUrls.some(u => u.includes('flow.google.com'));
        hasElevenTab = pageUrls.some(u => u.includes('elevenlabs.io'));
      } else {
        pagesOnline = false;
        pagesHttpStatus = (listRes && listRes.status > 0 && (listRes.status < 200 || listRes.status >= 300))
          ? listRes.status
          : 0;
      }
    } catch {
      pagesOnline = false;
      pagesHttpStatus = 0;
    }
  }

  if (pagesOnline && !hasExplicitEnv && config.CDP_URL !== activeUrl) {
    config.CDP_URL = activeUrl;
    config.CDP_RENDER_URL = activeUrl;
    try {
      const parsed = new URL(activeUrl);
      if (parsed.port) {
        const p = parseInt(parsed.port, 10);
        config.CDP_PORT = p;
        config.CDP_RENDER_PORT = p;
      }
    } catch {}
  }

  return {
    online: pagesOnline,
    url: activeUrl,
    browser: pagesOnline ? ((hit.res.data && hit.res.data.Browser) || 'Chrome') : null,
    httpStatus: pagesOnline ? (hit.res.status || 200) : pagesHttpStatus,
    pages,
    hasFlowTab,
    hasElevenTab
  };
}

function parseHardwareFromNvidiaOut(stdout, platform, arch, cpuCores, totalRamGb) {
  let gpu = {
    available: false,
    vendor: 'none',
    name: null,
    vram_mb: 0,
    vram_gb: 0
  };
  if (stdout && stdout.trim()) {
    const firstLine = stdout.trim().split(/\r?\n/)[0] || '';
    const parts = firstLine.split(',').map(s => s.trim());
    const gpuName = parts[0] || 'NVIDIA GPU';
    const vramMb = parseInt(parts[1] || '0', 10) || 0;
    gpu = {
      available: true,
      vendor: 'nvidia',
      name: gpuName,
      vram_mb: vramMb,
      vram_gb: vramMb > 0 ? Math.round((vramMb / 1024) * 10) / 10 : 0
    };
  }
  if (!gpu.available && platform === 'darwin' && arch === 'arm64') {
    gpu = {
      available: true,
      vendor: 'apple',
      name: 'Apple Silicon (MPS / Unified Memory)',
      vram_mb: null,
      vram_gb: totalRamGb
    };
  }
  let tier = 'cpu_only';
  if (gpu.available && gpu.vendor === 'nvidia') {
    if (gpu.vram_gb >= 12) tier = 'gpu_high';
    else if (gpu.vram_gb >= 6) tier = 'gpu_mid';
    else tier = 'gpu_low';
  } else if (gpu.available && gpu.vendor === 'apple') {
    tier = 'apple_silicon';
  }
  return {
    tier,
    cpu_cores: cpuCores,
    total_ram_gb: totalRamGb,
    gpu
  };
}

async function detectHardwareAsync(options = {}) {
  if (options && typeof options.spawnSyncFn === 'function') {
    return detectHardware(options);
  }
  const platform = (options && options.platform) || process.platform;
  const arch = (options && options.arch) || process.arch;
  const cpuCores = Array.isArray(os.cpus()) ? os.cpus().length : 1;
  const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
  if (options && options.skipGpuProbe) {
    return parseHardwareFromNvidiaOut('', platform, arch, cpuCores, totalRamGb);
  }
  const res = await execFileAsync(
    'nvidia-smi',
    ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
    { timeout: 2000 }
  );
  const out = (!res.error && res.status === 0) ? res.stdout : '';
  return parseHardwareFromNvidiaOut(out, platform, arch, cpuCores, totalRamGb);
}

async function detectBinaryVersionAsync(bin, args = ['--version'], options = {}) {
  if (options && typeof options.spawnSyncFn === 'function') {
    return detectBinaryVersion(bin, args, options);
  }
  const timeout = (options && options.timeout) || 2000;
  const res = await execFileAsync(bin, args, { timeout });
  if (!res.error && res.status === 0) {
    const out = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
    return { ok: true, bin: maskPathValue(bin), version: out || 'available' };
  }
  return { ok: false, bin: maskPathValue(bin), version: null };
}

async function detectPythonAndUvAsync(options = {}) {
  if (options && typeof options.spawnSyncFn === 'function') {
    return detectPythonAndUv(options);
  }
  const env = (options && options.env) || process.env;
  const pyBin = config.resolveTtsPython('vieneu', { env });
  const [pyProbe, uvProbe] = await Promise.all([
    detectBinaryVersionAsync(pyBin, ['--version'], options),
    detectBinaryVersionAsync('uv', ['--version'], { ...options, timeout: 1500 })
  ]);
  return {
    ok: pyProbe.ok,
    bin: maskPathValue(pyBin),
    version: pyProbe.version,
    uv: {
      ok: uvProbe.ok,
      version: uvProbe.version
    }
  };
}

/**
 * Batch-probe all local Python TTS engines concurrently (1 Python process per unique pythonBin).
 * Falls back to probeTtsEngineStatus when skipPythonProbe / custom probe hooks are supplied.
 */
async function probeTtsCatalogStatusesAsync(ttsCatalog, options = {}) {
  const env = (options && options.env) || process.env;
  const renderCdpOnline = Boolean(options && options.renderCdpOnline);
  const hasCustomHook = Boolean(
    options && (
      options.skipPythonProbe ||
      typeof options.checkPythonPkg === 'function' ||
      typeof options.spawnSyncFn === 'function'
    )
  );
  if (hasCustomHook) {
    const out = new Map();
    for (const spec of ttsCatalog) {
      out.set(spec.id, probeTtsEngineStatus(spec, { ...options, env, renderCdpOnline }));
    }
    return out;
  }

  const results = new Map();
  const byPyBin = new Map();

  for (const spec of ttsCatalog) {
    if (spec.id === 'none') {
      results.set(spec.id, { status: 'ready', installed: true, python_bin: null });
      continue;
    }
    if (spec.requiresBridge) {
      results.set(spec.id, {
        status: renderCdpOnline ? 'ready' : 'cdp_offline',
        installed: true,
        python_bin: null
      });
      continue;
    }
    const pyBin = config.resolveTtsPython(spec.id, { env });
    if (!spec.implemented) {
      results.set(spec.id, { status: 'planned', installed: false, python_bin: maskPathValue(pyBin) });
      continue;
    }
    if (!spec.import_name) {
      results.set(spec.id, { status: 'ready', installed: true, python_bin: null });
      continue;
    }
    if (!byPyBin.has(pyBin)) byPyBin.set(pyBin, []);
    byPyBin.get(pyBin).push(spec);
  }

  await Promise.all(
    Array.from(byPyBin.entries()).map(async ([pyBin, specs]) => {
      const modSet = new Set();
      for (const spec of specs) {
        if (spec.import_name) modSet.add(spec.import_name);
        for (const alt of (spec.alt_import_names || [])) {
          if (alt) modSet.add(alt);
        }
      }
      const modList = Array.from(modSet);
      const script = `import importlib.util, json; mods = ${JSON.stringify(modList)}; print(json.dumps({m: bool(importlib.util.find_spec(m)) for m in mods}))`;
      const res = await execFileAsync(pyBin, ['-c', script], { timeout: 2500 });
      let foundMap = {};
      if (!res.error && res.status === 0 && res.stdout) {
        try { foundMap = JSON.parse(res.stdout.trim()) || {}; } catch {}
      }
      const maskedPy = maskPathValue(pyBin);
      for (const spec of specs) {
        const imports = [spec.import_name, ...(spec.alt_import_names || [])].filter(Boolean);
        const ok = imports.some(m => Boolean(foundMap[m]));
        results.set(spec.id, {
          status: ok ? 'ready' : 'missing_dep',
          installed: ok,
          python_bin: maskedPy
        });
      }
    })
  );

  return results;
}

async function findBlenderBinaryAsync(previzMod, options = {}) {
  if (options && options.previzModule) {
    try { return previzMod.findBlenderBinary(); } catch { return null; }
  }
  const env = (options && options.env) || process.env;
  const platform = (options && options.platform) || process.platform;
  const candidates = [];
  if (env.BLENDER_BIN && String(env.BLENDER_BIN).trim()) {
    candidates.push(String(env.BLENDER_BIN).trim());
  }
  candidates.push('blender');
  if (platform === 'darwin') {
    candidates.push('/Applications/Blender.app/Contents/MacOS/Blender');
  }
  const blenderRoots = platform === 'win32'
    ? ['C:\\Program Files\\Blender Foundation']
    : ['/mnt/c/Program Files/Blender Foundation'];
  for (const rootDir of blenderRoots) {
    try {
      if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory()) {
        const subdirs = fs.readdirSync(rootDir)
          .filter(d => /^Blender\b/i.test(d))
          .sort((a, b) => {
            const parseV = (s) => {
              const m = String(s || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
              return m ? [parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0, parseInt(m[3], 10) || 0] : [0, 0, 0];
            };
            const va = parseV(a);
            const vb = parseV(b);
            for (let i = 0; i < 3; i++) {
              if (vb[i] !== va[i]) return vb[i] - va[i];
            }
            return 0;
          });
        for (const sub of subdirs) {
          const exe = path.join(rootDir, sub, 'blender.exe');
          if (fs.existsSync(exe)) candidates.push(exe);
        }
      }
    } catch {}
  }

  const unique = Array.from(new Set(candidates.filter(Boolean)));
  const probed = await Promise.all(unique.map(async (binPath) => {
    const res = await execFileAsync(binPath, ['--version'], { timeout: 4000 });
    if (!res.error && res.status === 0) {
      const firstLine = String(res.stdout || '').trim().split(/\r?\n/)[0] || 'Blender';
      return { bin: binPath, version: firstLine, isWinExe: /\.exe$/i.test(binPath) };
    }
    return null;
  }));
  return probed.find(Boolean) || null;
}

async function findFormaRunnerAsync(formaMod, options = {}) {
  if (options && options.formaModule) {
    try { return formaMod.findFormaRunner({ allowNpxFallback: true }); } catch { return null; }
  }
  const env = (options && options.env) || process.env;
  const platform = (options && options.platform) || process.platform;
  if (platform === 'win32') {
    try { return formaMod.findFormaRunner({ allowNpxFallback: true, env, platform }); } catch { return null; }
  }
  const candidates = [];
  if (env.FORMA_BIN && String(env.FORMA_BIN).trim()) {
    candidates.push(String(env.FORMA_BIN).trim());
  }
  candidates.push('forma', 'forma-3d', 'sculta', 'sculta-3d');
  const unique = Array.from(new Set(candidates.filter(Boolean)));

  const [directProbes, npxProbe] = await Promise.all([
    Promise.all(unique.map(async (rawBin) => {
      const res = await execFileAsync(rawBin, ['--version'], { timeout: 3000 });
      if (!res.error && res.status === 0) {
        const version = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
        return { bin: rawBin, prefixArgs: [], version, label: rawBin, isFallback: false };
      }
      return null;
    })),
    execFileAsync('npx', ['--version'], { timeout: 3000 })
  ]);

  const directHit = directProbes.find(Boolean);
  if (directHit) return directHit;
  if (!npxProbe.error && npxProbe.status === 0) {
    return {
      bin: 'npx',
      prefixArgs: ['-y', 'forma-3d'],
      version: 'npx-fallback',
      label: 'npx -y forma-3d',
      isFallback: true
    };
  }
  return null;
}

/**
 * Build complete machine-readable 6-domain capability catalog for `./videogen providers [--json]`.
 * Presents official headless APIs (`gemini`, `gateway`, `open-media`) and `offline` smoke test ahead of optional CDP (`google-flow`).
 */
async function buildProvidersReport(options = {}) {
  const hasExplicitEnv = Boolean(options && options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const cdpEnvOpt = hasExplicitEnv ? { env } : {};
  const providersMod = (options && options.providersModule) || require('./providers');
  const previzMod = (options && options.previzModule) || require('./previz');
  const formaMod = (options && options.formaModule) || require('./forma');
  const cdpMod = (options && options.cdpModule) || require('./cdp');

  const registered = providersMod.listProviders();
  const publishUrl = cdpMod.resolveCdpUrl({ context: 'publish', ...cdpEnvOpt });
  const ttsCatalog = ttsProviders.listTtsProviders({ includePlanned: true, includeNone: true });

  // Run all independent read-only probes concurrently and reuse a single render CDP probe
  const useSharedRenderProbe = !(options && options.providersModule);
  const [
    renderCdpProbe,
    publishProbe,
    hardware,
    ffmpegProbe,
    blender,
    formaRunner,
    ttsProbeMap
  ] = await Promise.all([
    useSharedRenderProbe
      ? discoverRenderCdp({ ...options, hasExplicitEnv, cdpModule: cdpMod, includePages: true })
      : Promise.resolve(null),
    probeCdpEndpoint(publishUrl, options),
    (options && options.hardware) ? Promise.resolve(options.hardware) : detectHardwareAsync(options),
    (options && options.ffmpegProbe) ? Promise.resolve(options.ffmpegProbe) : detectBinaryVersionAsync('ffmpeg', ['-version'], options),
    findBlenderBinaryAsync(previzMod, options),
    findFormaRunnerAsync(formaMod, options),
    probeTtsCatalogStatusesAsync(ttsCatalog, { ...options, env, renderCdpOnline: false })
  ]);

  const health = await providersMod.healthCheck({
    env,
    ...(renderCdpProbe ? { renderCdpProbe } : {})
  });

  const renderUrl = (renderCdpProbe && renderCdpProbe.url) || cdpMod.resolveCdpUrl({ context: 'render', ...cdpEnvOpt });
  const renderCdpOnline = Boolean(
    (renderCdpProbe && renderCdpProbe.online) ||
    (health['google-flow'] && health['google-flow'].ready)
  );
  const publishCdpOnline = Boolean(publishProbe && publishProbe.online);

  // Headless-first ordering: gemini -> gateway -> open-media -> custom headless -> google-flow (optional CDP)
  const orderWeight = (p) => {
    if (p.id === 'gemini') return 10;
    if (p.id === 'gateway') return 20;
    if (p.id === 'open-media') return 25;
    if (!p.requiresBridge) return 30;
    if (p.id === 'google-flow') return 90;
    return 80;
  };
  const orderedRegistered = [...registered].sort((a, b) => orderWeight(a) - orderWeight(b));

  const mapVisualProviderMeta = (p, domain) => {
    const h = health[p.id] || { ready: false, status: 'unconfigured', detail: '' };
    const capsList = Object.entries(p.capabilities || {})
      .filter(([, enabled]) => enabled)
      .map(([k]) => k);

    if (p.id === 'gemini') {
      const status = normalizeProviderHealthStatus('gemini', h, false);
      const isInvalid = status === 'invalid_config';
      return {
        id: 'gemini',
        name: p.name,
        domain,
        capabilities: capsList,
        mode: 'headless-api',
        hardware: 'Cloud API',
        languages: ['multi'],
        license: 'API (Google Gemini)',
        recommended: 'primary',
        status,
        models: domain === 'video'
          ? ['gemini-omni-1.2-flash']
          : (domain === 'image'
            ? ['gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-lite-image']
            : ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon']),
        setup_hint: isInvalid
          ? `Invalid config: ${maskUrlValue(h.detail || 'check GEMINI_API_BASE_URL / GEMINI_API_KEY')}`
          : 'Set GEMINI_API_KEY in .env (headless, zero Chrome).',
        fix_command: status === 'ready'
          ? null
          : (isInvalid ? 'Fix GEMINI_API_BASE_URL / GEMINI_API_KEY in .env' : 'Set GEMINI_API_KEY=<key> in .env'),
        fallback_suggestion: domain === 'video' ? '--visual open-media, --visual gateway, or --visual offline' : '--provider open-media, --provider gateway, or google-flow'
      };
    }

    if (p.id === 'gateway') {
      const status = normalizeProviderHealthStatus('gateway', h, false);
      const isInvalid = status === 'invalid_config';
      return {
        id: 'gateway',
        name: p.name,
        domain,
        capabilities: capsList,
        mode: 'headless-api',
        hardware: 'Cloud or Local HTTP',
        languages: ['multi'],
        license: 'BYO OpenAI-Compatible API',
        recommended: 'secondary',
        status,
        models: domain === 'image'
          ? ['gpt-image-1']
          : (domain === 'llm' ? ['gpt-4o-mini'] : ['<provider-video-model>']),
        setup_hint: isInvalid
          ? `Invalid config: ${maskUrlValue(h.detail || 'check VIDEOGEN_GATEWAY_URL')}`
          : 'Set VIDEOGEN_GATEWAY_URL + VIDEOGEN_GATEWAY_API_KEY in .env.',
        fix_command: status === 'ready'
          ? null
          : (isInvalid
            ? 'Set a valid https:// (or loopback http://127.0.0.1) VIDEOGEN_GATEWAY_URL in .env'
            : 'Set VIDEOGEN_GATEWAY_URL=https://YOUR_GATEWAY_HOST in .env'),
        fallback_suggestion: '--visual open-media, --visual gemini, or --visual offline'
      };
    }

    if (p.id === 'open-media') {
      const status = normalizeProviderHealthStatus('open-media', h, false);
      return {
        id: 'open-media',
        name: p.name,
        domain,
        capabilities: capsList,
        mode: 'headless-api',
        hardware: 'CPU only (0 API key, $0)',
        languages: ['multi'],
        license: 'Public Domain / CC0 / CC-BY',
        recommended: 'zero_cost_stock',
        status,
        models: ['auto', 'nasa', 'wikimedia', 'archive'],
        setup_hint: 'Zero-config keyless open media (NASA / Wikimedia Commons / Internet Archive).',
        fix_command: null,
        fallback_suggestion: domain === 'video' ? '--visual offline or --visual gemini' : '--provider gemini or --provider gateway'
      };
    }

    if (p.id === 'comfyui') {
      const status = normalizeProviderHealthStatus('comfyui', h, false);
      return {
        id: 'comfyui', name: p.name, domain, capabilities: capsList,
        mode: 'headless-api', hardware: 'Local ComfyUI (workflow dependent)',
        languages: ['multi'], license: 'User-installed ComfyUI and models',
        recommended: 'local', status, models: ['workflow'],
        setup_hint: h.detail || 'Start local ComfyUI and configure COMFYUI_WORKFLOW or visuals.comfyui_workflow.',
        fix_command: status === 'ready' ? null : 'Start ComfyUI on loopback and set COMFYUI_URL.',
        fallback_suggestion: 'Use --visual offline for a model-free smoke test.'
      };
    }

    if (p.id === 'google-flow') {
      const status = normalizeProviderHealthStatus('google-flow', h, true);
      return {
        id: 'google-flow',
        name: p.name,
        domain,
        capabilities: capsList,
        mode: 'cdp-browser',
        hardware: 'Optional Chrome CDP',
        languages: ['multi'],
        license: 'User Chrome CDP',
        recommended: 'optional_cdp',
        status,
        models: domain === 'video'
          ? ['omni-1.2', 'omni-1.1-flash', 'veo-3.1']
          : ['nano-banana-3', 'nano-banana-pro', 'nano-banana-2.1', 'nano-banana-2-lite'],
        setup_hint: `Optional CDP (${maskUrlValue(renderUrl)}); only start if opted in.`,
        fix_command: status === 'ready' ? null : './videogen bridge',
        fallback_suggestion: '--visual gemini or --visual gateway'
      };
    }

    // Custom registered provider
    const customStatus = normalizeProviderHealthStatus(p.id, h, p.requiresBridge);
    return {
      id: p.id,
      name: p.name,
      domain,
      capabilities: capsList,
      mode: p.requiresBridge ? 'cdp-browser' : 'headless-api',
      hardware: 'Custom provider',
      languages: ['multi'],
      license: 'Custom',
      recommended: 'custom',
      status: customStatus,
      models: [],
      setup_hint: maskUrlValue(h.detail || 'Custom registered provider'),
      fix_command: null,
      fallback_suggestion: 'Use --visual gemini or --visual offline.'
    };
  };

  const offlineVideoEntry = {
    id: 'offline',
    name: 'Offline FFmpeg Smoke Test',
    domain: 'video',
    capabilities: ['video', 'assemble'],
    mode: 'offline',
    hardware: 'CPU (FFmpeg)',
    languages: ['multi'],
    license: 'Apache-2.0 (Built-in)',
    recommended: 'smoke_test',
    status: ffmpegProbe.ok ? 'ready' : 'missing_dep',
    models: ['hello_world_offline'],
    setup_hint: 'Zero API keys / zero Chrome: examples/storyboards/hello_world_offline.json.',
    fix_command: ffmpegProbe.ok ? null : 'Install ffmpeg',
    fallback_suggestion: null
  };

  const videoProviders = [
    ...orderedRegistered.filter(p => p.capabilities.video && !p.requiresBridge).map(p => mapVisualProviderMeta(p, 'video')),
    offlineVideoEntry,
    ...orderedRegistered.filter(p => p.capabilities.video && p.requiresBridge).map(p => mapVisualProviderMeta(p, 'video'))
  ];

  const imageProviders = orderedRegistered
    .filter(p => p.capabilities.image)
    .map(p => mapVisualProviderMeta(p, 'image'));

  const llmProviders = orderedRegistered
    .filter(p => p.capabilities.llm)
    .map(p => mapVisualProviderMeta(p, 'llm'));

  const ttsList = ttsCatalog.map(spec => {
    const baseProbe = ttsProbeMap.get(spec.id) || probeTtsEngineStatus(spec, { ...options, env, renderCdpOnline });
    const probe = spec.requiresBridge
      ? { ...baseProbe, status: renderCdpOnline ? 'ready' : 'cdp_offline', installed: true }
      : baseProbe;
    const caps = Object.entries(spec.capabilities || {})
      .filter(([, enabled]) => enabled)
      .map(([k]) => k);
    return {
      id: spec.id,
      name: spec.name,
      domain: 'tts',
      capabilities: caps.length > 0 ? caps : ['tts'],
      mode: spec.mode,
      hardware: spec.hardware,
      languages: [...spec.languages],
      license: spec.license,
      recommended: spec.recommended,
      implemented: spec.implemented,
      status: probe.status,
      default_model: spec.default_model || null,
      default_backend: spec.default_backend || null,
      requirements_file: spec.requirements_file,
      python_env_key: spec.python_env_key,
      python_bin: probe.python_bin,
      setup_hint: spec.setup_hint,
      fix_command: probe.status === 'ready' ? null : spec.fix_command,
      fallback_suggestion: spec.fallback_suggestion
    };
  });

  const previz3dProviders = [
    {
      id: 'blender',
      name: 'Blender 4.2+ LTS (3D Previz)',
      domain: 'previz_3d',
      capabilities: ['previz_3d', 'previz_check'],
      mode: hardware.gpu.available ? 'local-gpu' : 'local-cpu',
      hardware: 'CUDA/OPTIX or CPU',
      languages: ['multi'],
      license: 'GPL-3.0',
      recommended: 'optional_3d',
      status: blender ? 'ready' : 'missing_dep',
      version: blender ? blender.version : null,
      setup_hint: 'Optional ./videogen previz (supports CPU-only --check --json geometry QA; set BLENDER_BIN if outside PATH).',
      fix_command: blender ? null : 'Install Blender 4.2+ LTS or set BLENDER_BIN',
      fallback_suggestion: 'Skip 3D previz'
    },
    {
      id: 'forma',
      name: 'Forma 3D (.glb Compiler)',
      domain: 'previz_3d',
      capabilities: ['previz_3d', 'asset3d'],
      mode: 'local-cpu',
      hardware: 'CPU only',
      languages: ['multi'],
      license: 'MIT',
      recommended: 'optional_3d',
      status: (formaRunner && !formaRunner.isFallback) ? 'ready' : 'missing_dep',
      version: formaRunner ? formaRunner.version : null,
      fallback_ready: Boolean(formaRunner && formaRunner.isFallback),
      setup_hint: 'Optional ./videogen asset3d (forma-3d or npx fallback).',
      fix_command: (formaRunner && !formaRunner.isFallback) ? null : 'npm install -g forma-3d',
      fallback_suggestion: 'Use Blender primitives or skip 3D assets'
    }
  ];

  const publishProviders = [
    {
      id: 'stage_only',
      name: 'Local Staging Bundle (--stage-only)',
      domain: 'publish',
      capabilities: ['publish', 'stage_only'],
      mode: 'offline',
      hardware: 'CPU only',
      languages: ['multi'],
      license: 'Apache-2.0 (Built-in)',
      recommended: 'primary',
      status: 'ready',
      setup_hint: 'Default safe export to output/ready_to_publish/<channel>/<id>/.',
      fix_command: null,
      fallback_suggestion: null
    },
    {
      id: 'youtube_cdp',
      name: 'YouTube Studio (Optional CDP)',
      domain: 'publish',
      capabilities: ['publish', 'youtube'],
      mode: 'cdp-browser',
      hardware: `Publish CDP (${maskUrlValue(publishUrl)})`,
      languages: ['multi'],
      license: 'User Chrome CDP',
      recommended: 'optional_cdp',
      status: publishCdpOnline ? 'ready' : 'cdp_offline',
      setup_hint: 'Set YOUTUBE_CHANNELS_JSON + isolated CDP_PUBLISH_* in .env.',
      fix_command: publishCdpOnline ? null : 'Start separate publish Chrome on CDP_PUBLISH_PORT (9224), or pass --stage-only',
      fallback_suggestion: '--stage-only'
    },
    {
      id: 'facebook_cdp',
      name: 'Facebook Reels (Optional CDP)',
      domain: 'publish',
      capabilities: ['publish', 'facebook'],
      mode: 'cdp-browser',
      hardware: `Publish CDP (${maskUrlValue(publishUrl)})`,
      languages: ['multi'],
      license: 'User Chrome CDP',
      recommended: 'optional_cdp',
      status: publishCdpOnline ? 'ready' : 'cdp_offline',
      setup_hint: 'Set FACEBOOK_ASSET_ID/BUSINESS_ID + isolated CDP_PUBLISH_*.',
      fix_command: publishCdpOnline ? null : 'Start separate publish Chrome on CDP_PUBLISH_PORT (9224), or pass --stage-only',
      fallback_suggestion: '--stage-only'
    },
    {
      id: 'tiktok_cdp',
      name: 'TikTok Studio (Optional CDP)',
      domain: 'publish',
      capabilities: ['publish', 'tiktok'],
      mode: 'cdp-browser',
      hardware: `Publish CDP (${maskUrlValue(publishUrl)})`,
      languages: ['multi'],
      license: 'User Chrome CDP',
      recommended: 'optional_cdp',
      status: publishCdpOnline ? 'ready' : 'cdp_offline',
      setup_hint: 'Optional TikTok Studio upload via isolated CDP_PUBLISH_*.',
      fix_command: publishCdpOnline ? null : 'Start separate publish Chrome on CDP_PUBLISH_PORT (9224), or pass --stage-only',
      fallback_suggestion: '--stage-only'
    }
  ];

  const defaultTtsProvider = hasExplicitEnv
    ? (env.TTS_PROVIDER || 'vieneu')
    : (env.TTS_PROVIDER || config.TTS_PROVIDER || 'vieneu');
  const defaults = {
    provider: providersMod.resolveGenerationTarget({}, {}, { modality: 'video' }, env).provider,
    image_model: providersMod.resolveGenerationTarget({}, {}, { modality: 'image' }, env).qualifiedModel,
    video_model: providersMod.resolveGenerationTarget({}, {}, { modality: 'video' }, env).qualifiedModel,
    llm_model: providersMod.resolveGenerationTarget({}, {}, { modality: 'llm' }, env).qualifiedModel,
    tts_provider: String(defaultTtsProvider),
    publish_mode: 'stage_only'
  };

  const readyHeadless = videoProviders.find(
    p => p.mode === 'headless-api' && p.status === 'ready' && (p.id === 'gemini' || p.id === 'gateway')
  );
  const openMediaReady = videoProviders.some(p => p.id === 'open-media' && p.status === 'ready');
  const nextStep = readyHeadless
    ? `./videogen init --slug starter_ep --lang en --visual ${readyHeadless.id} --tts none --aspect 9:16 --json`
    : (openMediaReady
      ? './videogen init --slug hello_starter --lang en --visual open-media --tts none --aspect 16:9 --json'
      : './videogen init --slug hello_starter --lang en --visual offline --tts none --aspect 16:9 --json');

  const domains = {
    video: videoProviders,
    image: imageProviders,
    llm: llmProviders,
    tts: ttsList,
    previz_3d: previz3dProviders,
    publish: publishProviders
  };

  return {
    ok: true,
    code: 'PROVIDERS_OK',
    defaults,
    hardware,
    domains,
    next_step: nextStep
  };
}

module.exports = {
  TTS_ENGINE_CATALOG,
  getTtsEngineSpec,
  isLoopbackHost,
  maskHostBare,
  maskPathValue,
  maskUrlValue,
  normalizeProviderHealthStatus,
  detectPlatformInfo,
  detectHardware,
  detectHardwareAsync,
  detectBinaryVersion,
  detectBinaryVersionAsync,
  detectPythonAndUv,
  detectPythonAndUvAsync,
  checkPythonPackage,
  probeTtsEngineStatus,
  probeTtsCatalogStatusesAsync,
  probeJsonEndpoint,
  probeCdpEndpoint,
  discoverRenderCdp,
  findBlenderBinaryAsync,
  findFormaRunnerAsync,
  execFileAsync,
  buildProvidersReport
};

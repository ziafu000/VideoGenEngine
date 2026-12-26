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
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('./config');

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
 * Canonical TTS engine catalog covering currently implemented adapters and upcoming PR-2/PR-3 opt-in engines.
 */
const TTS_ENGINE_CATALOG = Object.freeze([
  {
    id: 'vieneu',
    name: 'VieNeu-TTS v3 Turbo (48 kHz)',
    mode: 'local-gpu',
    hardware: 'CUDA GPU recommended (CPU ok)',
    languages: ['vi', 'en'],
    license: 'Apache-2.0',
    recommended: 'primary_vi',
    implemented: true,
    import_name: 'vieneu_tts',
    alt_import_names: ['vieneu'],
    python_env_key: 'VIENEU_PYTHON',
    requirements_file: 'requirements/vieneu.txt',
    setup_hint: 'Opt-in: pip install -r requirements/vieneu.txt; set VIENEU_PYTHON or VIDEOGEN_TTS_PYTHON.',
    fix_command: 'pip install -r requirements/vieneu.txt',
    fallback_suggestion: '--tts none (silent-cinema) or --tts elevenlabs (optional CDP)'
  },
  {
    id: 'f5-tts',
    name: 'F5-TTS (Zero-Shot Clone)',
    mode: 'local-gpu',
    hardware: 'CUDA >=6 GB VRAM (CPU slower)',
    languages: ['en', 'zh'],
    license: 'MIT',
    recommended: 'primary_en_clone',
    implemented: true,
    import_name: 'f5_tts',
    alt_import_names: [],
    python_env_key: 'F5_PYTHON',
    requirements_file: 'requirements/f5-tts.txt',
    setup_hint: 'Opt-in: pip install -r requirements/f5-tts.txt; set F5_PYTHON, F5_REF_AUDIO, F5_REF_TEXT.',
    fix_command: 'pip install -r requirements/f5-tts.txt',
    fallback_suggestion: '--tts vieneu or --tts none (silent-cinema, zero Python deps)'
  },
  {
    id: 'chatterbox',
    name: 'Chatterbox TTS',
    mode: 'local-gpu',
    hardware: 'CUDA >=4 GB VRAM (CPU ok)',
    languages: ['en', 'multi'],
    license: 'MIT',
    recommended: 'planned_en_multi',
    implemented: false,
    import_name: 'chatterbox',
    alt_import_names: [],
    python_env_key: 'CHATTERBOX_PYTHON',
    requirements_file: 'requirements/chatterbox.txt',
    setup_hint: 'Upcoming opt-in adapter (not yet runnable; deps reserved in requirements/chatterbox.txt, CHATTERBOX_PYTHON).',
    fix_command: 'Switch voice.provider to "vieneu" or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts f5-tts, --tts vieneu, or --tts none'
  },
  {
    id: 'omnivoice',
    name: 'OmniVoice (600+ Languages)',
    mode: 'local-gpu',
    hardware: 'CUDA >=6 GB VRAM',
    languages: ['multi'],
    license: 'Apache-2.0',
    recommended: 'planned_multilingual',
    implemented: false,
    import_name: 'omnivoice',
    alt_import_names: [],
    python_env_key: 'OMNIVOICE_PYTHON',
    requirements_file: 'requirements/omnivoice.txt',
    setup_hint: 'Upcoming opt-in adapter (not yet runnable; deps reserved in requirements/omnivoice.txt, OMNIVOICE_PYTHON).',
    fix_command: 'Switch voice.provider to "vieneu" or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts vieneu, --tts f5-tts, or --tts none'
  },
  {
    id: 'qwen3-tts',
    name: 'Qwen3-TTS (Voice Design)',
    mode: 'local-gpu',
    hardware: 'CUDA >=8 GB VRAM',
    languages: ['multi'],
    license: 'Apache-2.0',
    recommended: 'planned_voice_design',
    implemented: false,
    import_name: 'qwen_tts',
    alt_import_names: [],
    python_env_key: 'QWEN3_TTS_PYTHON',
    requirements_file: 'requirements/qwen3-tts.txt',
    setup_hint: 'Upcoming opt-in adapter (not yet runnable; deps reserved in requirements/qwen3-tts.txt, QWEN3_TTS_PYTHON).',
    fix_command: 'Switch voice.provider to "vieneu" or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts f5-tts, --tts vieneu, or --tts none'
  },
  {
    id: 'kokoro',
    name: 'Kokoro-82M (Lightweight CPU/GPU)',
    mode: 'local-cpu',
    hardware: 'CPU-friendly (optional CUDA)',
    languages: ['en', 'multi'],
    license: 'Apache-2.0',
    recommended: 'planned_cpu_lightweight',
    implemented: false,
    import_name: 'kokoro',
    alt_import_names: [],
    python_env_key: 'KOKORO_PYTHON',
    requirements_file: 'requirements/kokoro.txt',
    setup_hint: 'Upcoming native CPU adapter (not yet runnable; runtime currently aliases to f5-tts; deps reserved in requirements/kokoro.txt).',
    fix_command: 'Switch voice.provider to "vieneu" or "f5-tts", or set "tts": false',
    fallback_suggestion: '--tts f5-tts, --tts vieneu, or --tts none'
  },
  {
    id: 'elevenlabs',
    name: 'ElevenLabs (Optional CDP)',
    mode: 'cdp-browser',
    hardware: 'Browser CDP',
    languages: ['multi'],
    license: 'Commercial (CDP)',
    recommended: 'optional_cdp',
    implemented: true,
    import_name: null,
    alt_import_names: [],
    python_env_key: null,
    requirements_file: null,
    setup_hint: 'Optional Chrome CDP tab (elevenlabs.io) via ./videogen bridge.',
    fix_command: './videogen bridge',
    fallback_suggestion: '--tts vieneu, --tts f5-tts, or --tts none'
  },
  {
    id: 'none',
    name: 'Silent-Cinema (No TTS)',
    mode: 'offline',
    hardware: 'CPU only',
    languages: ['multi'],
    license: 'MIT (Built-in)',
    recommended: 'smoke_test',
    implemented: true,
    import_name: null,
    alt_import_names: [],
    python_env_key: null,
    requirements_file: null,
    setup_hint: 'Set "tts": false or "mode": "cinema_silent".',
    fix_command: null,
    fallback_suggestion: null
  }
]);

function getTtsEngineSpec(providerId) {
  const norm = String(providerId || '').trim().toLowerCase();
  const aliasMap = { f5: 'f5-tts', f5tts: 'f5-tts' };
  const canonical = aliasMap[norm] || norm;
  return TTS_ENGINE_CATALOG.find(item => item.id === canonical) || null;
}

function probeTtsEngineStatus(spec, options = {}) {
  const env = (options && options.env) || process.env;
  if (spec.id === 'none') {
    return { status: 'ready', installed: true, python_bin: null };
  }
  if (spec.id === 'elevenlabs') {
    const renderOnline = Boolean(options && options.renderCdpOnline);
    return {
      status: renderOnline ? 'ready' : 'cdp_offline',
      installed: true,
      python_bin: null
    };
  }
  const pyBin = config.resolveTtsPython(spec.id, { env });
  if (!spec.implemented) {
    return {
      status: 'planned',
      installed: false,
      python_bin: maskPathValue(pyBin)
    };
  }
  if (options && options.skipPythonProbe) {
    return {
      status: 'missing_dep',
      installed: false,
      python_bin: maskPathValue(pyBin)
    };
  }
  const importsToTry = [spec.import_name, ...(spec.alt_import_names || [])].filter(Boolean);
  let found = false;
  for (const mod of importsToTry) {
    if (checkPythonPackage(pyBin, mod, options)) {
      found = true;
      break;
    }
  }
  return {
    status: found ? 'ready' : 'missing_dep',
    installed: found,
    python_bin: maskPathValue(pyBin)
  };
}

async function probeCdpEndpoint(url, options = {}) {
  if (options && typeof options.probeCdpFn === 'function') {
    return await options.probeCdpFn(url);
  }
  try {
    const res = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = await res.json();
      return { online: true, browser: data.Browser || 'Chrome', status: 'ready' };
    }
    return { online: false, browser: null, status: 'cdp_offline', httpStatus: res.status };
  } catch {
    return { online: false, browser: null, status: 'cdp_offline' };
  }
}

/**
 * Build complete machine-readable 6-domain capability catalog for `./videogen providers [--json]`.
 * Presents official headless APIs (`gemini`, `gateway`) and `offline` smoke test ahead of optional CDP (`google-flow`).
 */
async function buildProvidersReport(options = {}) {
  const hasExplicitEnv = Boolean(options && options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const cdpEnvOpt = hasExplicitEnv ? { env } : {};
  const providersMod = (options && options.providersModule) || require('./providers');
  const previzMod = (options && options.previzModule) || require('./previz');
  const formaMod = (options && options.formaModule) || require('./forma');
  const cdpMod = (options && options.cdpModule) || require('./cdp');

  if (!hasExplicitEnv && !(options && options.providersModule)) {
    try {
      const bridgeMod = require('./bridge');
      await bridgeMod.isBridgeRunning({ context: 'render' });
    } catch {}
  }

  const registered = providersMod.listProviders();
  const health = await providersMod.healthCheck({ env });
  const hardware = (options && options.hardware) || detectHardware(options);
  const ffmpegProbe = (options && options.ffmpegProbe) || detectBinaryVersion('ffmpeg', ['-version'], options);

  const renderUrl = cdpMod.resolveCdpUrl({ context: 'render', ...cdpEnvOpt });
  const publishUrl = cdpMod.resolveCdpUrl({ context: 'publish', ...cdpEnvOpt });
  const renderCdpOnline = Boolean(health['google-flow'] && health['google-flow'].ready);
  const publishProbe = await probeCdpEndpoint(publishUrl, options);
  const publishCdpOnline = Boolean(publishProbe && publishProbe.online);

  const blender = (() => {
    try { return previzMod.findBlenderBinary(); } catch { return null; }
  })();
  const formaRunner = (() => {
    try { return formaMod.findFormaRunner({ allowNpxFallback: true }); } catch { return null; }
  })();

  // Headless-first ordering: gemini -> gateway -> custom headless -> google-flow (optional CDP)
  const orderWeight = (p) => {
    if (p.id === 'gemini') return 10;
    if (p.id === 'gateway') return 20;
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
        fallback_suggestion: domain === 'video' ? '--visual gateway or --visual offline' : '--provider gateway or google-flow'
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
        fallback_suggestion: '--visual gemini or --visual offline'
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
    license: 'MIT (Built-in)',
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

  const ttsProviders = TTS_ENGINE_CATALOG.map(spec => {
    const probe = probeTtsEngineStatus(spec, { ...options, env, renderCdpOnline });
    return {
      id: spec.id,
      name: spec.name,
      domain: 'tts',
      capabilities: ['tts'],
      mode: spec.mode,
      hardware: spec.hardware,
      languages: [...spec.languages],
      license: spec.license,
      recommended: spec.recommended,
      implemented: spec.implemented,
      status: probe.status,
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
      capabilities: ['previz_3d'],
      mode: hardware.gpu.available ? 'local-gpu' : 'local-cpu',
      hardware: 'CUDA/OPTIX or CPU',
      languages: ['multi'],
      license: 'GPL-3.0',
      recommended: 'optional_3d',
      status: blender ? 'ready' : 'missing_dep',
      version: blender ? blender.version : null,
      setup_hint: 'Optional ./videogen previz (set BLENDER_BIN if outside PATH).',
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
      license: 'MIT (Built-in)',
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
  const nextStep = readyHeadless
    ? `./videogen init --slug starter_ep --lang en --visual ${readyHeadless.id} --tts none --aspect 9:16 --json`
    : './videogen init --slug hello_starter --lang en --visual offline --tts none --aspect 16:9 --json';

  const domains = {
    video: videoProviders,
    image: imageProviders,
    llm: llmProviders,
    tts: ttsProviders,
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
  detectBinaryVersion,
  detectPythonAndUv,
  checkPythonPackage,
  probeTtsEngineStatus,
  probeCdpEndpoint,
  buildProvidersReport
};

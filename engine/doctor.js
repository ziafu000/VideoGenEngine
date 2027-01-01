const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const capabilities = require('./capabilities');
const { maskUrlValue, maskPathValue } = capabilities;
const { verifyCdpIsolation, resolveCdpUrl } = require('./cdp');

/**
 * Collect structured, Zero-Leak-masked health, hardware, provider, CDP, and security diagnostics.
 * Parallelizes independent read-only probes with Promise.all() and reuses a single render/publish
 * CDP probe result per run.
 */
async function collectDoctorReport(options = {}) {
  const silent = Boolean(options && (options.silent || options.json));
  const log = silent ? () => {} : (msg) => console.log(msg);
  const hasExplicitEnv = Boolean(options && options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const cdpEnvOpt = hasExplicitEnv ? { env } : {};
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;

  log(`\n============================================================`);
  log(`  VIDEOGEN ENGINE — SYSTEM HEALTH & SECURITY PREFLIGHT`);
  log(`============================================================\n`);

  let allOk = true;
  const checks = [];
  const addCheck = (id, ok, status, message, fixCommand = null, fallbackSuggestion = null) => {
    checks.push({
      id,
      ok: Boolean(ok),
      status,
      message: redactDoctorText(message),
      fix_command: fixCommand,
      fallback_suggestion: fallbackSuggestion
    });
  };

  // Launch all independent read-only probes concurrently
  const publishUrl = resolveCdpUrl({ context: 'publish', ...cdpEnvOpt });
  const previzMod = (options && options.previzModule) || require('./previz');
  const formaMod = (options && options.formaModule) || require('./forma');

  const [
    ffmpegProbe,
    ffprobeProbe,
    hardware,
    pythonInfo,
    renderCdpProbe,
    publishProbe,
    blenderBin,
    formaRunner,
    secDetail,
    quotaProbeRes
  ] = await Promise.all([
    capabilities.detectBinaryVersionAsync('ffmpeg', ['-version'], { timeout: lifecycle.getFfprobeTimeoutMs() }),
    capabilities.detectBinaryVersionAsync('ffprobe', ['-version'], { timeout: lifecycle.getFfprobeTimeoutMs() }),
    (options && options.hardware) ? Promise.resolve(options.hardware) : capabilities.detectHardwareAsync(options),
    (options && options.pythonInfo) ? Promise.resolve(options.pythonInfo) : capabilities.detectPythonAndUvAsync({ ...options, env }),
    capabilities.discoverRenderCdp({ ...options, hasExplicitEnv, includePages: true, timeoutMs: 1500 }),
    capabilities.probeCdpEndpoint(publishUrl, { ...options, timeoutMs: 1500 }),
    capabilities.findBlenderBinaryAsync(previzMod, options),
    capabilities.findFormaRunnerAsync(formaMod, options),
    runSecurityChecks(projectDir, { silent: true, returnDetails: true }),
    silent
      ? Promise.resolve(null)
      : capabilities.execFileAsync('quota-axi', ['--provider', 'elevenlabs', '--json'], { timeout: 3000 })
  ]);

  // 1. Node.js Version Check
  const nodeVer = process.version;
  const major = parseInt(nodeVer.slice(1).split('.')[0], 10);
  const nodeOk = major >= 20;
  if (nodeOk) {
    log(`  [✓] Node.js Runtime: ${nodeVer} (Supported >= 20.0.0)`);
  } else {
    log(`  [✗] Node.js Runtime: ${nodeVer} (Requires >= 20.0.0)`);
    allOk = false;
  }
  addCheck(
    'node',
    nodeOk,
    nodeOk ? 'ready' : 'missing_dep',
    `Node.js ${nodeVer} (requires >= 20.0.0)`,
    nodeOk ? null : 'Install Node.js v20+ (v22/v24 recommended)',
    null
  );

  // 2. FFmpeg & FFprobe Check
  const ffmpegOk = Boolean(ffmpegProbe && ffmpegProbe.ok);
  const ffmpegVer = ffmpegOk ? String(ffmpegProbe.version || '').split(' Copyright')[0] : null;
  if (ffmpegOk) {
    log(`  [✓] FFmpeg: ${ffmpegVer}`);
  } else {
    log(`  [✗] FFmpeg: 'ffmpeg' executable not found on PATH.`);
    allOk = false;
  }
  addCheck(
    'ffmpeg',
    ffmpegOk,
    ffmpegOk ? 'ready' : 'missing_dep',
    ffmpegOk ? `FFmpeg ready (${ffmpegVer})` : 'ffmpeg executable not found on PATH',
    ffmpegOk ? null : 'Install ffmpeg (Linux: sudo apt-get install -y ffmpeg | macOS: brew install ffmpeg | Windows: winget install Gyan.FFmpeg)',
    null
  );

  const ffprobeOk = Boolean(ffprobeProbe && ffprobeProbe.ok);
  const ffprobeVer = ffprobeOk ? String(ffprobeProbe.version || '').split(' Copyright')[0] : null;
  if (ffprobeOk) {
    log(`  [✓] FFprobe: ${ffprobeVer}`);
  } else {
    log(`  [✗] FFprobe: 'ffprobe' executable not found on PATH.`);
    allOk = false;
  }
  addCheck(
    'ffprobe',
    ffprobeOk,
    ffprobeOk ? 'ready' : 'missing_dep',
    ffprobeOk ? `FFprobe ready (${ffprobeVer})` : 'ffprobe executable not found on PATH',
    ffprobeOk ? null : 'Install ffprobe (bundled with ffmpeg)',
    null
  );

  // 3. Environment, Hardware & Python/uv Detection
  const platformInfo = capabilities.detectPlatformInfo();
  const envExists = fs.existsSync(path.join(projectDir, '.env'));
  const envExampleExists = fs.existsSync(path.join(projectDir, '.env.example')) ||
    fs.existsSync(path.join(config.PACKAGE_DIR, '.env.example'));

  log(`  [✓] Platform: ${platformInfo.label}`);
  const hwDesc = hardware.gpu.available
    ? `${hardware.tier} (${hardware.gpu.name}${hardware.gpu.vram_gb ? `, ${hardware.gpu.vram_gb} GB` : ''}, ${hardware.cpu_cores} cores, ${hardware.total_ram_gb} GB RAM)`
    : `${hardware.tier} (${hardware.cpu_cores} CPU cores, ${hardware.total_ram_gb} GB RAM)`;
  log(`  [✓] Hardware: ${hwDesc}`);
  log(`  [${pythonInfo.ok ? '✓' : 'i'}] Python (Optional Local TTS): ${pythonInfo.ok ? `${pythonInfo.version} (${pythonInfo.bin})` : 'Not found on PATH (optional — only needed for local Python TTS)'}`);
  if (pythonInfo.uv.ok) {
    log(`  [✓] uv Package Manager: ${pythonInfo.uv.version}`);
  }
  log(`  [${envExists ? '✓' : 'i'}] Environment File (.env): ${envExists ? 'Present (gitignored)' : 'Not created yet (run ./videogen init or cp .env.example .env)'}`);
  log(`  [✓] OS / Windows User: ${config.WIN_USER ? '<configured> (Auto-detected)' : 'Unset'}`);
  log(`  [✓] Host IP (CDP Target): ${maskHostValue(config.WIN_HOST)}`);

  addCheck(
    'hardware',
    true,
    'ready',
    `Hardware tier: ${hwDesc}`,
    null,
    hardware.gpu.available ? null : 'CPU-only detected: prefer headless API (gemini/gateway), --visual open-media, and --tts kokoro (0-VRAM CPU), --tts vieneu (ONNX CPU), or --tts none (silent-cinema).'
  );
  addCheck(
    'python',
    true,
    pythonInfo.ok ? 'ready' : 'missing_dep',
    pythonInfo.ok ? `Python ready (${pythonInfo.version})` : 'Python not found (optional for local TTS)',
    pythonInfo.ok ? null : 'Install Python 3.10+ only if using local neural TTS (requirements/<engine>.txt)',
    'Use --tts none for zero-Python silent-cinema mode.'
  );
  addCheck(
    'env_file',
    true,
    envExists ? 'ready' : 'missing_env',
    envExists ? '.env file present' : '.env file not created yet',
    envExists ? null : './videogen init --slug starter --json',
    'Run offline smoke test without .env: examples/storyboards/hello_world_offline.json'
  );

  if (config.shouldSyncDownloads({ env })) {
    const maskedDlDir = maskPathValue(config.WIN_DOWNLOADS_DIR);
    log(`  [✓] Downloads Sync: Enabled (${maskedDlDir})`);
    if (fs.existsSync(config.WIN_DOWNLOADS_DIR)) {
      log(`      └─ Status: Exists and accessible`);
    } else {
      log(`      └─ [!] Warning: Downloads directory does not exist (${maskedDlDir})`);
    }
  } else {
    log(`  [i] Downloads Sync: Disabled (default; set VIDEOGEN_SYNC_DOWNLOADS=1 to enable)`);
  }

  // 4. PowerShell / OS Shell Check
  if (process.platform === 'darwin') {
    log(`  [✓] System Shell: ${maskPathValue(process.env.SHELL || '/bin/zsh')}`);
  } else {
    const psCmd = config.getPowerShellCmd();
    log(`  [✓] Shell / PowerShell Executable: ${psCmd}`);
  }

  // 5. Headless Providers & Offline Smoke Test (Primary) + Optional CDP Bridges (reusing single probe)
  const providerHealth = await checkOptionalProviders({ silent, env, renderCdpProbe });
  const geminiReady = Boolean(providerHealth.gemini && providerHealth.gemini.ready);
  const gatewayReady = Boolean(providerHealth.gateway && providerHealth.gateway.ready);
  const flowReady = Boolean(providerHealth['google-flow'] && providerHealth['google-flow'].ready);
  const geminiStatus = capabilities.normalizeProviderHealthStatus('gemini', providerHealth.gemini, false);
  const gatewayStatus = capabilities.normalizeProviderHealthStatus('gateway', providerHealth.gateway, false);

  log(`  [✓] Offline Smoke Test: examples/storyboards/hello_world_offline.json (zero API keys, zero Chrome)`);

  addCheck(
    'provider_gemini',
    true,
    geminiStatus,
    providerHealth.gemini ? providerHealth.gemini.detail : 'Optional headless Gemini API',
    geminiStatus === 'ready'
      ? null
      : (geminiStatus === 'invalid_config'
        ? 'Fix GEMINI_API_BASE_URL / GEMINI_API_KEY in .env'
        : 'Set GEMINI_API_KEY=<your_key> in .env'),
    'Use --visual open-media ($0 keyless stock), --visual gateway, or --visual offline (examples/storyboards/hello_world_offline.json).'
  );
  addCheck(
    'provider_gateway',
    true,
    gatewayStatus,
    providerHealth.gateway ? providerHealth.gateway.detail : 'Optional HTTP AI gateway',
    gatewayStatus === 'ready'
      ? null
      : (gatewayStatus === 'invalid_config'
        ? 'Set a valid https:// (or loopback http://127.0.0.1) VIDEOGEN_GATEWAY_URL in .env'
        : 'Set VIDEOGEN_GATEWAY_URL=https://YOUR_GATEWAY_HOST in .env'),
    'Use --visual open-media ($0 keyless stock), --visual gemini, or --visual offline.'
  );

  // 5b. Optional Chrome DevTools Protocol Bridges (reusing the single concurrent render/publish probes)
  const renderOnline = Boolean(renderCdpProbe && renderCdpProbe.online);
  const renderBrowser = (renderCdpProbe && renderCdpProbe.browser) || null;
  const renderPages = (renderCdpProbe && Array.isArray(renderCdpProbe.pages)) ? renderCdpProbe.pages : [];
  const hasFlowTab = Boolean(renderCdpProbe && renderCdpProbe.hasFlowTab);
  const hasElevenTab = Boolean(renderCdpProbe && renderCdpProbe.hasElevenTab);
  const renderUrl = (renderCdpProbe && renderCdpProbe.url) || resolveCdpUrl({ context: 'render', ...cdpEnvOpt });

  if (renderOnline) {
    log(`  [✓] CDP Render Bridge (Optional, ${maskUrlValue(renderUrl)}): ONLINE (${renderBrowser})`);
    log(`  [${hasFlowTab ? '✓' : 'i'}] Google Flow Tab (Optional CDP): ${hasFlowTab ? 'Open' : 'Not open (auto-opened when needed)'}`);
    log(`  [${hasElevenTab ? '✓' : 'i'}] ElevenLabs Tab (Optional CDP): ${hasElevenTab ? 'Open' : 'Not open (auto-opened when needed)'}`);
  } else if (renderCdpProbe && renderCdpProbe.httpStatus > 0) {
    log(`  [i] CDP Render Bridge (Optional, ${maskUrlValue(renderUrl)}): HTTP status ${renderCdpProbe.httpStatus}`);
  } else {
    log(`  [i] CDP Render Bridge (Optional, ${maskUrlValue(renderUrl)}): OFFLINE (not required for headless gemini/gateway/open-media or offline mode)`);
    log(`      └─ Hint: Only run './videogen bridge' if you opt into Google Flow or ElevenLabs CDP`);
  }

  const publishOnline = Boolean(publishProbe && publishProbe.online);
  const publishBrowser = (publishProbe && publishProbe.browser) || null;
  if (publishOnline) {
    log(`  [✓] CDP Publish Bridge (Optional, ${maskUrlValue(publishUrl)}): ONLINE (${publishBrowser})`);
  } else if (publishProbe && publishProbe.httpStatus > 0) {
    log(`  [i] CDP Publish Bridge (Optional, ${maskUrlValue(publishUrl)}): HTTP status ${publishProbe.httpStatus}`);
  } else {
    log(`  [i] CDP Publish Bridge (Optional, ${maskUrlValue(publishUrl)}): OFFLINE (default --stage-only requires no Chrome; start separate publish Chrome only for live CDP uploads)`);
  }

  addCheck(
    'cdp_render',
    true,
    renderOnline ? 'ready' : 'cdp_offline',
    renderOnline
      ? `Optional CDP Render Bridge online (${maskUrlValue(renderUrl)})`
      : `Optional CDP Render Bridge offline (${maskUrlValue(renderUrl)})`,
    renderOnline ? null : './videogen bridge',
    'Prefer headless --visual gemini / --visual gateway / --visual open-media or --visual offline to avoid Chrome CDP.'
  );
  addCheck(
    'cdp_publish',
    true,
    publishOnline ? 'ready' : 'cdp_offline',
    publishOnline
      ? `Optional CDP Publish Bridge online (${maskUrlValue(publishUrl)})`
      : `Optional CDP Publish Bridge offline (${maskUrlValue(publishUrl)})`,
    publishOnline ? null : 'Start separate publish Chrome on CDP_PUBLISH_PORT (default 9224) only for live CDP uploads',
    'Use --stage-only (default) to export output/ready_to_publish/<channel>/<id>/ without Chrome.'
  );

  // 5c. Fail-Closed CDP Render vs. Publish Context Isolation Preflight
  const cdpIso = await checkCdpIsolation({
    silent,
    ...cdpEnvOpt,
    checkRenderTargets: renderOnline,
    listRenderPages: renderOnline ? async () => renderPages : undefined
  });
  if (!cdpIso.ok) {
    allOk = false;
  }
  addCheck(
    'cdp_isolation',
    cdpIso.ok,
    cdpIso.ok ? 'ready' : 'error',
    cdpIso.ok
      ? `CDP Render/Publish contexts isolated (render=${maskUrlValue(cdpIso.render.url)}, publish=${maskUrlValue(cdpIso.publish.url)})`
      : `CDP context isolation failed: ${cdpIso.violations.map(v => v.code).join(', ')}`,
    cdpIso.ok ? null : 'Configure distinct CDP_RENDER_* and CDP_PUBLISH_* ports, profiles, and user-data-dirs in .env',
    'Use --stage-only to bypass CDP publishing.'
  );

  // 5d. Flow Anti-Ban Pacing & Circuit Breaker Guardrails
  const flowGuard = checkFlowGuardrails({ silent, env });

  // 7. TypeSafe Jev AI Key Check
  const tsKey = env.TYPESAFE_API_KEY;
  if (tsKey && tsKey.trim().length > 0) {
    const masked = maskSecretValue(tsKey);
    log(`  [✓] TypeSafe AI Key (Jev Decider): Configured (${masked})`);
  } else {
    log(`  [i] TypeSafe AI Key: Not configured (using heuristic DOM fallback)`);
  }

  // 8. Quota Preflight Audit (quota-axi) — skipped silently if not installed
  if (!silent) {
    if (quotaProbeRes && quotaProbeRes.stdout) {
      try {
        const data = JSON.parse(quotaProbeRes.stdout);
        const p = data.providers?.find(item => item.provider === 'elevenlabs');
        if (p) {
          if (p.notSetUp || p.state?.status === 'auth_required') {
            log(`  [i] Quota Preflight (ElevenLabs via quota-axi): CLI API key not configured`);
            log(`      └─ Mode: Use local VieNeu / F5-TTS or optional ElevenLabs CDP session`);
          } else {
            const avail = p.quotaSemantics?.effectiveAvailability?.[0];
            const win = p.windows?.[0];
            const pct = avail?.effectivePercentRemaining ?? win?.percentRemaining ?? null;
            const resetsAt = win?.resetsAt || 'N/A';
            if (pct !== null && pct <= 0) {
              log(`  [!] Quota Preflight (ElevenLabs): Quota exhausted (0%)! Resets at: ${resetsAt}`);
              log(`      └─ Hint: Switch voice.provider to "f5-tts" or "vieneu"`);
            } else if (pct !== null) {
              log(`  [✓] Quota Preflight (ElevenLabs): ~${pct}% quota remaining (Resets: ${resetsAt})`);
            } else {
              log(`  [✓] Quota Preflight (ElevenLabs): Status ${p.state?.status || 'Active'}`);
            }
          }
        } else {
          log(`  [i] Quota Preflight: ElevenLabs not listed in quota-axi`);
        }
      } catch {
        log(`  [i] Quota Preflight: Could not parse JSON output from quota-axi`);
      }
    } else {
      log(`  [i] Quota Preflight: quota-axi not installed (preflight skipped)`);
    }
  }

  // 9. Optional 3D Base Reference Engine Capabilities (reusing concurrent probe results)
  const cap3d = { blender: blenderBin, forma: formaRunner };
  if (cap3d.blender) {
    log(`  [✓] Blender 3D Previz: ${cap3d.blender.version} (${maskPathValue(cap3d.blender.bin)})`);
  } else {
    log(`  [i] Blender 3D Previz: Not installed (optional — install Blender 4.2+ LTS for ./videogen previz)`);
  }
  if (cap3d.forma && !cap3d.forma.isFallback) {
    log(`  [✓] Forma 3D Engine: ${cap3d.forma.version} (${maskPathValue(cap3d.forma.label)})`);
  } else if (cap3d.forma && cap3d.forma.isFallback) {
    log(`  [i] Forma 3D Engine: Not installed globally — fallback ready (${maskPathValue(cap3d.forma.label)})`);
  } else {
    log(`  [i] Forma 3D Engine: Not installed (optional — run npm install -g forma-3d for ./videogen asset3d)`);
  }

  addCheck(
    'blender',
    true,
    cap3d.blender ? 'ready' : 'missing_dep',
    cap3d.blender ? `Blender ready (${cap3d.blender.version})` : 'Blender not installed (optional 3D previz)',
    cap3d.blender ? null : 'Install Blender 4.2+ LTS or set BLENDER_BIN in .env',
    'Skip 3D previz and render directly with text/image prompts.'
  );
  addCheck(
    'forma',
    true,
    (cap3d.forma && !cap3d.forma.isFallback) ? 'ready' : 'missing_dep',
    cap3d.forma
      ? (cap3d.forma.isFallback ? `Forma 3D fallback ready (${cap3d.forma.label})` : `Forma 3D ready (${cap3d.forma.version})`)
      : 'Forma 3D not installed (optional parametric 3D assets)',
    (cap3d.forma && !cap3d.forma.isFallback) ? null : 'npm install -g forma-3d',
    'Use built-in Blender primitives or skip 3D assets.'
  );

  // 10. Open-Source IP Security & Gitignore Hygiene (reusing concurrent probe result)
  if (!silent && Array.isArray(secDetail.logs)) {
    for (const line of secDetail.logs) log(line);
  }
  if (!secDetail.ok) {
    allOk = false;
  }
  let zeroLeakMsg;
  if (secDetail.mode === 'workspace') {
    zeroLeakMsg = secDetail.ok
      ? 'Standalone workspace mode (non-git directory; git hook & tracked-file scan skipped)'
      : `Workspace security check failed (${secDetail.issues.length} issue(s))`;
  } else if (secDetail.mode === 'external_git') {
    zeroLeakMsg = secDetail.ok
      ? 'External git workspace mode (.env tracked-file scan clean; VideoGenEngine repo hook check skipped)'
      : `External git workspace security check failed (${secDetail.issues.length} issue(s))`;
  } else {
    zeroLeakMsg = secDetail.ok
      ? 'Zero-Leak audit and pre-commit hook active and clean'
      : `Zero-Leak audit failed (${secDetail.issues.length} issue(s))`;
  }
  const zeroLeakFix = secDetail.ok
    ? null
    : (secDetail.mode === 'external_git'
      ? 'Untrack any secret .env* files (git rm --cached <file>) and ensure git is accessible'
      : 'Run npm run prepare and remove any tracked private files/secrets before committing');
  addCheck(
    'zero_leak',
    secDetail.ok,
    secDetail.ok ? 'ready' : 'error',
    zeroLeakMsg,
    zeroLeakFix,
    null
  );

  log(`\n============================================================`);
  if (allOk) {
    log(`  ✓ SYSTEM HEALTH & ZERO-LEAK PREFLIGHT PASSED!`);
  } else {
    log(`  ✗ RESOLVE THE ERRORS ABOVE BEFORE CONTINUING.`);
  }
  log(`============================================================\n`);

  const nextStep = !allOk
    ? 'Resolve the failing check(s) in checks[] where ok === false, then re-run ./videogen doctor --json'
    : './videogen providers --json';

  const maskedProviders = {};
  for (const [pid, h] of Object.entries(providerHealth || {})) {
    maskedProviders[pid] = {
      id: pid,
      configured: Boolean(h.configured),
      ready: Boolean(h.ready),
      status: capabilities.normalizeProviderHealthStatus(pid, h, pid === 'google-flow'),
      detail: redactDoctorText(h.detail || '')
    };
  }

  return {
    ok: allOk,
    code: allOk ? 'DOCTOR_OK' : 'DOCTOR_FAILED',
    platform: platformInfo,
    node: { ok: nodeOk, version: nodeVer, major, required: '>=20.0.0' },
    ffmpeg: { ok: ffmpegOk, version: ffmpegVer },
    ffprobe: { ok: ffprobeOk, version: ffprobeVer },
    hardware,
    python: pythonInfo,
    blender: {
      ok: Boolean(cap3d.blender),
      version: cap3d.blender ? cap3d.blender.version : null,
      bin: cap3d.blender ? maskPathValue(cap3d.blender.bin) : null
    },
    forma: {
      ok: Boolean(cap3d.forma && !cap3d.forma.isFallback),
      version: cap3d.forma ? cap3d.forma.version : null,
      label: cap3d.forma ? maskPathValue(cap3d.forma.label) : null,
      fallback: Boolean(cap3d.forma && cap3d.forma.isFallback)
    },
    env_file: {
      exists: envExists,
      example_exists: envExampleExists
    },
    providers: maskedProviders,
    cdp: {
      render: {
        online: renderOnline,
        url: maskUrlValue(renderUrl),
        status: renderOnline ? 'ready' : 'cdp_offline',
        browser: renderBrowser,
        flow_tab: hasFlowTab,
        elevenlabs_tab: hasElevenTab
      },
      publish: {
        online: publishOnline,
        url: maskUrlValue(publishUrl),
        status: publishOnline ? 'ready' : 'cdp_offline',
        browser: publishBrowser
      },
      isolation: {
        ok: cdpIso.ok,
        violations: (cdpIso.violations || []).map(v => ({
          code: v.code,
          message: redactDoctorText(v.message)
        }))
      },
      flow_guardrails: {
        ok: flowGuard.ok,
        jitter_min_ms: flowGuard.minMs,
        jitter_max_ms: flowGuard.maxMs,
        circuit_breaker_threshold: flowGuard.threshold
      }
    },
    zero_leak: {
      ok: secDetail.ok,
      mode: secDetail.mode || 'git',
      hook_active: secDetail.hook_active,
      leaks_count: secDetail.leaks_count,
      issues: secDetail.issues
    },
    checks,
    next_step: nextStep,
    _meta: {
      headless_ready: geminiReady || gatewayReady,
      flow_ready: flowReady
    }
  };
}

async function runDoctor(options = {}) {
  const report = await collectDoctorReport(options);
  if (options && options.json) {
    const { _meta, ...publicReport } = report;
    process.stdout.write(JSON.stringify(publicReport) + '\n');
  }
  return report.ok;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskSecretValue(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function maskHostValue(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) return 'Unset';
  if (capabilities.isLoopbackHost(host)) {
    return `${host} (loopback)`;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (ipv4Match) {
    return `${ipv4Match[1]}.${ipv4Match[2]}.*.* (redacted)`;
  }
  return '<configured>';
}

function redactDoctorText(rawText) {
  const str = String(rawText || '');
  if (!str) return str;
  const maskedUrls = str.replace(/https?:\/\/[^\s),"'`]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      const isHttp = parsed.protocol === 'http:';
      const isIpHost = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname) || parsed.hostname.includes(':');
      if (isHttp || isIpHost) {
        return maskUrlValue(match);
      }
      return match;
    } catch {
      return maskUrlValue(match);
    }
  });
  return maskPathValue(maskedUrls);
}

function ciWord(word) {
  return String(word).replace(/[a-zA-Z]/g, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
}

function buildProviderApiAssignRegex() {
  const placeholder = [
    '\\$\\{[^}]+\\}',
    '<[^>]+>',
    `${ciWord('your')}[-_a-zA-Z0-9]*`,
    `${ciWord('example')}[-_a-zA-Z0-9]*`,
    `${ciWord('sample')}[-_a-zA-Z0-9]*`,
    `${ciWord('placeholder')}[-_a-zA-Z0-9]*`,
    ciWord('changeme'),
    `${ciWord('replace')}[-_]?${ciWord('me')}`,
    ciWord('redacted'),
    ciWord('none'),
    ciWord('null'),
    ciWord('undefined'),
    ciWord('false'),
    ciWord('true'),
    `${ciWord('process')}\\.${ciWord('env')}\\.[a-zA-Z0-9_]+`,
    `${ciWord('env')}\\.[a-zA-Z0-9_]+`,
    `${ciWord('os')}\\.${ciWord('environ')}[^\\s"'#,;]*`
  ].join('|');

  const keyExpr = '(?:^|[^A-Z0-9_])(?:GEMINI_API_KEY|GOOGLE_API_KEY|ELEVENLABS_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)["\']?[ \\t]*[:=][ \\t]*';
  const dqVal = `"(?!(?:${placeholder})(?:"|$))[A-Za-z0-9._\\/+=-]{6,}(?:"|$)`;
  const sqVal = `'(?!(?:${placeholder})(?:'|$))[A-Za-z0-9._\\/+=-]{6,}(?:'|$)`;
  const unqVal = `(?![ \\t"'#,;])(?!(?:${placeholder})(?:$|[\\s"'#,;]))[A-Za-z0-9._\\/+=-]{6,}(?:$|[\\s"'#,;])`;
  return new RegExp(`${keyExpr}(?:${dqVal}|${sqVal}|${unqVal})`, 'm');
}

const BINARY_EXTENSIONS = new Set([
  '.mp4', '.mov', '.mkv', '.avi', '.webm', '.gif', '.webp',
  '.png', '.jpg', '.jpeg', '.ico', '.bmp', '.tif', '.tiff',
  '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac',
  '.glb', '.gltf', '.blend', '.fbx', '.obj',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.sqlite', '.db'
]);

function isBinaryFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const probe = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    return probe.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function isBlockedEnvFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const base = path.posix.basename(norm);
  const isEnv = base === '.env' || base.startsWith('.env.') || base.endsWith('.env');
  return isEnv && base !== '.env.example';
}

function isBlockedPrivateDirPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.posix.basename(norm) === '.gitkeep') return false;
  return /^(?:assets|audio|output|renders|storyboards|scripts|backup)\//.test(norm);
}

function isBlockedPrivateCreatorFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const base = path.posix.basename(norm);
  if (base === 'voice_profiles.json' || base === 'voice_profiles.local.json') {
    return true;
  }
  if (/^local_.*\.(?:js|py)$/i.test(base)) {
    return true;
  }
  return false;
}

/**
 * Build Zero-Leak regex patterns using structural rules and optional custom tokens from local .env.
 * Strictly contains zero hardcoded private channel/personal identifiers in tracked code.
 */
function buildLeakPatterns(projectDir = config.PROJECT_DIR) {
  const patterns = [
    {
      name: 'YouTube Channel ID',
      regex: /(?:^|[^a-zA-Z0-9_-])UC[a-zA-Z0-9_-]{22}(?:$|[^a-zA-Z0-9_-])/i
    },
    {
      name: 'API Key / Secret Token Pattern',
      regex: /(?:^|[^a-zA-Z0-9_-])(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-proj-[a-zA-Z0-9_-]{20,}|sk-or-v1-[a-f0-9]{32,}|sk-[a-zA-Z0-9]{20,}|vck_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16})(?:$|[^a-zA-Z0-9_-])/
    },
    {
      name: 'Google OAuth Token',
      regex: /(?:^|[^a-zA-Z0-9_-])(?:ya29\.[0-9A-Za-z._-]+|1\/\/[0-9A-Za-z._-]{10,})(?:$|[^a-zA-Z0-9_-])/
    },
    {
      name: 'Browser Session Cookie',
      regex: /(?:^|[^A-Za-z0-9_])(?:[S]APISID=|__[S]ecure-3PSID=)|(?:^|[^A-Za-z0-9_-])[Cc]ookie:[ \t]*[^\r\n]*SID=/
    },
    {
      name: 'Provider API Key Assignment',
      regex: buildProviderApiAssignRegex()
    },
    {
      name: 'Private Key Block (PEM)',
      regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
    },
    {
      name: 'Private Local Home Path',
      regex: /(?:^|[^a-zA-Z0-9_.:-])(?:\/home\/|\/Users\/|\/mnt\/[a-zA-Z]\/Users\/|[a-zA-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))(?!(?:your[_a-z0-9-]*|user|username|example|sample|demo|test|testuser|synthetic|alice|bob|placeholder|default|public|guest|runner|runneradmin)(?:$|[^a-zA-Z0-9._-]))[a-zA-Z0-9._-]+/i
    }
  ];

  const customTokens = new Set();
  const isPlaceholderToken = (tok) => /^YOUR_[A-Z0-9_]+$/i.test(tok) || /^your[-_]/i.test(tok) || /^(?:example|sample|placeholder)$/i.test(tok) || /^\$\{[^}]+\}$/.test(tok) || /^<[^>]+>$/.test(tok);
  const isGenericCdpProfileToken = (tok) => (
    /^(?:default|guest|system|profile(?:\s+\d+)?|person(?:\s+\d+)?|render|publish|render[-_ ]?profile|publish[-_ ]?profile|automation(?:[-_ ]?profile)?|your[_a-z0-9-]*|example.*|sample.*|placeholder.*|test.*|demo.*)$/i.test(tok)
  );
  const isGenericCdpPathToken = (tok) => (
    tok.length < 6 ||
    /^\/path\/to\//i.test(tok) ||
    /^(?:\$env:LOCALAPPDATA|%LOCALAPPDATA%)[\\/]+Google[\\/]+Chrome[\\/]+(?:DailyData|User Data)$/i.test(tok) ||
    /^(?:chrome-(?:render|publish)-user-data|YOUR_[A-Z0-9_]+|example|sample|placeholder)$/i.test(tok)
  );
  const stripOuterQuotes = (raw) => {
    const t = String(raw || '').trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
    }
    return t;
  };
  const addSingleToken = (raw, minLen = 3) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= minLen && !isPlaceholderToken(tok)) {
      customTokens.add(tok);
    }
  };
  const addCdpProfileToken = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= 4 && !isPlaceholderToken(tok) && !isGenericCdpProfileToken(tok)) {
      customTokens.add(tok);
    }
  };
  const addCdpPathToken = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= 6 && !isPlaceholderToken(tok) && !isGenericCdpPathToken(tok)) {
      customTokens.add(tok);
    }
  };
  const addTokensFromList = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = stripOuterQuotes(raw);
    for (const part of cleaned.split(/[|,]/)) {
      const tok = part.trim();
      if (tok && tok.length >= 3 && !isPlaceholderToken(tok)) {
        customTokens.add(tok);
      }
    }
  };
  const addTokensFromChannelsJson = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    try {
      const parsed = JSON.parse(stripOuterQuotes(raw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [alias, chId] of Object.entries(parsed)) {
          addSingleToken(alias, 4);
          if (typeof chId === 'string') addSingleToken(chId, 4);
        }
      }
    } catch {}
  };

  const singleSecretEnvKeys = [
    'YOUTUBE_CHANNEL_ID',
    'VIDEOGEN_GATEWAY_API_KEY',
    'TYPESAFE_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'ELEVENLABS_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'FACEBOOK_ASSET_ID',
    'FACEBOOK_BUSINESS_ID'
  ];

  addTokensFromList(process.env.ZERO_LEAK_BLOCKLIST);
  addTokensFromList(process.env.PRIVATE_BLOCKLIST);
  addTokensFromList(process.env.LEAK_BLOCKLIST);
  addTokensFromChannelsJson(process.env.YOUTUBE_CHANNELS_JSON);
  for (const key of singleSecretEnvKeys) {
    addSingleToken(process.env[key]);
  }
  addCdpProfileToken(process.env.CDP_RENDER_PROFILE);
  addCdpProfileToken(process.env.CDP_PUBLISH_PROFILE);
  addCdpProfileToken(process.env.CHROME_PROFILE_DIR);
  addCdpPathToken(process.env.CDP_RENDER_USER_DATA_DIR);
  addCdpPathToken(process.env.CDP_PUBLISH_USER_DATA_DIR);
  addCdpPathToken(process.env.CHROME_USER_DATA_DIR);

  const singleSecretKeySet = new Set(singleSecretEnvKeys);

  // Also parse local .env directly if present in projectDir
  const envFile = path.join(projectDir, '.env');
  if (fs.existsSync(envFile)) {
    try {
      const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const parsed = config.parseEnvLine(line);
        if (!parsed) continue;
        const { key, value: val } = parsed;
        if (key === 'YOUTUBE_CHANNELS_JSON') {
          addTokensFromChannelsJson(val);
        } else if (key === 'ZERO_LEAK_BLOCKLIST' || key === 'PRIVATE_BLOCKLIST' || key === 'LEAK_BLOCKLIST') {
          addTokensFromList(val);
        } else if (singleSecretKeySet.has(key)) {
          addSingleToken(val);
        } else if (
          key === 'CDP_RENDER_PROFILE' ||
          key === 'CDP_PUBLISH_PROFILE' ||
          key === 'CHROME_PROFILE_DIR'
        ) {
          addCdpProfileToken(val);
        } else if (
          key === 'CDP_RENDER_USER_DATA_DIR' ||
          key === 'CDP_PUBLISH_USER_DATA_DIR' ||
          key === 'CHROME_USER_DATA_DIR'
        ) {
          addCdpPathToken(val);
        }
      }
    } catch {}
  }

  if (customTokens.size > 0) {
    const joined = Array.from(customTokens).map(escapeRegex).join('|');
    patterns.push({
      name: 'Custom Private Token (.env Blocklist)',
      regex: new RegExp(`(?:^|[^a-zA-Z0-9_])(?:${joined})(?:$|[^a-zA-Z0-9_])`, 'i')
    });
  }

  return patterns;
}

function hasAncestorDotGit(startDir) {
  let dir = path.resolve(startDir);
  try {
    dir = fs.realpathSync(dir);
  } catch {}
  while (true) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

async function runSecurityChecks(projectDir = config.PROJECT_DIR, options = {}) {
  const silent = Boolean(options && options.silent);
  const returnDetails = Boolean(options && options.returnDetails);
  const logs = [];
  const log = (msg) => {
    logs.push(msg);
    if (!silent) console.log(msg);
  };
  let secOk = true;
  let hookActive = false;
  let mode = 'git';
  const issues = [];
  let leaksCount = 0;

  log(`\n--- OPEN-SOURCE SECURITY & ZERO-LEAK AUDIT ---`);
  try {
    const hookFile = path.join(projectDir, '.githooks', 'pre-commit');
    const hasDotGit = hasAncestorDotGit(projectDir);
    const hasGitDirEnv = Boolean(process.env.GIT_DIR && String(process.env.GIT_DIR).trim());
    const isVideoGenCheckout = (
      path.resolve(projectDir) === path.resolve(config.PACKAGE_DIR) ||
      fs.existsSync(hookFile) ||
      fs.existsSync(path.join(projectDir, 'engine', 'doctor.js'))
    );

    const gitProbe = await capabilities.execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: projectDir,
      timeout: lifecycle.getFfprobeTimeoutMs(),
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' }
    });
    const inGitWorkTree = !gitProbe.error && gitProbe.status === 0 && gitProbe.stdout.trim() === 'true';

    if (!inGitWorkTree) {
      const stderr = String(gitProbe.stderr || '');
      const isGitMissing = Boolean(gitProbe.error && gitProbe.error.code === 'ENOENT');
      const notAGitRepo =
        !hasDotGit &&
        !hasGitDirEnv &&
        !isVideoGenCheckout &&
        (
          isGitMissing ||
          (!(gitProbe.error && gitProbe.error.killed) && gitProbe.status === 128 && /not a git repository/i.test(stderr))
        );

      if (notAGitRepo) {
        mode = 'workspace';
        log(`  [i] Workspace Mode (non-git directory): Git pre-commit hook & tracked-file scan skipped (safe for standalone npx workspaces)`);
        if (returnDetails) {
          return { ok: true, mode, hook_active: false, leaks_count: 0, issues: [], logs };
        }
        return true;
      }

      const reason = (
        stderr ||
        (gitProbe.error && gitProbe.error.message) ||
        (gitProbe.status === 0 && gitProbe.stdout.trim() === 'false'
          ? 'Not inside a Git work tree'
          : `git rev-parse exited with status ${gitProbe.status}`)
      ).trim();
      throw new Error(reason);
    }

    if (!isVideoGenCheckout) {
      mode = 'external_git';
      const lsRes = await capabilities.execFileAsync('git', ['ls-files'], {
        cwd: projectDir,
        timeout: lifecycle.getFfprobeTimeoutMs()
      });
      if (lsRes.error || lsRes.status !== 0) {
        throw new Error((lsRes.stderr || (lsRes.error && lsRes.error.message) || 'git ls-files failed').trim());
      }
      const tracked = lsRes.stdout.split('\n').map(f => f.trim()).filter(Boolean);
      const envTracked = tracked.filter(isBlockedEnvFile);
      if (envTracked.length > 0) {
        log(`  [✗] SECURITY ERROR: Secret env files are tracked by Git: ${envTracked.join(', ')}`);
        issues.push(`Secret env files tracked by Git: ${envTracked.join(', ')}`);
        secOk = false;
      } else {
        log(`  [i] Workspace Mode (external git repository): .env secrets clean; VideoGenEngine repo hook check skipped`);
      }
      if (returnDetails) {
        return { ok: secOk, mode, hook_active: false, leaks_count: 0, issues, logs };
      }
      return secOk;
    }

    // 10a. Check and enforce git core.hooksPath (.githooks/pre-commit)
    let hooksPath = '';
    const hooksProbe = await capabilities.execFileAsync('git', ['config', '--local', '--get', 'core.hooksPath'], {
      cwd: projectDir,
      timeout: lifecycle.getFfprobeTimeoutMs()
    });
    if (!hooksProbe.error && hooksProbe.status === 0) {
      hooksPath = hooksProbe.stdout.trim();
    }

    if (hooksPath !== '.githooks') {
      await capabilities.execFileAsync('git', ['config', '--local', 'core.hooksPath', '.githooks'], {
        cwd: projectDir,
        timeout: lifecycle.getFfprobeTimeoutMs()
      });
      const recheck = await capabilities.execFileAsync('git', ['config', '--local', '--get', 'core.hooksPath'], {
        cwd: projectDir,
        timeout: lifecycle.getFfprobeTimeoutMs()
      });
      if (!recheck.error && recheck.status === 0) {
        hooksPath = recheck.stdout.trim();
      }
    }

    if (fs.existsSync(hookFile)) {
      try {
        const modeBits = fs.statSync(hookFile).mode;
        if ((modeBits & 0o111) === 0) {
          fs.chmodSync(hookFile, 0o755);
        }
      } catch {}
    }

    const hookExecOk = fs.existsSync(hookFile) && ((fs.statSync(hookFile).mode & 0o111) !== 0);
    hookActive = hooksPath === '.githooks' && hookExecOk;
    if (hookActive) {
      log(`  [✓] Git Pre-Commit Hook (core.hooksPath): Active (.githooks/pre-commit)`);
    } else {
      log(`  [✗] SECURITY ERROR: Git Pre-Commit Hook is not active (core.hooksPath=${hooksPath || 'unset'})`);
      issues.push(`Git Pre-Commit Hook is not active (core.hooksPath=${hooksPath || 'unset'})`);
      secOk = false;
    }

    const lsRes = await capabilities.execFileAsync('git', ['ls-files'], {
      cwd: projectDir,
      timeout: lifecycle.getFfprobeTimeoutMs()
    });
    if (lsRes.error || lsRes.status !== 0) {
      throw new Error((lsRes.stderr || (lsRes.error && lsRes.error.message) || 'git ls-files failed').trim());
    }
    const trackedFiles = lsRes.stdout
      .split('\n')
      .map(f => f.trim())
      .filter(Boolean);

    const envTracked = trackedFiles.filter(isBlockedEnvFile);
    if (envTracked.length === 0) {
      log(`  [✓] Environment Secrets (.env*): Protected (not tracked in Git)`);
    } else {
      log(`  [✗] SECURITY ERROR: Secret env files are tracked by Git: ${envTracked.join(', ')}`);
      issues.push(`Secret env files tracked by Git: ${envTracked.join(', ')}`);
      secOk = false;
    }

    const sbTracked = trackedFiles.filter(f => isBlockedPrivateDirPath(f) && f.replace(/\\/g, '/').startsWith('storyboards/'));
    if (sbTracked.length === 0) {
      log(`  [✓] Private Storyboards (storyboards/*): Isolated (not tracked in Git)`);
    } else {
      log(`  [✗] SECURITY ERROR: Private storyboard files are tracked by Git: ${sbTracked.join(', ')}`);
      issues.push(`Private storyboard files tracked by Git: ${sbTracked.join(', ')}`);
      secOk = false;
    }

    const privateAssetsTracked = trackedFiles.filter(f =>
      (isBlockedPrivateDirPath(f) && !f.replace(/\\/g, '/').startsWith('storyboards/')) ||
      isBlockedPrivateCreatorFile(f)
    );
    if (privateAssetsTracked.length === 0) {
      log(`  [✓] Private Workspaces & Creator Files (assets/*, audio/*, output/*, renders/*, scripts/*, backup/*, voice_profiles*.json, local_*.{js,py}): Clean`);
    } else {
      log(`  [✗] SECURITY ERROR: Private workspace/creator files are tracked by Git: ${privateAssetsTracked.slice(0, 5).join(', ')}${privateAssetsTracked.length > 5 ? '...' : ''}`);
      issues.push(`Private workspace/creator files tracked by Git: ${privateAssetsTracked.slice(0, 5).join(', ')}`);
      secOk = false;
    }

    // Automated Regex Scan for Private Identifiers / IP Leaks (includes .env.example; skips binary files)
    const leakPatterns = buildLeakPatterns(projectDir);

    const foundLeaks = [];
    for (const file of trackedFiles) {
      if (!file || file === 'engine/doctor.js' || file === '.githooks/pre-commit') continue;
      const fullPath = path.join(projectDir, file);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        if (isBinaryFile(fullPath)) continue;
        const content = fs.readFileSync(fullPath, 'utf8');
        for (const lp of leakPatterns) {
          if (lp.regex.test(content)) {
            foundLeaks.push({ file, type: lp.name });
          }
        }
      }
    }

    leaksCount = foundLeaks.length;
    if (foundLeaks.length === 0) {
      log(`  [✓] Zero-Leak Audit: Clean (no channel IDs, API keys, or private paths found)`);
    } else {
      log(`  [✗] SECURITY ERROR: Sensitive data detected in tracked files:`);
      for (const l of foundLeaks) {
        log(`      └─ File: ${l.file} (Type: ${l.type})`);
        issues.push(`${l.file} (${l.type})`);
      }
      secOk = false;
    }
  } catch (err) {
    log(`  [✗] Could not verify Git security status: ${err.message}`);
    issues.push(`Git security check error: ${redactDoctorText(err.message)}`);
    secOk = false;
  }

  if (returnDetails) {
    return {
      ok: secOk,
      mode,
      hook_active: hookActive,
      leaks_count: leaksCount,
      issues,
      logs
    };
  }
  return secOk;
}

function checkOptional3DCapabilities(options = {}) {
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  let blender = null;
  let formaRunner = null;

  try {
    const previz = options.previzModule || require('./previz');
    blender = previz.findBlenderBinary();
  } catch {}

  if (blender) {
    log(`  [✓] Blender 3D Previz: ${blender.version} (${maskPathValue(blender.bin)})`);
  } else {
    log(`  [i] Blender 3D Previz: Not installed (optional — install Blender 4.2+ LTS for ./videogen previz)`);
  }

  try {
    const forma = options.formaModule || require('./forma');
    formaRunner = forma.findFormaRunner({ allowNpxFallback: true });
  } catch {}

  if (formaRunner && !formaRunner.isFallback) {
    log(`  [✓] Forma 3D Engine: ${formaRunner.version} (${maskPathValue(formaRunner.label)})`);
  } else if (formaRunner && formaRunner.isFallback) {
    log(`  [i] Forma 3D Engine: Not installed globally — fallback ready (${maskPathValue(formaRunner.label)})`);
  } else {
    log(`  [i] Forma 3D Engine: Not installed (optional — run npm install -g forma-3d for ./videogen asset3d)`);
  }

  return { blender, forma: formaRunner };
}

async function checkOptionalProviders(options = {}) {
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  let health = {};
  try {
    const providers = options.providersModule || require('./providers');
    health = await providers.healthCheck({
      env: options.env || process.env,
      ...(options.renderCdpProbe ? { renderCdpProbe: options.renderCdpProbe } : {})
    });
    const geminiH = health.gemini;
    if (geminiH) {
      if (geminiH.configured && geminiH.ready) {
        log(`  [✓] Provider gemini (Headless API): ${redactDoctorText(geminiH.detail)}`);
      } else if (geminiH.configured && !geminiH.ready) {
        log(`  [!] Provider gemini (Headless API): Invalid configuration (${redactDoctorText(geminiH.detail)})`);
      } else {
        log(`  [i] Provider gemini (Headless API): Not configured (optional — set GEMINI_API_KEY in .env for Gemini Omni 1.2 Flash / Nano Banana 3 / Helium)`);
      }
    }
    const gwH = health.gateway;
    if (gwH) {
      if (gwH.configured && gwH.ready) {
        log(`  [✓] Provider gateway (Headless HTTP): ${redactDoctorText(gwH.detail)}`);
      } else if (gwH.configured && !gwH.ready) {
        log(`  [!] Provider gateway (Headless HTTP): Invalid configuration (${redactDoctorText(gwH.detail)})`);
      } else {
        log(`  [i] Provider gateway (Headless HTTP): Not configured (optional — set VIDEOGEN_GATEWAY_URL in .env for LiteLLM / Vercel AI Gateway / OpenRouter)`);
      }
    }
    const omH = health['open-media'];
    if (omH) {
      log(`  [✓] Provider open-media (Keyless Stock): ${redactDoctorText(omH.detail)}`);
    }
    const comfyH = health['comfyui'];
    if (comfyH) {
      log(`  [${comfyH.ready ? '✓' : 'i'}] Provider comfyui (Local): ${redactDoctorText(comfyH.detail)}`);
    }
    const flowH = health['google-flow'];
    if (flowH) {
      const icon = flowH.ready ? '✓' : 'i';
      log(`  [${icon}] Provider google-flow (Optional CDP): ${redactDoctorText(flowH.detail)}`);
    }
  } catch (err) {
    log(`  [i] Providers check skipped: ${err.message}`);
  }
  return health;
}

async function checkCdpIsolation(options = {}) {
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  const result = await verifyCdpIsolation(options);
  if (result.ok) {
    log(`  [✓] CDP Context Isolation: Isolated (render=${maskUrlValue(result.render.url)}, publish=${maskUrlValue(result.publish.url)})`);
  } else {
    log(`  [✗] CDP Context Isolation: FAILED`);
    for (const v of result.violations) {
      log(`      └─ [${v.code}] ${redactDoctorText(v.message)}`);
    }
    log(`      └─ Hint: Configure distinct CDP_RENDER_* and CDP_PUBLISH_* ports, profiles, and user-data-dirs in .env`);
  }
  return result;
}

function checkFlowGuardrails(options = {}) {
  const env = (options && options.env) || process.env;
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  const warnings = [];

  const rawMin = env.FLOW_JITTER_MIN_MS;
  const rawMax = env.FLOW_JITTER_MAX_MS;
  const rawThreshold = env.FLOW_CIRCUIT_BREAKER_THRESHOLD;

  const isNonNegIntStr = (v) => /^\d+$/.test(String(v).trim());
  const isPosIntStr = (v) => /^\d+$/.test(String(v).trim()) && parseInt(String(v).trim(), 10) >= 1;

  if (rawMin !== undefined && String(rawMin).trim() !== '' && !isNonNegIntStr(rawMin)) {
    warnings.push(`FLOW_JITTER_MIN_MS="${rawMin}" is not a non-negative integer; using default ${config.DEFAULT_FLOW_JITTER_MIN_MS}ms`);
  }
  if (rawMax !== undefined && String(rawMax).trim() !== '' && !isNonNegIntStr(rawMax)) {
    warnings.push(`FLOW_JITTER_MAX_MS="${rawMax}" is not a non-negative integer; using default ${config.DEFAULT_FLOW_JITTER_MAX_MS}ms`);
  }
  if (
    rawMin !== undefined && String(rawMin).trim() !== '' && isNonNegIntStr(rawMin) &&
    rawMax !== undefined && String(rawMax).trim() !== '' && isNonNegIntStr(rawMax) &&
    parseInt(String(rawMin).trim(), 10) > parseInt(String(rawMax).trim(), 10)
  ) {
    warnings.push(`FLOW_JITTER_MIN_MS (${rawMin}) exceeds FLOW_JITTER_MAX_MS (${rawMax}); bounds will be auto-swapped`);
  }
  if (rawThreshold !== undefined && String(rawThreshold).trim() !== '' && !isPosIntStr(rawThreshold)) {
    warnings.push(`FLOW_CIRCUIT_BREAKER_THRESHOLD="${rawThreshold}" must be a positive integer >= 1; using default ${config.DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD}`);
  }

  const { minMs, maxMs } = config.getFlowJitterConfig({ env });
  const threshold = config.getFlowCircuitBreakerThreshold({ env });

  if (warnings.length === 0) {
    log(`  [✓] Flow Anti-Ban Guardrails: Jitter ${minMs}-${maxMs}ms | Circuit Breaker threshold=${threshold} (fail-closed)`);
  } else {
    log(`  [!] Flow Anti-Ban Guardrails: Effective Jitter ${minMs}-${maxMs}ms | Circuit Breaker threshold=${threshold}`);
    for (const w of warnings) {
      log(`      └─ Warning: ${w}`);
    }
  }

  return {
    ok: warnings.length === 0,
    warnings,
    minMs,
    maxMs,
    threshold
  };
}

module.exports = {
  runDoctor,
  collectDoctorReport,
  runSecurityChecks,
  checkCdpIsolation,
  checkFlowGuardrails,
  buildLeakPatterns,
  escapeRegex,
  maskSecretValue,
  maskHostValue,
  maskUrlValue,
  maskPathValue,
  redactDoctorText,
  isBinaryFile,
  isBlockedEnvFile,
  isBlockedPrivateDirPath,
  isBlockedPrivateCreatorFile,
  BINARY_EXTENSIONS,
  checkOptional3DCapabilities,
  checkOptionalProviders
};



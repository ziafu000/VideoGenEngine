'use strict';

/**
 * engine/plan.js: Zero-Side-Effect Production Preflight & Execution Planner (`./videogen plan`).
 *
 * Runs schema/linter validation first, resolves the 5-level provider/model override chain
 * (CLI > Shot > Storyboard > .env > Default), estimates billable remote API calls against
 * `--max-paid-calls` / `VIDEOGEN_MAX_PAID_CALLS`, computes runtime/narration/3D/publish scope,
 * checks required env vars and optional Python packages read-only (bounded timeout), and
 * outputs exact fix_command, lighter CPU fallback_suggestion, and next_step before spending
 * API quota or render time.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const providers = require('./providers');
const { lintStoryboard, extractShotNarration, countWords } = require('./storyboard_validator');
const capabilities = require('./capabilities');
const ttsProviders = require('./tts_providers');

const ALLOWED_PLAN_PLATFORMS = Object.freeze(['youtube', 'facebook', 'tiktok', 'both', 'all', 'stage_only']);

function getDisplayPath(filePath, projectDir = config.PROJECT_DIR) {
  if (!filePath) return '<storyboard.json>';
  const rel = path.relative(projectDir, path.resolve(filePath)).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  return filePath;
}

/**
 * Build a zero-side-effect execution plan for a storyboard object or file path.
 */
async function planStoryboard(input, options = {}) {
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
  const hasExplicitEnv = Boolean(options && options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const providersMod = (options && options.providersModule) || providers;
  const cliOpts = {
    provider: options.provider || null,
    model: options.model || null,
    imageModel: options.imageModel || null
  };

  let sb = null;
  let sbPath = options.storyboardPath || null;

  if (typeof input === 'string') {
    const resolved = config.resolveStoryboardFile(input, projectDir);
    if (!resolved) {
      return {
        ok: false,
        code: 'FILE_NOT_FOUND',
        storyboard: input,
        readiness: 'validation_failed',
        validation: {
          ok: false,
          valid: false,
          errors: [{
            code: 'FILE_NOT_FOUND',
            severity: 'error',
            path: '/',
            message: `Storyboard file not found: "${input}"`,
            fix_hint: `Check the path or scaffold one via: ./videogen init --slug starter --json`
          }],
          warnings: []
        },
        fix_command: './videogen init --slug starter --json',
        fix_commands: ['./videogen init --slug starter --json'],
        fallback_suggestion: 'Run the offline smoke test: examples/storyboards/hello_world_offline.json',
        next_step: './videogen init --slug starter --json'
      };
    }
    sbPath = resolved;
    try {
      sb = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch (err) {
      return {
        ok: false,
        code: 'INVALID_JSON',
        storyboard: getDisplayPath(resolved, projectDir),
        readiness: 'validation_failed',
        validation: {
          ok: false,
          valid: false,
          errors: [{
            code: 'INVALID_JSON',
            severity: 'error',
            path: '/',
            message: `Invalid JSON syntax: ${err.message}`,
            fix_hint: 'Fix the JSON syntax error in the storyboard file.'
          }],
          warnings: []
        },
        fix_command: null,
        fix_commands: [],
        fallback_suggestion: null,
        next_step: `Fix JSON syntax in ${getDisplayPath(resolved, projectDir)}, then re-run ./videogen validate ${getDisplayPath(resolved, projectDir)} --json`
      };
    }
  } else {
    sb = input;
  }

  const displaySb = getDisplayPath(sbPath, projectDir);

  // Step 1: Run zero-side-effect validator & linter first
  const validation = lintStoryboard(sb, {
    allowPlaceholders: Boolean(options.allowPlaceholders),
    projectDir,
    storyboardPath: sbPath,
    env,
    checkAssets: options.checkAssets !== undefined ? Boolean(options.checkAssets) : true
  });

  if (!validation.ok) {
    return {
      ok: false,
      code: 'VALIDATION_FAILED',
      storyboard: displaySb,
      readiness: 'validation_failed',
      validation,
      fix_command: null,
      fix_commands: [],
      fallback_suggestion: 'Fix validation errors before planning or rendering.',
      next_step: `./videogen validate ${displaySb} --json`
    };
  }

  // Step 2: Resolve shots through 5-level override chain
  const shots = Array.isArray(sb.shots) ? sb.shots : [];
  const defaultTtsProvider = hasExplicitEnv
    ? (env.TTS_PROVIDER || 'vieneu')
    : (env.TTS_PROVIDER || config.TTS_PROVIDER || 'vieneu');
  const requestedTts = String((sb.voice && sb.voice.provider) || sb.tts_provider || defaultTtsProvider).trim().toLowerCase();
  const isSilent = sb.tts === false ||
    (sb.project && sb.project.tts === false) ||
    String(sb.mode || (sb.project && sb.project.mode) || '').toLowerCase() === 'cinema_silent' ||
    requestedTts === 'none';

  const cliProvLower = typeof cliOpts.provider === 'string' ? cliOpts.provider.trim().toLowerCase() : '';

  const defaultDur = Number(
    (sb.timeline && sb.timeline.duration_per_shot_sec) ||
    sb.clip_duration ||
    (sb.project && sb.project.duration_per_clip) ||
    10
  ) || 10;

  const shotPlans = [];
  const usedVisualProviders = new Set();
  let totalDurationSec = 0;
  let totalWords = 0;
  let totalChars = 0;
  let previzCount = 0;
  let estimatedPaidCalls = 0;
  let requiresCdpRender = false;
  const configErrors = [];

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i] || {};
    const shotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const dur = Number(s.duration_sec || s.duration_seconds || s.duration || defaultDur) || defaultDur;
    totalDurationSec += dur;

    const narrText = isSilent ? '' : extractShotNarration(s).text;
    const words = countWords(narrText);
    const chars = narrText.length;
    totalWords += words;
    totalChars += chars;

    const hasPreviz = Boolean(s.previz && typeof s.previz === 'object');
    if (hasPreviz) previzCount++;

    let target;
    if (cliProvLower === 'offline') {
      target = {
        provider: 'offline',
        modality: 'offline',
        modelId: 'offline_stills',
        model: 'offline_stills',
        qualifiedModel: 'offline/stills',
        sources: { provider: 'cli', model: 'default' }
      };
    } else {
      try {
        target = providersMod.resolveGenerationTarget(s, sb, cliOpts, env);
        if (target.provider === 'offline') {
          target = {
            provider: 'offline',
            modality: 'offline',
            modelId: 'offline_stills',
            model: 'offline_stills',
            qualifiedModel: 'offline/stills',
            sources: { provider: target.sources.provider, model: 'default' }
          };
        }
      } catch (err) {
        configErrors.push({
          code: 'PROVIDER_CONFIG_ERROR',
          path: `/shots/${i}`,
          message: err.message,
          fix_hint: 'Check --provider / --model / --image-model compatibility with the shot modality.'
        });
        target = {
          provider: 'unknown',
          modality: 'video',
          modelId: null,
          model: null,
          qualifiedModel: 'unknown',
          sources: { provider: 'error', model: 'error' }
        };
      }
    }

    usedVisualProviders.add(target.provider);
    const providerObj = providersMod.getProvider(target.provider);
    if (providerObj && typeof providerObj.prepareRenderRequest === 'function') {
      try {
        providerObj.prepareRenderRequest({ shot: s, storyboard: sb, sbPath, projectDir, env, clipDuration: dur,
          ratio: s.aspect_ratio || s.ratio || sb.ratio || sb.aspect_ratio || sb.geometry?.aspect_ratio || sb.project?.aspect_ratio,
          resolution: s.resolution || sb.resolution || sb.project?.resolution || sb.geometry?.resolution });
      } catch (err) {
        configErrors.push({ path: `/shots/${i}`, message: err.message,
          fix_hint: 'Check the exported API workflow and provider configuration.' });
      }
    }
    if (providerObj && providerObj.requiresBridge) {
      requiresCdpRender = true;
    }
    const isPaidShot = typeof providersMod.isPaidProvider === 'function'
      ? providersMod.isPaidProvider(target.provider)
      : (target.provider === 'gemini' || target.provider === 'gateway');
    if (isPaidShot) {
      estimatedPaidCalls += 1;
    }

    shotPlans.push({
      id: shotId,
      index: i,
      modality: target.modality,
      provider: target.provider,
      model: target.modelId || target.model,
      qualified_model: target.qualifiedModel,
      provider_source: target.sources.provider,
      model_source: target.sources.model,
      is_paid_call: isPaidShot,
      duration_sec: dur,
      word_count: words,
      char_count: chars,
      wps: dur > 0 ? Number((words / dur).toFixed(2)) : 0,
      has_previz: hasPreviz,
      ingredients_count: Array.isArray(s.ingredients) ? s.ingredients.length : 0
    });
  }

  const isOfflineVisual = usedVisualProviders.size > 0
    ? Array.from(usedVisualProviders).every(p => p === 'offline')
    : providersMod.isOfflineVisualStoryboard(sb, cliOpts, env);

  // Step 3: Resolve TTS engine via modular TTS Provider Registry (supports explicit, legacy default, and "auto")
  const rawTts = isSilent ? 'none' : requestedTts;
  let ttsResolution = null;
  let ttsSpec = null;
  let effectiveTtsId = rawTts;

  if (isSilent) {
    effectiveTtsId = 'none';
    ttsSpec = ttsProviders.getTtsEngineSpec('none');
  } else if (rawTts === 'auto') {
    ttsResolution = ttsProviders.resolveTtsProviderDetail(sb, env, {
      hardware: options.hardware,
      gpuAvailable: options.gpuAvailable,
      skipGpuProbe: options.skipGpuProbe,
      skipPythonProbe: options.skipPythonProbe,
      checkPythonPkg: options.checkPythonPkg,
      spawnSyncFn: options.spawnSyncFn,
      renderCdpOnline: options.renderCdpOnline
    });
    effectiveTtsId = ttsResolution.provider;
    ttsSpec = ttsProviders.getTtsEngineSpec(effectiveTtsId);
  } else {
    ttsSpec = ttsProviders.getTtsEngineSpec(rawTts);
    effectiveTtsId = ttsSpec ? ttsSpec.id : rawTts;
  }
  if (ttsSpec && ttsSpec.requiresBridge) {
    requiresCdpRender = true;
  }

  // Step 4: Resolve Publish targets & mode
  const normPlatform = options.platform ? String(options.platform).trim().toLowerCase() : null;
  const isPlatformValid = !normPlatform || ALLOWED_PLAN_PLATFORMS.includes(normPlatform);
  const sbDistMode = (sb.distribution && typeof sb.distribution.mode === 'string' && sb.distribution.mode.trim())
    ? sb.distribution.mode.trim().toLowerCase()
    : null;
  const distMode = options.stageOnly
    ? 'stage_only'
    : (normPlatform
      ? (normPlatform === 'stage_only' ? 'stage_only' : 'cdp_upload')
      : (sbDistMode || 'stage_only'));
  const targetsSet = new Set();
  if (normPlatform) {
    if (normPlatform === 'all') {
      targetsSet.add('youtube');
      targetsSet.add('facebook');
      targetsSet.add('tiktok');
    } else if (normPlatform === 'both') {
      targetsSet.add('youtube');
      targetsSet.add('facebook');
    } else {
      targetsSet.add(normPlatform);
    }
  } else {
    if (sb.distribution && Array.isArray(sb.distribution.targets)) {
      for (const t of sb.distribution.targets) targetsSet.add(String(t).trim().toLowerCase());
    }
    if (sb.youtube) targetsSet.add('youtube');
    if (sb.facebook) targetsSet.add('facebook');
    if (sb.tiktok) targetsSet.add('tiktok');
    if (targetsSet.size === 0) targetsSet.add('stage_only');
  }
  const publishTargets = Array.from(targetsSet);
  const requiresCdpPublish = distMode === 'cdp_upload' && publishTargets.some(t => ['youtube', 'facebook', 'tiktok'].includes(t));

  const rawChannel = (sb.youtube && (sb.youtube.channel || sb.youtube.channel_id)) || sb.channel || null;
  const configuredChannels = config.getConfiguredYoutubeChannels(env);
  const channelNorm = rawChannel ? String(rawChannel).trim().toLowerCase().replace(/[\s-]+/g, '_') : null;
  const channelResolved = Boolean(
    !rawChannel ||
    /^https?:\/\//i.test(rawChannel) ||
    /^UC[a-zA-Z0-9_-]{22}$/i.test(rawChannel) ||
    (channelNorm && configuredChannels[channelNorm])
  );

  // Step 5: Read-only readiness & dependency checks
  const requirements = [];
  const fixCommands = [];
  const fallbacks = [];

  const pushReq = (entry) => {
    requirements.push(entry);
    if (!entry.ok && entry.fix_command && !fixCommands.includes(entry.fix_command)) {
      fixCommands.push(entry.fix_command);
    }
    if (!entry.ok && entry.fallback_suggestion && !fallbacks.includes(entry.fallback_suggestion)) {
      fallbacks.push(entry.fallback_suggestion);
    }
  };

  for (const ce of configErrors) {
    pushReq({
      id: `config:${ce.path}`,
      domain: 'visual',
      ok: false,
      status: 'invalid_config',
      detail: ce.message,
      fix_command: null,
      fallback_suggestion: ce.fix_hint
    });
  }

  const hasRegisteredVisual = Array.from(usedVisualProviders).some(
    pid => pid !== 'offline' && pid !== 'unknown' && Boolean(providersMod.getProvider(pid))
  );
  let renderCdpProbe = null;
  if (hasRegisteredVisual && !(options && options.providersModule)) {
    if (usedVisualProviders.has('google-flow')) {
      renderCdpProbe = await capabilities.discoverRenderCdp({
        ...options,
        hasExplicitEnv,
        includePages: true,
        timeoutMs: 1500
      });
    } else {
      // Avoid unnecessary CDP timeout when the planned storyboard uses pure headless providers
      renderCdpProbe = { online: false, url: null, browser: null, httpStatus: 0, pages: [], hasFlowTab: false, hasElevenTab: false };
    }
  }
  const providerHealth = hasRegisteredVisual
    ? await providersMod.healthCheck({ env, ...(renderCdpProbe ? { renderCdpProbe } : {}) })
    : {};

  for (const pid of usedVisualProviders) {
    if (pid === 'unknown') continue;
    if (pid === 'offline') {
      const ff = (options && options.ffmpegProbe) || capabilities.detectBinaryVersion('ffmpeg', ['-version'], options);
      pushReq({
        id: 'visual:offline',
        domain: 'video',
        ok: ff.ok,
        status: ff.ok ? 'ready' : 'missing_dep',
        detail: ff.ok ? `FFmpeg ready (${ff.version})` : 'ffmpeg executable not found on PATH',
        fix_command: ff.ok ? null : 'Install ffmpeg (Linux: sudo apt-get install -y ffmpeg | macOS: brew install ffmpeg | Windows: winget install Gyan.FFmpeg)',
        fallback_suggestion: null
      });
      continue;
    }

    const providerObj = providersMod.getProvider(pid);
    if (!providerObj) {
      const knownList = Array.from(providersMod.getKnownProviderIds()).join(', ');
      pushReq({
        id: `visual:${pid}`,
        domain: 'video',
        ok: false,
        status: 'invalid_config',
        detail: `Visual provider "${pid}" is not registered (known: ${knownList}, offline).`,
        fix_command: 'Set visuals.provider to "gemini", "gateway", "open-media", "comfyui", "google-flow", or "offline"',
        fallback_suggestion: 'Pass --provider gemini, --provider gateway, --provider open-media, or set visuals.provider to "offline" (or scaffold via ./videogen init --visual offline).'
      });
      continue;
    }

    const h = providerHealth[pid] || { ready: false, configured: false, status: 'unconfigured', detail: '' };
    const status = capabilities.normalizeProviderHealthStatus(pid, h, providerObj.requiresBridge);

    if (pid === 'gemini') {
      const isInvalid = status === 'invalid_config';
      pushReq({
        id: 'visual:gemini',
        domain: 'video',
        ok: status === 'ready',
        status,
        detail: status === 'ready'
          ? 'GEMINI_API_KEY configured (headless API ready)'
          : (isInvalid
            ? `Invalid Gemini configuration: ${capabilities.maskUrlValue(h.detail || 'check GEMINI_API_BASE_URL / GEMINI_API_KEY')}`
            : 'GEMINI_API_KEY is not set in .env'),
        fix_command: status === 'ready'
          ? null
          : (isInvalid ? 'Fix GEMINI_API_BASE_URL / GEMINI_API_KEY in .env' : 'Set GEMINI_API_KEY=<your_key> in .env'),
        fallback_suggestion: 'Use --provider open-media ($0 keyless stock), --provider gateway (VIDEOGEN_GATEWAY_URL), or run offline smoke test: examples/storyboards/hello_world_offline.json'
      });
    } else if (pid === 'gateway') {
      const isInvalid = status === 'invalid_config';
      pushReq({
        id: 'visual:gateway',
        domain: 'video',
        ok: status === 'ready',
        status,
        detail: status === 'ready'
          ? 'VIDEOGEN_GATEWAY_URL configured'
          : (isInvalid
            ? `Invalid Gateway configuration: ${capabilities.maskUrlValue(h.detail || 'check VIDEOGEN_GATEWAY_URL')}`
            : 'VIDEOGEN_GATEWAY_URL is not set in .env'),
        fix_command: status === 'ready'
          ? null
          : (isInvalid
            ? 'Set a valid https:// (or loopback http://127.0.0.1) VIDEOGEN_GATEWAY_URL in .env'
            : 'Set VIDEOGEN_GATEWAY_URL=https://YOUR_GATEWAY_HOST in .env'),
        fallback_suggestion: 'Use --provider open-media ($0 keyless stock), --provider gemini (GEMINI_API_KEY), or offline mode.'
      });
    } else if (pid === 'open-media') {
      pushReq({
        id: 'visual:open-media',
        domain: 'video',
        ok: true,
        status: 'ready',
        detail: 'Zero-config keyless open media ready (NASA / Wikimedia Commons / Internet Archive; $0, 0 paid calls)',
        fix_command: null,
        fallback_suggestion: 'Use --provider offline for local stills or --provider gemini for AI generation.'
      });
    } else if (pid === 'comfyui') {
      pushReq({
        id: 'visual:comfyui', domain: 'video', ok: status === 'ready', status,
        detail: h.detail || 'Local ComfyUI (no paid calls)',
        fix_command: status === 'ready' ? null : 'Start ComfyUI on loopback and check COMFYUI_URL.',
        fallback_suggestion: 'Set visuals.provider to offline for a model-free smoke test.'
      });
    } else if (pid === 'google-flow') {
      pushReq({
        id: 'visual:google-flow',
        domain: 'video',
        ok: true,
        status: status === 'ready' ? 'ready' : 'optional_cdp',
        detail: status === 'ready'
          ? 'Optional Chrome CDP render bridge is online'
          : 'Uses optional Chrome CDP render bridge (run ./videogen bridge before rendering)',
        fix_command: null,
        fallback_suggestion: 'Pass --provider gemini to run pure headless without Chrome CDP.'
      });
    } else {
      pushReq({
        id: `visual:${pid}`,
        domain: 'video',
        ok: status === 'ready' || Boolean(providerObj.requiresBridge),
        status: (providerObj.requiresBridge && status !== 'ready') ? 'optional_cdp' : status,
        detail: capabilities.maskUrlValue(h.detail || `Custom provider "${pid}"`),
        fix_command: null,
        fallback_suggestion: 'Use --provider gemini, --provider gateway, or set visuals.provider to "offline" (or scaffold via ./videogen init --visual offline).'
      });
    }
  }

  // TTS dependency check (read-only bounded probe via single TTS registry metadata)
  if (!isSilent && !ttsSpec) {
    const knownTts = ttsProviders.listTtsProviders({ includePlanned: false, includeNone: true }).map(p => p.id).join(', ');
    pushReq({
      id: `tts:${rawTts}`,
      domain: 'tts',
      ok: false,
      status: 'invalid_config',
      detail: `TTS provider "${rawTts}" is not registered (known: ${knownTts}, auto).`,
      fix_command: 'Set voice.provider or TTS_PROVIDER in .env to "chatterbox", "vieneu", "omnivoice", "qwen3-tts", "kokoro", "f5-tts", "auto", "elevenlabs", or "none"',
      fallback_suggestion: 'Set "tts": false (silent-cinema) or switch voice.provider to an implemented engine.'
    });
  } else if (!isSilent && totalWords > 0 && ttsSpec) {
    if (!ttsSpec.implemented) {
      pushReq({
        id: `tts:${ttsSpec.id}`,
        domain: 'tts',
        ok: false,
        status: 'planned',
        detail: `TTS provider "${ttsSpec.id}" does not have a native runtime adapter yet (upcoming opt-in: ${ttsSpec.requirements_file}).`,
        fix_command: ttsSpec.fix_command || 'Switch voice.provider to "chatterbox", "vieneu", "omnivoice", "qwen3-tts", "kokoro", or "f5-tts", or set "tts": false',
        fallback_suggestion: 'Switch voice.provider to "chatterbox", "vieneu", "omnivoice", "qwen3-tts", "kokoro", or "f5-tts", or set "tts": false for zero-install CPU execution.'
      });
    } else if (ttsSpec.import_name) {
      const pyBin = config.resolveTtsPython(ttsSpec.id, { env });
      const imports = [ttsSpec.import_name, ...(ttsSpec.alt_import_names || [])];
      const installed = imports.some(mod => capabilities.checkPythonPackage(pyBin, mod, options));
      let installCmd = ttsSpec.fix_command || `pip install -r ${ttsSpec.requirements_file}`;
      if (ttsSpec.id === 'vieneu') {
        let resolvedVnBackend = 'auto';
        try {
          resolvedVnBackend = ttsProviders.providers.vieneu.resolveVieNeuBackend(sb, env, { projectDir });
        } catch {}
        if (resolvedVnBackend === 'onnx') {
          installCmd = 'pip install -r requirements/vieneu-onnx.txt';
        }
      }
      pushReq({
        id: `tts:${ttsSpec.id}`,
        domain: 'tts',
        ok: installed,
        status: installed ? 'ready' : 'missing_dep',
        detail: installed
          ? `Python package "${ttsSpec.import_name}" available via ${capabilities.maskPathValue(pyBin)}`
          : `Python package "${ttsSpec.missing_package || ttsSpec.import_name}" not found in ${capabilities.maskPathValue(pyBin)}`,
        ...(installed ? {} : {
          missing_package: ttsSpec.missing_package || ttsSpec.import_name,
          install_cmd: installCmd,
          env_var: ttsSpec.python_env_key || 'VIDEOGEN_TTS_PYTHON'
        }),
        fix_command: installed ? null : installCmd,
        fallback_suggestion: ttsSpec.fallback_suggestion || 'For CPU-only machines or zero-install testing, set "tts": false (silent-cinema, zero Python deps) or use optional ElevenLabs CDP.'
      });
    } else if (ttsSpec.requiresBridge) {
      pushReq({
        id: `tts:${ttsSpec.id}`,
        domain: 'tts',
        ok: true,
        status: 'optional_cdp',
        detail: `Uses optional Chrome CDP render bridge (${ttsSpec.setup_hint || ttsSpec.name})`,
        fix_command: null,
        fallback_suggestion: 'Use local TTS ("chatterbox", "vieneu", "omnivoice", "qwen3-tts", "kokoro", or "f5-tts") or "tts": false to avoid Chrome CDP.'
      });
    }
  }

  // 3D Previz dependency check
  if (previzCount > 0) {
    const previzMod = (options && options.previzModule) || require('./previz');
    let blender = null;
    try { blender = previzMod.findBlenderBinary(); } catch {}
    pushReq({
      id: 'previz_3d:blender',
      domain: 'previz_3d',
      ok: Boolean(blender),
      status: blender ? 'ready' : 'missing_dep',
      detail: blender ? `Blender ready (${blender.version})` : `${previzCount} shot(s) declare previz blocks, but Blender was not found`,
      fix_command: blender ? null : 'Install Blender 4.2+ LTS or set BLENDER_BIN in .env',
      fallback_suggestion: 'Remove previz blocks or run without --with-previz to render directly.'
    });
  }

  const fmtFlagVal = (v) => (/\s/.test(v) ? JSON.stringify(v) : v);
  const overrideFlagParts = [];
  if (cliOpts.provider) overrideFlagParts.push(`--provider ${fmtFlagVal(String(cliOpts.provider).trim())}`);
  if (cliOpts.model) overrideFlagParts.push(`--model ${fmtFlagVal(String(cliOpts.model).trim())}`);
  if (cliOpts.imageModel) overrideFlagParts.push(`--image-model ${fmtFlagVal(String(cliOpts.imageModel).trim())}`);

  // Paid-call budget preflight check (--max-paid-calls / VIDEOGEN_MAX_PAID_CALLS)
  let maxPaidCalls = null;
  let maxPaidCallsError = null;
  try {
    maxPaidCalls = typeof providersMod.resolveMaxPaidCalls === 'function'
      ? providersMod.resolveMaxPaidCalls({ maxPaidCalls: options.maxPaidCalls }, env)
      : providers.resolveMaxPaidCalls({ maxPaidCalls: options.maxPaidCalls }, env);
  } catch (err) {
    maxPaidCallsError = err;
  }

  if (maxPaidCallsError) {
    pushReq({
      id: 'budget:max_paid_calls',
      domain: 'budget',
      ok: false,
      status: 'invalid_config',
      detail: maxPaidCallsError.message,
      fix_command: 'Pass a non-negative integer for --max-paid-calls <N> (or VIDEOGEN_MAX_PAID_CALLS)',
      fallback_suggestion: 'Omit --max-paid-calls or set --max-paid-calls 0 to block all billable remote calls.'
    });
  } else if (maxPaidCalls !== null) {
    const withinBudget = estimatedPaidCalls <= maxPaidCalls;
    if (withinBudget && options.maxPaidCalls !== undefined && options.maxPaidCalls !== null) {
      overrideFlagParts.push(`--max-paid-calls ${maxPaidCalls}`);
    }
    pushReq({
      id: 'budget:max_paid_calls',
      domain: 'budget',
      ok: withinBudget,
      status: withinBudget ? 'ready' : 'budget_exceeded',
      detail: withinBudget
        ? `Estimated paid API calls (${estimatedPaidCalls}) within --max-paid-calls (${maxPaidCalls})`
        : `Estimated paid API calls (${estimatedPaidCalls}) exceeds --max-paid-calls (${maxPaidCalls})`,
      fix_command: withinBudget
        ? null
        : `Re-run with --max-paid-calls ${estimatedPaidCalls} (or higher), or reduce paid shots`,
      fallback_suggestion: withinBudget
        ? null
        : 'Pass --provider open-media ($0 keyless stock), --provider offline, or rely on cached renders to stay within --max-paid-calls.'
    });
  }

  const overrideFlags = overrideFlagParts.length > 0 ? ` ${overrideFlagParts.join(' ')}` : '';

  // Validate --platform flag when provided
  if (normPlatform && !isPlatformValid) {
    pushReq({
      id: 'publish:platform',
      domain: 'publish',
      ok: false,
      status: 'invalid_config',
      detail: `Unsupported --platform "${normPlatform}". Allowed: ${ALLOWED_PLAN_PLATFORMS.join(', ')}.`,
      fix_command: 'Pass --platform <youtube|facebook|tiktok|both|all|stage_only> (or --stage-only)',
      fallback_suggestion: `Run with --stage-only: ./videogen run ${displaySb}${overrideFlags} --stage-only`
    });
  }

  // Channel alias check when CDP upload is planned
  if (requiresCdpPublish && publishTargets.includes('youtube') && rawChannel && !channelResolved) {
    pushReq({
      id: 'publish:youtube_channel',
      domain: 'publish',
      ok: false,
      status: 'missing_env',
      detail: `YouTube channel alias "${rawChannel}" is not mapped in YOUTUBE_CHANNELS_JSON`,
      fix_command: `Add "${channelNorm}" to YOUTUBE_CHANNELS_JSON in .env`,
      fallback_suggestion: `Run with --stage-only: ./videogen run ${displaySb}${overrideFlags} --stage-only`
    });
  }

  const allReqsOk = requirements.every(r => r.ok);
  const readiness = allReqsOk ? 'ready' : 'needs_setup';
  const platformFlag = (isPlatformValid && normPlatform && normPlatform !== 'stage_only') ? ` --platform ${normPlatform}` : '';
  const cdpTargets = publishTargets.filter(t => ['youtube', 'facebook', 'tiktok'].includes(t));

  const ttsDisabled = isSilent || effectiveTtsId === 'none';

  let primaryRunCmd;
  if (!requiresCdpPublish) {
    primaryRunCmd = (isOfflineVisual && (ttsDisabled || totalWords === 0) && !options.stageOnly)
      ? `./videogen assemble ${displaySb}`
      : `./videogen run ${displaySb}${overrideFlags} --stage-only`;
  } else if (platformFlag) {
    primaryRunCmd = `./videogen run ${displaySb}${overrideFlags}${platformFlag}`;
  } else {
    const hasYt = cdpTargets.includes('youtube');
    const hasFb = cdpTargets.includes('facebook');
    const hasTt = cdpTargets.includes('tiktok');
    let derivedPlatform = null;
    if (hasYt && hasFb && hasTt) derivedPlatform = 'all';
    else if (hasYt && hasFb && !hasTt) derivedPlatform = 'both';
    else if (hasYt && !hasFb && !hasTt) derivedPlatform = 'youtube';
    else if (!hasYt && hasFb && !hasTt) derivedPlatform = 'facebook';
    else if (!hasYt && !hasFb && hasTt) derivedPlatform = 'tiktok';

    if (derivedPlatform) {
      primaryRunCmd = `./videogen run ${displaySb}${overrideFlags} --platform ${derivedPlatform}`;
    } else {
      const uploadCmds = cdpTargets.map(t => (t === 'youtube' ? `./videogen upload ${displaySb}` : `./videogen ${t} ${displaySb}`));
      primaryRunCmd = `./videogen run ${displaySb}${overrideFlags} --no-upload && ${uploadCmds.join(' && ')}`;
    }
  }

  const blockingConfigIssue = requirements.find(r => !r.ok && (r.status === 'planned' || r.status === 'invalid_config' || r.status === 'budget_exceeded'));
  const rePlanCmd = `./videogen plan ${displaySb}${overrideFlags}${requiresCdpPublish ? platformFlag : ' --stage-only'} --json`;
  const isShellFixCmd = (cmd) => typeof cmd === 'string' && /^(?:pip\b|\.\/videogen\b|npm\b|node\b)/.test(cmd.trim());
  let nextStep;
  if (allReqsOk) {
    nextStep = primaryRunCmd;
  } else if (blockingConfigIssue) {
    const action = blockingConfigIssue.fix_command || blockingConfigIssue.fallback_suggestion || 'Fix storyboard/provider configuration';
    nextStep = `${action}, then re-run: ${rePlanCmd}`;
  } else if (fixCommands[0]) {
    nextStep = isShellFixCmd(fixCommands[0])
      ? `${fixCommands[0]} && ${primaryRunCmd}`
      : `${fixCommands[0]}, then run: ${primaryRunCmd}`;
  } else {
    nextStep = primaryRunCmd;
  }

  return {
    ok: true,
    code: allReqsOk ? 'PLAN_READY' : 'PLAN_NEEDS_SETUP',
    storyboard: displaySb,
    readiness,
    summary: {
      shots_count: shots.length,
      total_duration_sec: Number(totalDurationSec.toFixed(2)),
      narration_words: totalWords,
      narration_chars: totalChars,
      tts_enabled: !ttsDisabled,
      tts_provider: effectiveTtsId,
      ...(ttsResolution ? { tts_resolution: ttsResolution } : {}),
      visual_providers: Array.from(usedVisualProviders),
      previz_shots: previzCount,
      estimated_paid_calls: estimatedPaidCalls,
      max_paid_calls: maxPaidCalls,
      requires_cdp_render: requiresCdpRender,
      requires_cdp_publish: requiresCdpPublish
    },
    publish: {
      mode: distMode,
      targets: publishTargets,
      channel_alias: rawChannel,
      channel_resolved: channelResolved
    },
    shots: shotPlans,
    requirements,
    validation: {
      ok: validation.ok,
      error_count: validation.errors.length,
      warning_count: validation.warnings.length,
      warnings: validation.warnings
    },
    fix_command: fixCommands[0] || null,
    fix_commands: fixCommands,
    fallback_suggestion: fallbacks[0] || null,
    next_step: nextStep
  };
}

module.exports = {
  resolveStoryboardFile: config.resolveStoryboardFile,
  planStoryboard
};

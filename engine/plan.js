'use strict';

/**
 * engine/plan.js: Zero-Side-Effect Production Preflight & Execution Planner (`./videogen plan`).
 *
 * Runs schema/linter validation first, resolves the 5-level provider/model override chain
 * (CLI > Shot > Storyboard > .env > Default), computes runtime/narration/3D/publish scope,
 * checks required env vars and optional Python packages read-only (bounded timeout), and
 * outputs exact fix_command, lighter CPU fallback_suggestion, and next_step before spending
 * API quota or render time.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const providers = require('./providers');
const { lintStoryboard, countWords } = require('./storyboard_validator');
const capabilities = require('./capabilities');

function resolveStoryboardFile(storyboardArg, projectDir = config.PROJECT_DIR) {
  const candidates = [
    path.resolve(storyboardArg),
    path.join(projectDir, storyboardArg),
    path.join(projectDir, 'storyboards', storyboardArg),
    path.join(projectDir, 'storyboards', path.basename(storyboardArg)),
    path.join(projectDir, 'examples', 'storyboards', path.basename(storyboardArg)),
    path.join(projectDir, 'examples', 'storyboards', storyboardArg)
  ];

  for (const c of candidates) {
    if (fs.existsSync(c) && !fs.statSync(c).isDirectory()) return c;
    if (fs.existsSync(c + '.json') && !fs.statSync(c + '.json').isDirectory()) return c + '.json';
  }
  return null;
}

function getDisplayPath(filePath, projectDir = config.PROJECT_DIR) {
  if (!filePath) return '<storyboard.json>';
  const rel = path.relative(projectDir, path.resolve(filePath)).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  return capabilities.maskPathSafe(filePath);
}

function extractNarrationText(shot) {
  if (!shot || typeof shot !== 'object') return '';
  const raw = (shot.voice && shot.voice.text)
    || shot.dialogue
    || (shot.audio && shot.audio.voiceover)
    || shot.text
    || '';
  const str = String(raw || '').trim();
  if (/^\[(?:SILENCE|NONE|SFX|MUSIC)\]$/i.test(str)) return '';
  return str;
}

/**
 * Build a zero-side-effect execution plan for a storyboard object or file path.
 */
async function planStoryboard(input, options = {}) {
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
  const env = (options && options.env) || process.env;
  const cliOpts = {
    provider: options.provider || null,
    model: options.model || null,
    imageModel: options.imageModel || null,
    videoModel: options.videoModel || null
  };

  let sb = null;
  let sbPath = options.storyboardPath || null;

  if (typeof input === 'string') {
    const resolved = resolveStoryboardFile(input, projectDir);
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
  const isSilent = sb.tts === false ||
    (sb.project && sb.project.tts === false) ||
    String(sb.mode || (sb.project && sb.project.mode) || '').toLowerCase() === 'cinema_silent';

  const sbVisualProvider = String(
    cliOpts.provider || (sb.visuals && sb.visuals.provider) || sb.provider || (sb.project && sb.project.provider) || ''
  ).trim().toLowerCase();
  const isOfflineVisual = sbVisualProvider === 'offline' ||
    (isSilent && !cliOpts.provider && !(sb.visuals && sb.visuals.provider) && !sb.provider && !(sb.project && sb.project.provider));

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
  let requiresCdpRender = false;
  const configErrors = [];

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i] || {};
    const shotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const dur = Number(s.duration_sec || s.duration_seconds || s.duration || defaultDur) || defaultDur;
    totalDurationSec += dur;

    const narrText = isSilent ? '' : extractNarrationText(s);
    const words = countWords(narrText);
    const chars = narrText.length;
    totalWords += words;
    totalChars += chars;

    const hasPreviz = Boolean(s.previz && typeof s.previz === 'object');
    if (hasPreviz) previzCount++;

    const shotExplicitProvider = String(s.provider || (s.visuals && s.visuals.provider) || '').trim().toLowerCase();
    let target;
    if (shotExplicitProvider === 'offline' || (isOfflineVisual && !shotExplicitProvider && !cliOpts.provider)) {
      target = {
        provider: 'offline',
        modality: 'offline',
        modelId: 'offline_stills',
        model: 'offline_stills',
        qualifiedModel: 'offline/stills',
        sources: { provider: shotExplicitProvider === 'offline' ? 'shot' : (sbVisualProvider === 'offline' ? 'storyboard' : 'default'), model: 'default' }
      };
    } else {
      try {
        target = providers.resolveGenerationTarget(s, sb, cliOpts, env);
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
    const providerObj = providers.getProvider(target.provider);
    if (providerObj && providerObj.requiresBridge) {
      requiresCdpRender = true;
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
      duration_sec: dur,
      word_count: words,
      char_count: chars,
      wps: dur > 0 ? Number((words / dur).toFixed(2)) : 0,
      has_previz: hasPreviz,
      ingredients_count: Array.isArray(s.ingredients) ? s.ingredients.length : 0
    });
  }

  // Step 3: Resolve TTS engine
  const rawTts = isSilent
    ? 'none'
    : String((sb.voice && sb.voice.provider) || sb.tts_provider || env.TTS_PROVIDER || config.TTS_PROVIDER || 'vieneu').trim().toLowerCase();
  const ttsSpec = capabilities.getTtsEngineSpec(rawTts);
  const effectiveTtsId = ttsSpec ? ttsSpec.id : rawTts;
  if (effectiveTtsId === 'elevenlabs') {
    requiresCdpRender = true;
  }

  // Step 4: Resolve Publish targets & mode
  const distMode = (options.stageOnly || (sb.distribution && sb.distribution.mode === 'stage_only'))
    ? 'stage_only'
    : (options.platform ? 'cdp_upload' : 'stage_only');
  const targetsSet = new Set();
  if (options.platform) {
    const pNorm = String(options.platform).trim().toLowerCase();
    if (pNorm === 'all') {
      targetsSet.add('youtube');
      targetsSet.add('facebook');
      targetsSet.add('tiktok');
    } else if (pNorm === 'both') {
      targetsSet.add('youtube');
      targetsSet.add('facebook');
    } else {
      targetsSet.add(pNorm);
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

  for (const pid of usedVisualProviders) {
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
    } else if (pid === 'gemini') {
      const hasKey = Boolean(env.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim());
      pushReq({
        id: 'visual:gemini',
        domain: 'video',
        ok: hasKey,
        status: hasKey ? 'ready' : 'missing_env',
        detail: hasKey ? 'GEMINI_API_KEY configured (headless API ready)' : 'GEMINI_API_KEY is not set in .env',
        fix_command: hasKey ? null : 'Set GEMINI_API_KEY=<your_key> in .env',
        fallback_suggestion: 'Use --provider gateway (VIDEOGEN_GATEWAY_URL) or run offline smoke test: examples/storyboards/hello_world_offline.json'
      });
    } else if (pid === 'gateway') {
      const hasUrl = Boolean(env.VIDEOGEN_GATEWAY_URL && String(env.VIDEOGEN_GATEWAY_URL).trim());
      pushReq({
        id: 'visual:gateway',
        domain: 'video',
        ok: hasUrl,
        status: hasUrl ? 'ready' : 'missing_env',
        detail: hasUrl ? 'VIDEOGEN_GATEWAY_URL configured' : 'VIDEOGEN_GATEWAY_URL is not set in .env',
        fix_command: hasUrl ? null : 'Set VIDEOGEN_GATEWAY_URL=https://YOUR_GATEWAY_HOST in .env',
        fallback_suggestion: 'Use --provider gemini (GEMINI_API_KEY) or offline mode.'
      });
    } else if (pid === 'google-flow') {
      pushReq({
        id: 'visual:google-flow',
        domain: 'video',
        ok: true,
        status: 'optional_cdp',
        detail: 'Uses optional Chrome CDP render bridge (run ./videogen bridge before rendering)',
        fix_command: null,
        fallback_suggestion: 'Pass --provider gemini to run pure headless without Chrome CDP.'
      });
    }
  }

  // TTS dependency check (read-only bounded probe)
  if (!isSilent && totalWords > 0 && ttsSpec) {
    if (!ttsSpec.implemented) {
      pushReq({
        id: `tts:${ttsSpec.id}`,
        domain: 'tts',
        ok: false,
        status: 'planned',
        detail: `TTS provider "${ttsSpec.id}" is an upcoming opt-in adapter (${ttsSpec.requirements_file}).`,
        fix_command: ttsSpec.fix_command,
        fallback_suggestion: 'Switch voice.provider to "vieneu" or "f5-tts", or set "tts": false for zero-install CPU execution.'
      });
    } else if (ttsSpec.import_name) {
      const pyBin = config.resolveTtsPython(ttsSpec.id, { env });
      const imports = [ttsSpec.import_name, ...(ttsSpec.alt_import_names || [])];
      const installed = imports.some(mod => capabilities.checkPythonPackage(pyBin, mod, options));
      pushReq({
        id: `tts:${ttsSpec.id}`,
        domain: 'tts',
        ok: installed,
        status: installed ? 'ready' : 'missing_dep',
        detail: installed
          ? `Python package "${ttsSpec.import_name}" available via ${capabilities.maskPathSafe(pyBin)}`
          : `Python package "${ttsSpec.import_name}" not found in ${capabilities.maskPathSafe(pyBin)}`,
        fix_command: installed ? null : `pip install -r ${ttsSpec.requirements_file}`,
        fallback_suggestion: 'For CPU-only machines or zero-install testing, use "tts": false (silent-cinema) or install lightweight CPU TTS: pip install -r requirements/kokoro.txt'
      });
    } else if (ttsSpec.id === 'elevenlabs') {
      pushReq({
        id: 'tts:elevenlabs',
        domain: 'tts',
        ok: true,
        status: 'optional_cdp',
        detail: 'Uses optional Chrome CDP render bridge (elevenlabs.io tab)',
        fix_command: null,
        fallback_suggestion: 'Use local TTS ("vieneu" or "f5-tts") or "tts": false to avoid Chrome CDP.'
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

  // Channel alias check when CDP upload is planned
  if (requiresCdpPublish && rawChannel && !channelResolved) {
    pushReq({
      id: 'publish:youtube_channel',
      domain: 'publish',
      ok: false,
      status: 'missing_env',
      detail: `YouTube channel alias "${rawChannel}" is not mapped in YOUTUBE_CHANNELS_JSON`,
      fix_command: `Add "${channelNorm}" to YOUTUBE_CHANNELS_JSON in .env`,
      fallback_suggestion: `Run with --stage-only: ./videogen run ${displaySb} --stage-only`
    });
  }

  const allReqsOk = requirements.every(r => r.ok);
  const readiness = allReqsOk ? 'ready' : 'needs_setup';
  const primaryRunCmd = isOfflineVisual
    ? `./videogen assemble ${displaySb}`
    : `./videogen run ${displaySb} --stage-only`;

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
      tts_enabled: !isSilent,
      tts_provider: effectiveTtsId,
      visual_providers: Array.from(usedVisualProviders),
      previz_shots: previzCount,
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
    next_step: allReqsOk
      ? primaryRunCmd
      : (fixCommands[0] ? `${fixCommands[0]} && ${primaryRunCmd}` : primaryRunCmd)
  };
}

module.exports = {
  resolveStoryboardFile,
  planStoryboard
};

'use strict';

/**
 * engine/init.js: Non-Interactive Project & Storyboard Scaffolding (`./videogen init`).
 *
 * Scaffolds a clean canonical v2 storyboard under storyboards/<slug>.json (or --out),
 * optionally merges a reusable channel preset (e.g. examples/channel_preset.example.json
 * or gitignored assets/channels/<name>.json), and copies .env.example -> .env ONLY if
 * .env does not exist yet (never overwriting existing secrets).
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const { lintStoryboard } = require('./storyboard_validator');

const ALLOWED_LANGS = Object.freeze(['en', 'vi', 'multi']);
const ALLOWED_VISUALS = Object.freeze(['gemini', 'gateway', 'open-media', 'comfyui', 'google-flow', 'offline']);
const ALLOWED_TTS = Object.freeze([
  'auto', 'chatterbox', 'vieneu', 'omnivoice', 'qwen3-tts', 'kokoro', 'f5-tts', 'elevenlabs', 'none'
]);
const ALLOWED_ASPECTS = Object.freeze(['9:16', '16:9', '1:1']);
const ALLOWED_PLATFORMS = Object.freeze(['youtube', 'facebook', 'tiktok', 'stage_only']);
const SCHEMA_ID = 'https://raw.githubusercontent.com/ziafu000/VideoGenEngine/main/examples/storyboards/schema_v2.json';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate a slug fail-closed against path traversal, separators, null bytes, or empty input.
 */
function validateSlug(rawSlug) {
  if (rawSlug === undefined || rawSlug === null || String(rawSlug).trim() === '') {
    throw new Error('Invalid --slug: must be a non-empty alphanumeric/underscore/hyphen identifier.');
  }
  const str = String(rawSlug).trim();
  if (
    str.includes('\0') ||
    str.includes('/') ||
    str.includes('\\') ||
    str.includes('..') ||
    str === '.' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(str)
  ) {
    throw new Error(
      `Invalid --slug "${str.replace(/\0/g, '\\0')}": only letters, numbers, hyphens, and underscores are allowed (no path traversal or separators).`
    );
  }
  return str;
}

/**
 * Safely load and validate a channel preset JSON file (rejects path traversal segments and invalid JSON).
 */
function loadChannelPreset(presetPath, options = {}) {
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
  if (!presetPath || typeof presetPath !== 'string' || !presetPath.trim()) {
    throw new Error('Invalid --channel-preset: path must be a non-empty string.');
  }
  const raw = presetPath.trim();
  if (raw.includes('\0') || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(raw)) {
    throw new Error(`Unsafe --channel-preset path rejected (path traversal detected): "${raw}"`);
  }

  const packageDir = (options && options.packageDir) || config.PACKAGE_DIR || config.PROJECT_DIR;
  const candidates = path.isAbsolute(raw)
    ? [path.resolve(raw)]
    : [
      path.resolve(projectDir, raw),
      path.resolve(projectDir, 'assets', 'channels', raw),
      path.resolve(projectDir, 'examples', raw),
      ...(path.resolve(projectDir) !== path.resolve(packageDir)
        ? [
          path.resolve(packageDir, raw),
          path.resolve(packageDir, 'examples', raw)
        ]
        : [])
    ];

  let foundPath = null;
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      foundPath = cand;
      break;
    }
  }
  if (!foundPath) {
    throw new Error(`Channel preset file not found: "${raw}". See examples/channel_preset.example.json.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(foundPath, 'utf8'));
  } catch (err) {
    throw new Error(`Channel preset is not valid JSON (${raw}): ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Channel preset must be a JSON object (${raw}).`);
  }

  return { path: foundPath, data: parsed };
}

function parsePlatformsCsv(raw) {
  if (!raw) return null;
  const items = String(raw)
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  if (items.length === 0) return null;
  const deduped = [];
  for (const p of items) {
    if (!ALLOWED_PLATFORMS.includes(p)) {
      throw new Error(`Unsupported platform "${p}" in --platforms. Allowed: ${ALLOWED_PLATFORMS.join(', ')}.`);
    }
    if (!deduped.includes(p)) deduped.push(p);
  }
  return deduped;
}

function buildVisualsBlock(visual, presetVisuals = {}) {
  const baseStyle = typeof presetVisuals.style === 'string' && presetVisuals.style.trim()
    ? presetVisuals.style.trim()
    : 'clean_editorial';

  if (visual === 'gemini') {
    return {
      provider: 'gemini',
      model: presetVisuals.provider === 'gemini' && presetVisuals.model ? presetVisuals.model : 'gemini-omni-1.2-flash',
      image_model: presetVisuals.provider === 'gemini' && presetVisuals.image_model ? presetVisuals.image_model : 'gemini-nano-banana-3',
      pacing: 'motion_video',
      style: baseStyle
    };
  }
  if (visual === 'gateway') {
    return {
      provider: 'gateway',
      model: presetVisuals.provider === 'gateway' && presetVisuals.model ? presetVisuals.model : 'openai/sora-2',
      image_model: presetVisuals.provider === 'gateway' && presetVisuals.image_model ? presetVisuals.image_model : 'gpt-image-1',
      pacing: 'motion_video',
      style: baseStyle
    };
  }
  if (visual === 'open-media') {
    return {
      provider: 'open-media',
      model: presetVisuals.provider === 'open-media' && presetVisuals.model ? presetVisuals.model : 'auto',
      image_model: presetVisuals.provider === 'open-media' && presetVisuals.image_model ? presetVisuals.image_model : 'auto',
      pacing: 'motion_video',
      style: baseStyle
    };
  }
  if (visual === 'comfyui') {
    const cfg = { provider: 'comfyui', model: 'workflow', image_model: 'workflow', pacing: 'motion_video', style: baseStyle };
    if (presetVisuals.comfyui_workflow) cfg.comfyui_workflow = presetVisuals.comfyui_workflow;
    if (presetVisuals.comfyui_output_node != null) cfg.comfyui_output_node = presetVisuals.comfyui_output_node;
    return cfg;
  }
  if (visual === 'google-flow') {
    return {
      provider: 'google-flow',
      model: presetVisuals.provider === 'google-flow' && presetVisuals.model ? presetVisuals.model : 'omni-1.2',
      image_model: presetVisuals.provider === 'google-flow' && presetVisuals.image_model ? presetVisuals.image_model : 'nano-banana-3',
      pacing: 'motion_video',
      style: baseStyle
    };
  }
  // offline
  return {
    provider: 'offline',
    style: baseStyle
  };
}

function buildStarterShots({ lang, visual, tts, aspect, shotsCount, shotDuration }) {
  const framing = aspect === '9:16'
    ? 'Vertical 9:16 portrait framing'
    : (aspect === '1:1' ? 'Square 1:1 balanced studio framing' : 'Widescreen 16:9 horizontal framing');
  const guardrail = 'CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. AUDIO: SFX ONLY.';

  const templatesEn = [
    {
      hook_type: 'visual_hook',
      prompt: `${framing}: [0.0s - 2.0s]: Crisp establishing studio scene with soft natural rim light and subtle forward camera glide. [2.0s - 4.0s]: Slow push-in on the focal subject as light shifts cleanly across matte textures. [4.0s - 6.0s]: Smooth settle into balanced composition. ${guardrail}`,
      line: 'Every reproducible video pipeline starts with one clean declarative storyboard.'
    },
    {
      hook_type: 'core_argument',
      prompt: `${framing}: [0.0s - 2.0s]: Medium tracking shot across a minimalist workbench with geometric props and soft overhead diffusion. [2.0s - 4.0s]: Hard cut to close-up detail showing crisp tactile surface movement. [4.0s - 6.0s]: Gentle lateral pan revealing depth. ${guardrail}`,
      line: 'Swap visual models or neural voices freely without rewriting your editing steps.'
    },
    {
      hook_type: 'outro',
      prompt: `${framing}: [0.0s - 2.0s]: Wide architectural horizon bathed in warm daylight and crisp shadows. [2.0s - 4.0s]: Controlled pull-back revealing the full scene in clear perspective. [4.0s - 6.0s]: Clean static hold on the closing frame. ${guardrail}`,
      line: 'Validate, plan, and render locally before staging your final release.'
    }
  ];

  const templatesVi = [
    {
      hook_type: 'visual_hook',
      prompt: `${framing}: [0.0s - 2.0s]: Crisp establishing studio scene with soft natural rim light and subtle forward camera glide. [2.0s - 4.0s]: Slow push-in on the focal subject as light shifts cleanly across matte textures. [4.0s - 6.0s]: Smooth settle into balanced composition. ${guardrail}`,
      line: 'Moi quy trinh san xuat video on dinh deu bat dau tu mot kich ban chuan hoa.'
    },
    {
      hook_type: 'core_argument',
      prompt: `${framing}: [0.0s - 2.0s]: Medium tracking shot across a minimalist workbench with geometric props and soft overhead diffusion. [2.0s - 4.0s]: Hard cut to close-up detail showing crisp tactile surface movement. [4.0s - 6.0s]: Gentle lateral pan revealing depth. ${guardrail}`,
      line: 'Ban co the thay doi mo hinh hinh anh hoac giong doc ma khong can viet lai pipeline.'
    },
    {
      hook_type: 'outro',
      prompt: `${framing}: [0.0s - 2.0s]: Wide architectural horizon bathed in warm daylight and crisp shadows. [2.0s - 4.0s]: Controlled pull-back revealing the full scene in clear perspective. [4.0s - 6.0s]: Clean static hold on the closing frame. ${guardrail}`,
      line: 'Kiem tra kich ban, lap ke hoach va xuat ban an toan truoc khi dang tai.'
    }
  ];

  const bank = lang === 'vi' ? templatesVi : templatesEn;
  const count = Math.max(1, Math.min(12, Number(shotsCount) || 3));
  const dur = Number(shotDuration) > 0 ? Number(shotDuration) : (visual === 'offline' ? 3 : 6);
  const offlineEffects = ['zoom_in', 'pan_right', 'zoom_out', 'pan_left'];
  const shots = [];

  for (let i = 0; i < count; i++) {
    const tpl = bank[i % bank.length];
    const shot = {
      id: `shot_${String(i + 1).padStart(2, '0')}`,
      duration_sec: dur,
      ...(visual === 'offline' ? { motion_effect: offlineEffects[i % offlineEffects.length] } : {}),
      hook_type: tpl.hook_type,
      prompt: tpl.prompt
    };
    if (tts !== 'none' && visual !== 'offline') {
      shot.voice = {
        speaker: 'narrator',
        text: tpl.line,
        voice_delay_sec: 0.2
      };
    }
    shots.push(shot);
  }

  return shots;
}

/**
 * Construct a single canonical v2 storyboard object with zero duplicated shot fields
 * and no nonexistent default assets (bgm_volume: 0, no forced bgm_path).
 */
function buildStarterStoryboard(options = {}) {
  const preset = isPlainObject(options.preset) ? options.preset : {};
  const presetGeo = isPlainObject(preset.geometry) ? preset.geometry : {};
  const presetTimeline = isPlainObject(preset.timeline) ? preset.timeline : {};
  const presetVisuals = isPlainObject(preset.visuals) ? preset.visuals : {};
  const presetVoice = isPlainObject(preset.voice) ? preset.voice : {};
  const presetSubs = isPlainObject(preset.subtitles) ? preset.subtitles : {};
  const presetAudio = isPlainObject(preset.audio_mix) ? preset.audio_mix : {};
  const presetDist = isPlainObject(preset.distribution) ? preset.distribution : {};

  const slug = validateSlug(options.slug || 'starter_episode');

  const lang = String(options.lang || preset.language || presetVoice.language || 'en').trim().toLowerCase();
  if (!ALLOWED_LANGS.includes(lang)) {
    throw new Error(`Unsupported --lang "${lang}". Allowed: ${ALLOWED_LANGS.join(', ')}.`);
  }

  const visual = String(options.visual || presetVisuals.provider || 'gemini').trim().toLowerCase();
  if (!ALLOWED_VISUALS.includes(visual)) {
    throw new Error(`Unsupported --visual "${visual}". Allowed: ${ALLOWED_VISUALS.join(', ')}.`);
  }

  const defaultTts = visual === 'offline' ? 'none' : (lang === 'vi' ? 'vieneu' : 'auto');
  const tts = String(options.tts || presetVoice.provider || defaultTts).trim().toLowerCase();
  if (!ALLOWED_TTS.includes(tts)) {
    throw new Error(`Unsupported --tts "${tts}". Allowed: ${ALLOWED_TTS.join(', ')}.`);
  }

  const cliPlatforms = Array.isArray(options.platforms)
    ? options.platforms
    : parsePlatformsCsv(options.platforms);
  const presetTargets = Array.isArray(presetDist.targets) && presetDist.targets.length > 0
    ? presetDist.targets.map(p => String(p).trim().toLowerCase()).filter(p => ALLOWED_PLATFORMS.includes(p))
    : null;
  const platforms = (cliPlatforms && cliPlatforms.length > 0)
    ? cliPlatforms
    : (presetTargets && presetTargets.length > 0 ? presetTargets : ['stage_only']);

  const defaultAspect = (platforms.includes('facebook') || platforms.includes('tiktok')) ? '9:16' : '16:9';
  const aspect = String(options.aspect || presetGeo.aspect_ratio || defaultAspect).trim();
  if (!ALLOWED_ASPECTS.includes(aspect)) {
    throw new Error(`Unsupported --aspect "${aspect}". Allowed: ${ALLOWED_ASPECTS.join(', ')}.`);
  }

  const resolution = visual === 'offline'
    ? '720p'
    : (typeof presetGeo.resolution === 'string' && presetGeo.resolution ? presetGeo.resolution : '1080p');
  const fps = typeof presetGeo.fps === 'number' && presetGeo.fps > 0
    ? presetGeo.fps
    : (visual === 'offline' ? 24 : 30);

  const shotsCount = typeof presetTimeline.shots_count === 'number' && presetTimeline.shots_count > 0
    ? Math.floor(presetTimeline.shots_count)
    : (visual === 'offline' ? 2 : 3);
  const shotDuration = typeof presetTimeline.duration_per_shot_sec === 'number' && presetTimeline.duration_per_shot_sec > 0
    ? presetTimeline.duration_per_shot_sec
    : (visual === 'offline' ? 3 : 6);

  const isSilent = tts === 'none' || visual === 'offline';
  const titleText = slug.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  const storyboard = {
    $schema: SCHEMA_ID,
    version: '2.0',
    project_name: slug,
    title: titleText,
    ...(isSilent ? { mode: 'cinema_silent', tts: false } : {}),
    geometry: {
      aspect_ratio: aspect,
      resolution,
      fps
    },
    timeline: {
      shots_count: shotsCount,
      duration_per_shot_sec: shotDuration,
      total_duration_sec: shotsCount * shotDuration
    },
    visuals: buildVisualsBlock(visual, presetVisuals)
  };

  if (!isSilent) {
    const presetTtsProvider = typeof presetVoice.provider === 'string'
      ? presetVoice.provider.trim().toLowerCase()
      : '';
    const samePresetTts = !presetTtsProvider || presetTtsProvider === tts;
    const voiceObj = {
      provider: tts,
      language: lang,
      target_density_wps: typeof presetVoice.target_density_wps === 'number' ? presetVoice.target_density_wps : 2.5
    };
    if (tts === 'vieneu') {
      voiceObj.profile = samePresetTts && typeof presetVoice.profile === 'string' && presetVoice.profile.trim()
        ? presetVoice.profile.trim()
        : 'default';
      voiceObj.settings = {
        backend: 'auto',
        temperature: 0.4,
        watermark: true
      };
    }
    if (tts === 'chatterbox') {
      voiceObj.settings = {
        model: 'turbo',
        device: 'auto',
        temperature: 0.8
      };
    }
    if (tts === 'omnivoice') {
      voiceObj.model = samePresetTts && typeof presetVoice.model === 'string' && presetVoice.model.trim()
        ? presetVoice.model.trim()
        : 'k2-fsa/OmniVoice';
      voiceObj.voice_design = samePresetTts && typeof presetVoice.voice_design === 'string' && presetVoice.voice_design.trim()
        ? presetVoice.voice_design.trim()
        : 'warm, clear, neutral narrator, moderate pitch';
      voiceObj.settings = {
        device: 'auto',
        speed: 1.0
      };
    }
    if (tts === 'qwen3-tts') {
      voiceObj.model = samePresetTts && typeof presetVoice.model === 'string' && presetVoice.model.trim()
        ? presetVoice.model.trim()
        : 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice';
      voiceObj.speaker = samePresetTts && typeof presetVoice.speaker === 'string' && presetVoice.speaker.trim()
        ? presetVoice.speaker.trim()
        : 'Vivian';
      voiceObj.instruct = samePresetTts && typeof presetVoice.instruct === 'string' && presetVoice.instruct.trim()
        ? presetVoice.instruct.trim()
        : 'Clear, natural documentary narration with balanced pacing.';
      voiceObj.settings = {
        device: 'auto'
      };
    }
    if (tts === 'kokoro') {
      voiceObj.voice = samePresetTts && typeof presetVoice.voice === 'string' && presetVoice.voice.trim()
        ? presetVoice.voice.trim()
        : 'af_heart';
      voiceObj.settings = {
        device: 'cpu',
        speed: 1.0
      };
    }
    if (tts === 'elevenlabs') {
      storyboard.voice_profiles = samePresetTts && isPlainObject(preset.voice_profiles)
        ? preset.voice_profiles
        : { narrator: { voice: 'Brian', speed: 1.0 } };
    }
    storyboard.voice = voiceObj;
  }

  const subsEnabled = !isSilent && Boolean(presetSubs.enabled !== undefined ? presetSubs.enabled : (aspect === '9:16'));
  storyboard.subtitles = {
    enabled: subsEnabled,
    hardsub: subsEnabled && Boolean(presetSubs.hardsub !== undefined ? presetSubs.hardsub : subsEnabled),
    style: typeof presetSubs.style === 'string' && presetSubs.style.trim()
      ? presetSubs.style.trim()
      : (subsEnabled ? (aspect === '9:16' ? 'bouncy_neon' : 'dual_zone_cinema') : 'clean')
  };

  // Safe default audio mix: bgm_volume: 0 and NO nonexistent bgm_path
  storyboard.audio_mix = {
    voice_volume: isSilent ? 0 : (typeof presetAudio.voice_volume === 'number' ? presetAudio.voice_volume : 1.0),
    sfx_volume: typeof presetAudio.sfx_volume === 'number' ? presetAudio.sfx_volume : 0.25,
    bgm_volume: 0
  };
  if (typeof presetAudio.bgm_path === 'string' && presetAudio.bgm_path.trim() && typeof presetAudio.bgm_volume === 'number' && presetAudio.bgm_volume > 0) {
    storyboard.audio_mix.bgm_path = presetAudio.bgm_path.trim();
    storyboard.audio_mix.bgm_volume = presetAudio.bgm_volume;
  }

  storyboard.distribution = {
    mode: typeof presetDist.mode === 'string' && presetDist.mode.trim() ? presetDist.mode.trim() : 'stage_only',
    targets: platforms
  };

  if (platforms.includes('youtube')) {
    const presetYt = isPlainObject(preset.youtube) ? preset.youtube : {};
    storyboard.youtube = {
      ...(typeof presetYt.channel === 'string' && presetYt.channel.trim() ? { channel: presetYt.channel.trim() } : {}),
      title: titleText,
      description: `${titleText} — produced with VideoGenEngine.`,
      visibility: typeof presetYt.visibility === 'string' && presetYt.visibility.trim() ? presetYt.visibility.trim() : 'private',
      ...(Array.isArray(presetYt.tags) && presetYt.tags.length > 0 ? { tags: [...presetYt.tags] } : {})
    };
  }
  if (platforms.includes('facebook')) {
    const presetFb = isPlainObject(preset.facebook) ? preset.facebook : {};
    storyboard.facebook = {
      caption: `${titleText} #Reels`,
      draft: presetFb.draft !== undefined ? Boolean(presetFb.draft) : true
    };
  }
  if (platforms.includes('tiktok')) {
    storyboard.tiktok = {
      caption: `${titleText} #Shorts`
    };
  }

  storyboard.shots = buildStarterShots({
    lang,
    visual,
    tts,
    aspect,
    shotsCount,
    shotDuration
  });

  return {
    storyboard,
    resolved: {
      slug,
      lang,
      visual,
      tts: isSilent ? 'none' : tts,
      aspect,
      platforms
    }
  };
}

/**
 * Execute non-interactive project & storyboard scaffolding.
 */
function initProject(options = {}) {
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
  const storyboardsDir = (options && options.storyboardsDir) || path.join(projectDir, 'storyboards');
  const force = Boolean(options && options.force);
  const env = (options && options.env) || process.env;

  let presetInfo = null;
  if (options.channelPreset) {
    presetInfo = loadChannelPreset(options.channelPreset, { projectDir });
  }

  const { storyboard, resolved } = buildStarterStoryboard({
    slug: options.slug,
    lang: options.lang,
    visual: options.visual,
    tts: options.tts,
    aspect: options.aspect,
    platforms: options.platforms,
    preset: presetInfo ? presetInfo.data : null
  });

  let targetPath;
  if (options.out) {
    const rawOut = String(options.out).trim();
    if (!rawOut || rawOut.includes('\0')) {
      throw new Error('Invalid --out path.');
    }
    targetPath = path.isAbsolute(rawOut) ? path.resolve(rawOut) : path.resolve(projectDir, rawOut);
  } else {
    targetPath = path.resolve(storyboardsDir, `${resolved.slug}.json`);
    if (!config.isPathContained(storyboardsDir, targetPath)) {
      throw new Error(`Unsafe target storyboard path rejected: ${targetPath}`);
    }
  }

  if (fs.existsSync(targetPath) && !force) {
    const err = new Error(`Target storyboard already exists: ${targetPath}. Pass --force to overwrite.`);
    err.code = 'FILE_EXISTS';
    err.targetPath = targetPath;
    throw err;
  }

  // Validate before writing to guarantee canonical schema v2 compliance
  const lint = lintStoryboard(storyboard, {
    projectDir,
    storyboardPath: targetPath,
    env,
    checkAssets: false
  });
  if (!lint.ok) {
    const err = new Error(`Generated storyboard failed validation: ${lint.errors.map(e => `${e.path}: ${e.message}`).join('; ')}`);
    err.code = 'INIT_VALIDATION_ERROR';
    throw err;
  }

  // Create .env from .env.example ONLY if absent (never overwrite existing secrets)
  let envCreated = false;
  const shouldManageEnv = options.manageEnv !== undefined
    ? Boolean(options.manageEnv)
    : !options.out;
  if (shouldManageEnv) {
    const envPath = path.join(projectDir, '.env');
    const localEnvExample = path.join(projectDir, '.env.example');
    const packageDir = (options && options.packageDir) || config.PACKAGE_DIR || config.PROJECT_DIR;
    const pkgEnvExample = path.join(packageDir, '.env.example');
    const envExamplePath = fs.existsSync(localEnvExample)
      ? localEnvExample
      : (fs.existsSync(pkgEnvExample) ? pkgEnvExample : null);
    if (!fs.existsSync(envPath) && envExamplePath) {
      fs.copyFileSync(envExamplePath, envPath);
      envCreated = true;
    }
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  lifecycle.writeFileAtomically(targetPath, JSON.stringify(storyboard, null, 2) + '\n', 'utf8');

  const relOut = path.relative(projectDir, targetPath).replace(/\\/g, '/');
  const displayPath = relOut && !relOut.startsWith('..') ? relOut : targetPath;
  const relPreset = presetInfo
    ? path.relative(projectDir, presetInfo.path).replace(/\\/g, '/')
    : null;

  return {
    ok: true,
    code: 'INIT_OK',
    slug: resolved.slug,
    storyboard_path: displayPath,
    env_created: envCreated,
    preset_applied: relPreset && !relPreset.startsWith('..') ? relPreset : (presetInfo ? path.basename(presetInfo.path) : null),
    config: {
      lang: resolved.lang,
      visual: resolved.visual,
      tts: resolved.tts,
      aspect: resolved.aspect,
      platforms: resolved.platforms
    },
    next_step: `./videogen validate ${displayPath} --json`
  };
}

module.exports = {
  ALLOWED_LANGS,
  ALLOWED_VISUALS,
  ALLOWED_TTS,
  ALLOWED_ASPECTS,
  ALLOWED_PLATFORMS,
  validateSlug,
  loadChannelPreset,
  parsePlatformsCsv,
  buildStarterStoryboard,
  initProject
};

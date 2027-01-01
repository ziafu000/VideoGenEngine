'use strict';

/**
 * Zero-dependency runtime validator for VideoGenEngine v2 storyboards.
 * Mirrors examples/storyboards/schema_v2.json and enforces runtime safety guards:
 * - Top-level structure & section types
 * - shots[] item structure & field types
 * - Enum & numeric range constraints (aspect_ratio, resolution, voice.provider, audio_mix, etc.)
 * - Unresolved `${...}` template placeholder rejection (unless `{ allowPlaceholders: true }`)
 * - Path traversal (`..`, path separators in identifiers, null bytes) rejection
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const catalog = require('./providers/catalog');
const ttsProviders = require('./tts_providers');

const ALLOWED_ASPECT_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:5']);
const ALLOWED_RESOLUTIONS = Object.freeze(['360p', '720p', '1080p', '4k']);
function getAllowedTtsProviders() {
  const allowed = new Set(['auto']);
  for (const p of ttsProviders.listTtsProviders({ includePlanned: true, includeNone: true })) {
    allowed.add(p.id);
    for (const alias of (p.aliases || [])) {
      allowed.add(alias);
    }
  }
  return Array.from(allowed);
}

const ALLOWED_TTS_PROVIDERS = Object.freeze(getAllowedTtsProviders());
const PLANNED_TTS_PROVIDERS = Object.freeze(ttsProviders.getPlannedTtsProviderIds());
const ALLOWED_TTS_BACKENDS = Object.freeze(['auto', 'cuda', 'onnx']);
const ALLOWED_TTS_DEVICES = Object.freeze(['auto', 'cuda', 'cpu']);
const ALLOWED_VISIBILITIES = Object.freeze(['public', 'unlisted', 'private', 'scheduled']);
const ALLOWED_DISTRIBUTION_MODES = Object.freeze(['stage_only', 'cdp_upload']);
const ALLOWED_RENDER_MODES = Object.freeze(['video', 'image']);
const ALLOWED_PACING = Object.freeze(['motion_video', 'static_cuts', 'hard_cuts']);
const ALLOWED_FLOW_MODES = Object.freeze(['text', 'ingredients', 'frames']);
const ALLOWED_INGREDIENT_TYPES = Object.freeze(['character', 'video', 'image']);
const ALLOWED_PREVIZ_STYLES = Object.freeze(['clay', 'lit', 'wireframe', 'lookdev']);
const ALLOWED_PREVIZ_ENVIRONMENTS = Object.freeze(['default', 'studio_light', 'dark_lookdev', 'grid']);
const ALLOWED_PREVIZ_DEVICES = Object.freeze(['auto', 'cuda', 'optix', 'cpu']);
const ALLOWED_MOTION_EFFECTS = Object.freeze(['zoom_in', 'zoom_out', 'pan_left', 'pan_right']);
const ALLOWED_CLOSING_CARD_POSITIONS = Object.freeze(['center', 'bottom']);
const ALLOWED_SUBTITLE_LAYERS = Object.freeze(['bottom', 'top', 'dual']);

const PLACEHOLDER_REGEX = /\$\{[^}]+\}/;
const PATH_TRAVERSAL_SEGMENT_REGEX = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const IDENTIFIER_UNSAFE_REGEX = /\.\.|[\\/\0]/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isPlaceholder(v) {
  return typeof v === 'string' && PLACEHOLDER_REGEX.test(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Validate a parsed storyboard object against the v2 schema and runtime safety constraints.
 *
 * @param {object} sb - Parsed storyboard object
 * @param {object} [options]
 * @param {boolean} [options.allowPlaceholders=false] - Allow unresolved `${...}` placeholders (for template validation)
 * @returns {{ valid: boolean, errors: string[], warnings: string[] }}
 */
function validateStoryboard(sb, options = {}) {
  const allowPlaceholders = Boolean(options && options.allowPlaceholders);
  const errors = [];
  const warnings = [];

  if (!isPlainObject(sb)) {
    errors.push('$: storyboard must be a JSON object');
    return { valid: false, errors, warnings };
  }

  const pushErr = (jsonPath, msg) => errors.push(`${jsonPath}: ${msg}`);
  const pushWarn = (jsonPath, msg) => warnings.push(`${jsonPath}: ${msg}`);

  // 1. Recursive scan for null bytes and unresolved `${...}` template placeholders
  const visited = new Set();
  function walkStrings(node, jsonPath) {
    if (typeof node === 'string') {
      if (node.includes('\0')) {
        pushErr(jsonPath, 'contains forbidden null byte');
      }
      if (!allowPlaceholders && PLACEHOLDER_REGEX.test(node)) {
        const match = node.match(PLACEHOLDER_REGEX);
        pushErr(jsonPath, `unresolved template placeholder "${match ? match[0] : '${...}'}"`);
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walkStrings(node[i], `${jsonPath}[${i}]`);
      }
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (key === '$schema' || key === '_comment') continue;
      walkStrings(val, `${jsonPath}.${key}`);
    }
  }
  walkStrings(sb, '$');

  // Helper checks
  function checkIdentifier(val, jsonPath) {
    if (val === undefined || val === null) return;
    if (typeof val !== 'string' || val.trim().length === 0) {
      pushErr(jsonPath, 'must be a non-empty string');
      return;
    }
    if (val.trim() === '.' || IDENTIFIER_UNSAFE_REGEX.test(val)) {
      pushErr(jsonPath, `contains unsafe path traversal or separator ("${val}")`);
    }
  }

  function checkFilePath(val, jsonPath) {
    if (val === undefined || val === null) return;
    if (typeof val !== 'string') {
      pushErr(jsonPath, 'must be a string path');
      return;
    }
    if (PATH_TRAVERSAL_SEGMENT_REGEX.test(val)) {
      pushErr(jsonPath, `contains unsafe path traversal ("${val}")`);
    }
  }

  function checkEnum(val, allowed, jsonPath, caseInsensitive = false, label = 'invalid value') {
    if (val === undefined || val === null) return;
    if (typeof val !== 'string') {
      pushErr(jsonPath, `must be a string (expected one of: ${allowed.join(', ')})`);
      return;
    }
    if (allowPlaceholders && isPlaceholder(val)) return;
    const candidate = caseInsensitive ? val.trim().toLowerCase() : val.trim();
    const ok = caseInsensitive
      ? allowed.some(a => a.toLowerCase() === candidate)
      : allowed.includes(candidate);
    if (!ok) {
      pushErr(jsonPath, `${label} "${val}" (expected one of: ${allowed.join(', ')})`);
    }
  }

  function checkTtsProvider(val, jsonPath) {
    if (val === undefined || val === null) return;
    if (typeof val !== 'string') {
      pushErr(jsonPath, `must be a string (expected one of: ${getAllowedTtsProviders().join(', ')})`);
      return;
    }
    if (allowPlaceholders && isPlaceholder(val)) return;
    const candidate = val.trim().toLowerCase();
    if (candidate === 'auto' || Boolean(ttsProviders.getTtsProvider(candidate))) {
      return;
    }
    pushErr(jsonPath, `unsupported TTS provider "${val}" (expected one of: ${getAllowedTtsProviders().join(', ')})`);
  }

  function checkNumberRange(val, jsonPath, { min = -Infinity, max = Infinity, exclusiveMin = false, integer = false } = {}) {
    if (val === undefined || val === null) return;
    if (allowPlaceholders && isPlaceholder(val)) return;
    if (!isFiniteNumber(val)) {
      pushErr(jsonPath, `must be a finite number (got ${typeof val})`);
      return;
    }
    if (integer && !Number.isInteger(val)) {
      pushErr(jsonPath, `must be an integer (got ${val})`);
      return;
    }
    if (exclusiveMin ? val <= min : val < min) {
      pushErr(jsonPath, `must be ${exclusiveMin ? '>' : '>='} ${min} (got ${val})`);
    } else if (val > max) {
      pushErr(jsonPath, `must be <= ${max} (got ${val})`);
    }
  }

  function checkBoolean(val, jsonPath) {
    if (val === undefined || val === null) return;
    if (typeof val !== 'boolean') {
      pushErr(jsonPath, `must be a boolean (got ${typeof val})`);
    }
  }

  function checkString(val, jsonPath, { allowNull = true, nonEmpty = false } = {}) {
    if (val === undefined) return;
    if (val === null) {
      if (!allowNull) pushErr(jsonPath, 'must be a string (got null)');
      return;
    }
    if (typeof val !== 'string') {
      pushErr(jsonPath, `must be a string (got ${typeof val})`);
      return;
    }
    if (nonEmpty && val.trim().length === 0) {
      pushErr(jsonPath, 'must be a non-empty string');
    }
  }

  function checkOutputResolution(resObj, jsonPath) {
    if (resObj === undefined || resObj === null) return;
    if (!isPlainObject(resObj)) {
      pushErr(jsonPath, 'must be an object');
      return;
    }
    if (resObj.width === undefined || resObj.width === null) {
      pushErr(`${jsonPath}.width`, 'required integer >= 64');
    } else {
      checkNumberRange(resObj.width, `${jsonPath}.width`, { min: 64, integer: true });
    }
    if (resObj.height === undefined || resObj.height === null) {
      pushErr(`${jsonPath}.height`, 'required integer >= 64');
    } else {
      checkNumberRange(resObj.height, `${jsonPath}.height`, { min: 64, integer: true });
    }
    for (const k of Object.keys(resObj)) {
      if (k !== 'width' && k !== 'height') {
        pushErr(`${jsonPath}.${k}`, 'additionalProperties not allowed');
      }
    }
  }

  function checkPreviz(previzObj, jsonPath) {
    if (previzObj === undefined || previzObj === null) return;
    if (!isPlainObject(previzObj)) {
      pushErr(jsonPath, 'must be an object');
      return;
    }
    checkEnum(previzObj.style, ALLOWED_PREVIZ_STYLES, `${jsonPath}.style`, true);
    checkEnum(previzObj.environment, ALLOWED_PREVIZ_ENVIRONMENTS, `${jsonPath}.environment`, true);
    checkEnum(previzObj.device, ALLOWED_PREVIZ_DEVICES, `${jsonPath}.device`, true);
    checkNumberRange(previzObj.fps, `${jsonPath}.fps`, { min: 0, max: 240, exclusiveMin: true });
    checkNumberRange(previzObj.duration_seconds, `${jsonPath}.duration_seconds`, { min: 0, exclusiveMin: true });
    checkNumberRange(previzObj.samples, `${jsonPath}.samples`, { min: 1, integer: true });
    checkNumberRange(previzObj.width, `${jsonPath}.width`, { min: 64, integer: true });
    checkNumberRange(previzObj.height, `${jsonPath}.height`, { min: 64, integer: true });
    checkNumberRange(previzObj.seed, `${jsonPath}.seed`, { integer: true });
    checkNumberRange(previzObj.timeout_ms, `${jsonPath}.timeout_ms`, { min: 1000, integer: true });
    checkBoolean(previzObj.denoise, `${jsonPath}.denoise`);
    checkBoolean(previzObj.resume, `${jsonPath}.resume`);
    checkBoolean(previzObj.export_keyframes, `${jsonPath}.export_keyframes`);
    checkBoolean(previzObj.export_depth, `${jsonPath}.export_depth`);
    if (previzObj.backdrop_color !== undefined && previzObj.backdrop_color !== null) {
      if (typeof previzObj.backdrop_color !== 'string') {
        pushErr(`${jsonPath}.backdrop_color`, 'must be a #RRGGBB hex string');
      } else if (!(allowPlaceholders && isPlaceholder(previzObj.backdrop_color)) && !/^#[0-9A-Fa-f]{6}$/.test(previzObj.backdrop_color)) {
        pushErr(`${jsonPath}.backdrop_color`, `invalid hex color "${previzObj.backdrop_color}" (expected #RRGGBB)`);
      }
    }
    if (previzObj.assets !== undefined) {
      if (!Array.isArray(previzObj.assets)) {
        pushErr(`${jsonPath}.assets`, 'must be an array');
      } else {
        for (let i = 0; i < previzObj.assets.length; i++) {
          const asset = previzObj.assets[i];
          const aPath = `${jsonPath}.assets[${i}]`;
          if (!isPlainObject(asset)) {
            pushErr(aPath, 'must be an object');
            continue;
          }
          checkFilePath(asset.path, `${aPath}.path`);
          checkFilePath(asset.forma_file, `${aPath}.forma_file`);
        }
      }
    }
  }

  // 2. Top-level section types
  const objectSections = [
    'project', 'geometry', 'timeline', 'voice', 'voice_profiles', 'visuals',
    'subtitles', 'audio_mix', 'previz', 'title_card', 'closing_card',
    'thumbnail', 'distribution', 'youtube', 'facebook', 'tiktok', 'output_resolution'
  ];
  for (const sec of objectSections) {
    if (sb[sec] !== undefined && sb[sec] !== null && !isPlainObject(sb[sec])) {
      pushErr(`$.${sec}`, 'must be an object');
    }
  }

  if (sb.characters !== undefined && !Array.isArray(sb.characters)) {
    pushErr('$.characters', 'must be an array');
  }
  if (sb.shorts !== undefined && !Array.isArray(sb.shorts)) {
    pushErr('$.shorts', 'must be an array');
  }

  // 3. Top-level identifiers, paths, enums & scalars
  checkIdentifier(sb.project_name, '$.project_name');
  checkIdentifier(sb.series_id, '$.series_id');
  checkIdentifier(sb.output_filename, '$.output_filename');
  checkIdentifier(sb.clean_output_filename, '$.clean_output_filename');
  checkIdentifier(sb.motion_output_filename, '$.motion_output_filename');

  checkEnum(sb.aspect_ratio, ALLOWED_ASPECT_RATIOS, '$.aspect_ratio');
  checkEnum(sb.ratio, ALLOWED_ASPECT_RATIOS, '$.ratio');
  checkEnum(sb.resolution, ALLOWED_RESOLUTIONS, '$.resolution', true);
  checkTtsProvider(sb.tts_provider, '$.tts_provider');
  checkEnum(sb.render_mode, ALLOWED_RENDER_MODES, '$.render_mode', true);
  checkEnum(sb.pacing, ALLOWED_PACING, '$.pacing', true);
  checkEnum(sb.flow_mode, ALLOWED_FLOW_MODES, '$.flow_mode', true);

  checkBoolean(sb.tts, '$.tts');
  checkBoolean(sb.hardsub, '$.hardsub');
  checkNumberRange(sb.fps, '$.fps', { min: 0, max: 240, exclusiveMin: true });
  checkNumberRange(sb.clip_duration, '$.clip_duration', { min: 0, exclusiveMin: true });
  checkNumberRange(sb.xfade_duration, '$.xfade_duration', { min: 0 });
  checkNumberRange(sb.bgm_volume, '$.bgm_volume', { min: 0, max: 5 });
  checkNumberRange(sb.sfx_volume, '$.sfx_volume', { min: 0, max: 5 });
  checkNumberRange(sb.bgm_start_sec, '$.bgm_start_sec', { min: 0 });
  checkFilePath(sb.bgm_path, '$.bgm_path');
  checkFilePath(sb.bgm, '$.bgm');
  checkFilePath(sb.audio_master, '$.audio_master');

  if (isPlainObject(sb.output_resolution)) {
    checkOutputResolution(sb.output_resolution, '$.output_resolution');
  }

  // 4. Section validations
  if (isPlainObject(sb.project)) {
    checkIdentifier(sb.project.id, '$.project.id');
    checkEnum(sb.project.aspect_ratio, ALLOWED_ASPECT_RATIOS, '$.project.aspect_ratio');
    checkEnum(sb.project.resolution, ALLOWED_RESOLUTIONS, '$.project.resolution', true);
    checkBoolean(sb.project.tts, '$.project.tts');
    checkBoolean(sb.project.hardsub, '$.project.hardsub');
    checkNumberRange(sb.project.duration_per_clip, '$.project.duration_per_clip', { min: 0, exclusiveMin: true });
  }

  if (isPlainObject(sb.geometry)) {
    checkEnum(sb.geometry.aspect_ratio, ALLOWED_ASPECT_RATIOS, '$.geometry.aspect_ratio');
    checkEnum(sb.geometry.resolution, ALLOWED_RESOLUTIONS, '$.geometry.resolution', true);
    checkNumberRange(sb.geometry.fps, '$.geometry.fps', { min: 0, max: 240, exclusiveMin: true });
    checkOutputResolution(sb.geometry.output_resolution, '$.geometry.output_resolution');
  }

  if (isPlainObject(sb.timeline)) {
    checkNumberRange(sb.timeline.shots_count, '$.timeline.shots_count', { min: 0, integer: true });
    checkNumberRange(sb.timeline.duration_per_shot_sec, '$.timeline.duration_per_shot_sec', { min: 0, exclusiveMin: true });
    checkBoolean(sb.timeline.probe_audio, '$.timeline.probe_audio');
    checkNumberRange(sb.timeline.drift_tolerance_sec, '$.timeline.drift_tolerance_sec', { min: 0 });
    checkNumberRange(sb.timeline.total_duration_sec, '$.timeline.total_duration_sec', { min: 0, exclusiveMin: true });
  }

  if (isPlainObject(sb.voice)) {
    checkTtsProvider(sb.voice.provider, '$.voice.provider');
    checkString(sb.voice.model, '$.voice.model');
    checkString(sb.voice.profile, '$.voice.profile');
    checkString(sb.voice.voice, '$.voice.voice');
    checkString(sb.voice.speaker, '$.voice.speaker');
    checkString(sb.voice.voice_design, '$.voice.voice_design');
    checkString(sb.voice.instruct, '$.voice.instruct');
    checkString(sb.voice.language, '$.voice.language');
    checkString(sb.voice.lang_code, '$.voice.lang_code');
    checkString(sb.voice.ref_text, '$.voice.ref_text');
    checkEnum(sb.voice.backend, ALLOWED_TTS_BACKENDS, '$.voice.backend', true, 'unsupported TTS backend');
    checkEnum(sb.voice.device, ALLOWED_TTS_DEVICES, '$.voice.device', true, 'unsupported TTS device');
    checkNumberRange(sb.voice.speed, '$.voice.speed', { min: 0, max: 4, exclusiveMin: true });
    checkNumberRange(sb.voice.temperature, '$.voice.temperature', { min: 0, max: 2 });
    checkNumberRange(sb.voice.seed, '$.voice.seed', { integer: true });
    checkNumberRange(sb.voice.target_density_wps, '$.voice.target_density_wps', { min: 0, exclusiveMin: true });
    checkBoolean(sb.voice.watermark, '$.voice.watermark');
    checkBoolean(sb.voice.apply_watermark, '$.voice.apply_watermark');
    checkBoolean(sb.voice.studio_eq, '$.voice.studio_eq');
    checkFilePath(sb.voice.ref_audio, '$.voice.ref_audio');
    if (sb.voice.settings !== undefined && sb.voice.settings !== null) {
      if (!isPlainObject(sb.voice.settings)) {
        pushErr('$.voice.settings', 'must be an object');
      } else {
        checkString(sb.voice.settings.model, '$.voice.settings.model');
        checkString(sb.voice.settings.speaker, '$.voice.settings.speaker');
        checkString(sb.voice.settings.voice, '$.voice.settings.voice');
        checkString(sb.voice.settings.voice_design, '$.voice.settings.voice_design');
        checkString(sb.voice.settings.instruct, '$.voice.settings.instruct');
        checkString(sb.voice.settings.lang_code, '$.voice.settings.lang_code');
        checkString(sb.voice.settings.ref_text, '$.voice.settings.ref_text');
        checkEnum(sb.voice.settings.backend, ALLOWED_TTS_BACKENDS, '$.voice.settings.backend', true, 'unsupported TTS backend');
        checkEnum(sb.voice.settings.device, ALLOWED_TTS_DEVICES, '$.voice.settings.device', true, 'unsupported TTS device');
        checkFilePath(sb.voice.settings.ref_audio, '$.voice.settings.ref_audio');
        checkNumberRange(sb.voice.settings.speed, '$.voice.settings.speed', { min: 0, max: 4, exclusiveMin: true });
        checkNumberRange(sb.voice.settings.temperature, '$.voice.settings.temperature', { min: 0, max: 2 });
        checkNumberRange(sb.voice.settings.seed, '$.voice.settings.seed', { integer: true });
        checkBoolean(sb.voice.settings.watermark, '$.voice.settings.watermark');
        checkBoolean(sb.voice.settings.apply_watermark, '$.voice.settings.apply_watermark');
      }
    }
  }

  if (isPlainObject(sb.voice_profiles)) {
    for (const [speaker, prof] of Object.entries(sb.voice_profiles)) {
      const pPath = `$.voice_profiles.${speaker}`;
      if (!isPlainObject(prof)) {
        pushErr(pPath, 'must be an object');
        continue;
      }
      checkString(prof.voice, `${pPath}.voice`, { allowNull: false, nonEmpty: true });
      checkString(prof.voiceName, `${pPath}.voiceName`, { allowNull: false, nonEmpty: true });
      checkString(prof.voice_name, `${pPath}.voice_name`, { allowNull: false, nonEmpty: true });
      checkString(prof.searchKey, `${pPath}.searchKey`, { allowNull: false, nonEmpty: true });
      checkString(prof.search_key, `${pPath}.search_key`, { allowNull: false, nonEmpty: true });
      checkNumberRange(prof.speed, `${pPath}.speed`, { min: 0, max: 4, exclusiveMin: true });
      checkNumberRange(prof.stability, `${pPath}.stability`, { min: 0, max: 100 });
      checkNumberRange(prof.similarity, `${pPath}.similarity`, { min: 0, max: 100 });
      checkNumberRange(prof.style, `${pPath}.style`, { min: 0, max: 100 });
    }
  }

  if (isPlainObject(sb.subtitles)) {
    checkBoolean(sb.subtitles.enabled, '$.subtitles.enabled');
    checkBoolean(sb.subtitles.hardsub, '$.subtitles.hardsub');
    checkBoolean(sb.subtitles.export_vtt, '$.subtitles.export_vtt');
    checkNumberRange(sb.subtitles.dialogueFontSize, '$.subtitles.dialogueFontSize', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.subtitles.protocolFontSize, '$.subtitles.protocolFontSize', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.subtitles.dialogueMarginV, '$.subtitles.dialogueMarginV', { min: 0 });
    checkNumberRange(sb.subtitles.protocolMarginV, '$.subtitles.protocolMarginV', { min: 0 });
  }

  if (isPlainObject(sb.audio_mix)) {
    checkNumberRange(sb.audio_mix.voice_volume, '$.audio_mix.voice_volume', { min: 0, max: 5 });
    checkNumberRange(sb.audio_mix.sfx_volume, '$.audio_mix.sfx_volume', { min: 0, max: 5 });
    checkNumberRange(sb.audio_mix.ambient_volume, '$.audio_mix.ambient_volume', { min: 0, max: 5 });
    checkNumberRange(sb.audio_mix.bgm_volume, '$.audio_mix.bgm_volume', { min: 0, max: 5 });
    checkNumberRange(sb.audio_mix.bgm_start_sec, '$.audio_mix.bgm_start_sec', { min: 0 });
    checkNumberRange(sb.audio_mix.bgm_fade_in, '$.audio_mix.bgm_fade_in', { min: 0 });
    checkNumberRange(sb.audio_mix.bgm_fade_out, '$.audio_mix.bgm_fade_out', { min: 0 });
    checkNumberRange(sb.audio_mix.sfx_lowpass_hz, '$.audio_mix.sfx_lowpass_hz', { min: 0 });
    checkFilePath(sb.audio_mix.bgm_path, '$.audio_mix.bgm_path');

    if (sb.audio_mix.normalize !== undefined && sb.audio_mix.normalize !== null) {
      if (typeof sb.audio_mix.normalize === 'boolean') {
        // valid
      } else if (isPlainObject(sb.audio_mix.normalize)) {
        const norm = sb.audio_mix.normalize;
        checkBoolean(norm.enabled, '$.audio_mix.normalize.enabled');
        checkNumberRange(norm.target_lufs, '$.audio_mix.normalize.target_lufs', { min: -70, max: -5 });
        checkNumberRange(norm.true_peak_dbtp, '$.audio_mix.normalize.true_peak_dbtp', { min: -9, max: 0 });
        checkNumberRange(norm.lra, '$.audio_mix.normalize.lra', { min: 1, max: 50 });
      } else {
        pushErr('$.audio_mix.normalize', 'must be a boolean or an object');
      }
    }
  }

  checkPreviz(sb.previz, '$.previz');

  if (Array.isArray(sb.characters)) {
    for (let i = 0; i < sb.characters.length; i++) {
      const ch = sb.characters[i];
      const cPath = `$.characters[${i}]`;
      if (!isPlainObject(ch)) {
        pushErr(cPath, 'must be an object');
        continue;
      }
      if (typeof ch.name !== 'string' || ch.name.trim().length === 0) {
        pushErr(`${cPath}.name`, 'required non-empty string');
      }
    }
  }

  if (isPlainObject(sb.title_card)) {
    checkFilePath(sb.title_card.font_path, '$.title_card.font_path');
    checkFilePath(sb.title_card.subtitle_font_path, '$.title_card.subtitle_font_path');
    checkFilePath(sb.title_card.logo_path, '$.title_card.logo_path');
    checkFilePath(sb.title_card.logoPath, '$.title_card.logoPath');
    checkNumberRange(sb.title_card.start, '$.title_card.start', { min: 0 });
    checkNumberRange(sb.title_card.end, '$.title_card.end', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.title_card.fade, '$.title_card.fade', { min: 0 });
    checkNumberRange(sb.title_card.font_size, '$.title_card.font_size', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.title_card.subtitle_font_size, '$.title_card.subtitle_font_size', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.title_card.logo_height, '$.title_card.logo_height', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.title_card.logo_gap, '$.title_card.logo_gap', { min: 0 });
    checkBoolean(sb.title_card.scrim, '$.title_card.scrim');
    checkNumberRange(sb.title_card.scrim_opacity, '$.title_card.scrim_opacity', { min: 0, max: 1 });
  }

  if (isPlainObject(sb.closing_card)) {
    checkFilePath(sb.closing_card.font_path, '$.closing_card.font_path');
    checkNumberRange(sb.closing_card.start, '$.closing_card.start', { min: 0 });
    checkNumberRange(sb.closing_card.end, '$.closing_card.end', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.closing_card.duration, '$.closing_card.duration', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.closing_card.fade, '$.closing_card.fade', { min: 0 });
    checkNumberRange(sb.closing_card.font_size, '$.closing_card.font_size', { min: 0, exclusiveMin: true });
    checkEnum(sb.closing_card.position, ALLOWED_CLOSING_CARD_POSITIONS, '$.closing_card.position', true);
    checkBoolean(sb.closing_card.box, '$.closing_card.box');
    checkNumberRange(sb.closing_card.max_chars_per_line, '$.closing_card.max_chars_per_line', { min: 8, integer: true });
  }

  if (isPlainObject(sb.visuals)) {
    checkString(sb.visuals.provider, '$.visuals.provider', { allowNull: false, nonEmpty: true });
  }

  if (isPlainObject(sb.distribution)) {
    checkEnum(sb.distribution.mode, ALLOWED_DISTRIBUTION_MODES, '$.distribution.mode', true, 'invalid distribution mode');
    if (sb.distribution.targets !== undefined) {
      if (!Array.isArray(sb.distribution.targets)) {
        pushErr('$.distribution.targets', 'must be an array of non-empty strings');
      } else {
        for (let i = 0; i < sb.distribution.targets.length; i++) {
          if (typeof sb.distribution.targets[i] !== 'string' || sb.distribution.targets[i].trim().length === 0) {
            pushErr(`$.distribution.targets[${i}]`, 'must be a non-empty string');
          }
        }
      }
    }
  }

  if (isPlainObject(sb.youtube)) {
    checkEnum(sb.youtube.visibility, ALLOWED_VISIBILITIES, '$.youtube.visibility', true);
  }

  if (Array.isArray(sb.shorts)) {
    for (let i = 0; i < sb.shorts.length; i++) {
      const sh = sb.shorts[i];
      const shPath = `$.shorts[${i}]`;
      if (!isPlainObject(sh)) {
        pushErr(shPath, 'must be an object');
        continue;
      }
      checkIdentifier(sh.id, `${shPath}.id`);
      checkNumberRange(sh.duration, `${shPath}.duration`, { min: 0, exclusiveMin: true });
    }
  }

  // 5. Shots array validation
  if (sb.shots === undefined) {
    if (!Array.isArray(sb.characters) && !isPlainObject(sb.thumbnail)) {
      pushErr('$.shots', 'must be an array');
    }
  } else if (!Array.isArray(sb.shots)) {
    pushErr('$.shots', 'must be an array');
  } else {
    if (sb.shots.length === 0) {
      pushWarn('$.shots', 'storyboard contains no shots');
    }
    const seenShotIds = new Set();
    for (let i = 0; i < sb.shots.length; i++) {
      const shot = sb.shots[i];
      const sPath = `$.shots[${i}]`;
      if (!isPlainObject(shot)) {
        pushErr(sPath, 'must be an object');
        continue;
      }
      if (shot.id !== undefined) {
        checkIdentifier(shot.id, `${sPath}.id`);
        if (typeof shot.id === 'string' && shot.id.trim()) {
          if (seenShotIds.has(shot.id)) {
            pushWarn(`${sPath}.id`, `duplicate shot id "${shot.id}"`);
          }
          seenShotIds.add(shot.id);
        }
      }

      checkNumberRange(shot.duration, `${sPath}.duration`, { min: 0, exclusiveMin: true });
      checkNumberRange(shot.duration_sec, `${sPath}.duration_sec`, { min: 0, exclusiveMin: true });
      checkNumberRange(shot.duration_seconds, `${sPath}.duration_seconds`, { min: 0, exclusiveMin: true });

      checkString(shot.dialogue, `${sPath}.dialogue`);
      checkString(shot.speaker, `${sPath}.speaker`);
      checkString(shot.prompt, `${sPath}.prompt`);
      checkString(shot.flow_prompt, `${sPath}.flow_prompt`);
      checkString(shot.image_prompt, `${sPath}.image_prompt`);
      checkString(shot.text, `${sPath}.text`);
      checkString(shot.subtitles, `${sPath}.subtitles`);
      checkString(shot.vietnamese_subtitles, `${sPath}.vietnamese_subtitles`);
      checkEnum(shot.subtitle_layer, ALLOWED_SUBTITLE_LAYERS, `${sPath}.subtitle_layer`, true);
      checkEnum(shot.motion_effect, ALLOWED_MOTION_EFFECTS, `${sPath}.motion_effect`, true);
      checkIdentifier(shot.clause_id, `${sPath}.clause_id`);
      checkBoolean(shot.is_clause_start, `${sPath}.is_clause_start`);
      checkNumberRange(shot.sub_cut_index, `${sPath}.sub_cut_index`, { min: 1, integer: true });

      checkFilePath(shot.image, `${sPath}.image`);
      checkFilePath(shot.reference_video, `${sPath}.reference_video`);
      checkFilePath(shot.first_frame, `${sPath}.first_frame`);
      checkFilePath(shot.last_frame, `${sPath}.last_frame`);
      checkFilePath(shot.extend_from, `${sPath}.extend_from`);
      checkFilePath(shot.source_video, `${sPath}.source_video`);
      checkFilePath(shot.video, `${sPath}.video`);
      checkBoolean(shot.strip_audio, `${sPath}.strip_audio`);
      checkString(shot.previous_interaction_id, `${sPath}.previous_interaction_id`);
      if (shot.open_media_id !== undefined && shot.open_media_id !== null) {
        if (typeof shot.open_media_id !== 'string' || shot.open_media_id.trim().length === 0) {
          pushErr(`${sPath}.open_media_id`, 'must be a non-empty string');
        } else if (shot.open_media_id.includes('\\') || shot.open_media_id.includes('..') || shot.open_media_id.startsWith('/')) {
          pushErr(`${sPath}.open_media_id`, `contains unsafe path traversal ("${shot.open_media_id}")`);
        }
      }
      checkEnum(shot.aspect_ratio, ALLOWED_ASPECT_RATIOS, `${sPath}.aspect_ratio`);
      checkEnum(shot.ratio, ALLOWED_ASPECT_RATIOS, `${sPath}.ratio`);
      checkEnum(shot.resolution, ALLOWED_RESOLUTIONS, `${sPath}.resolution`, true);

      if (shot.voice !== undefined && shot.voice !== null) {
        if (!isPlainObject(shot.voice)) {
          pushErr(`${sPath}.voice`, 'must be an object');
        } else {
          checkString(shot.voice.text, `${sPath}.voice.text`);
          checkString(shot.voice.speaker, `${sPath}.voice.speaker`);
          checkString(shot.voice.voice, `${sPath}.voice.voice`);
          checkString(shot.voice.profile, `${sPath}.voice.profile`);
          checkString(shot.voice.voice_design, `${sPath}.voice.voice_design`);
          checkString(shot.voice.instruct, `${sPath}.voice.instruct`);
          checkString(shot.voice.language, `${sPath}.voice.language`);
          checkString(shot.voice.lang_code, `${sPath}.voice.lang_code`);
          checkString(shot.voice.ref_text, `${sPath}.voice.ref_text`);
          checkFilePath(shot.voice.ref_audio, `${sPath}.voice.ref_audio`);
          checkNumberRange(shot.voice.speed, `${sPath}.voice.speed`, { min: 0, max: 4, exclusiveMin: true });
          checkNumberRange(shot.voice.temperature, `${sPath}.voice.temperature`, { min: 0, max: 2 });
          checkNumberRange(shot.voice.seed, `${sPath}.voice.seed`, { integer: true });
          checkNumberRange(shot.voice.voice_delay_sec, `${sPath}.voice.voice_delay_sec`, { min: 0 });
        }
      }

      if (shot.audio !== undefined && shot.audio !== null) {
        if (!isPlainObject(shot.audio)) {
          pushErr(`${sPath}.audio`, 'must be an object');
        } else {
          checkString(shot.audio.voiceover, `${sPath}.audio.voiceover`);
          checkString(shot.audio.sub_text, `${sPath}.audio.sub_text`);
          checkEnum(shot.audio.sub_layer, ALLOWED_SUBTITLE_LAYERS, `${sPath}.audio.sub_layer`, true);
          checkIdentifier(shot.audio.clause_id, `${sPath}.audio.clause_id`);
          checkIdentifier(shot.audio.shared_from, `${sPath}.audio.shared_from`);
          checkFilePath(shot.audio.file, `${sPath}.audio.file`);
          checkNumberRange(shot.audio.voice_delay_sec, `${sPath}.audio.voice_delay_sec`, { min: 0 });
          checkNumberRange(shot.audio.voice_duration, `${sPath}.audio.voice_duration`, { min: 0 });
        }
      }

      if (shot.characters !== undefined) {
        if (!Array.isArray(shot.characters)) {
          pushErr(`${sPath}.characters`, 'must be an array of strings');
        } else {
          for (let j = 0; j < shot.characters.length; j++) {
            if (typeof shot.characters[j] !== 'string' || shot.characters[j].trim().length === 0) {
              pushErr(`${sPath}.characters[${j}]`, 'must be a non-empty string');
            }
          }
        }
      }

      if (shot.ingredients !== undefined) {
        if (!Array.isArray(shot.ingredients)) {
          pushErr(`${sPath}.ingredients`, 'must be an array');
        } else {
          for (let j = 0; j < shot.ingredients.length; j++) {
            const ing = shot.ingredients[j];
            const iPath = `${sPath}.ingredients[${j}]`;
            if (typeof ing === 'string') {
              if (ing.trim().length === 0) pushErr(iPath, 'must be a non-empty string');
            } else if (isPlainObject(ing)) {
              checkEnum(ing.type, ALLOWED_INGREDIENT_TYPES, `${iPath}.type`, true);
              checkFilePath(ing.path, `${iPath}.path`);
              checkString(ing.name, `${iPath}.name`, { allowNull: false, nonEmpty: true });
            } else {
              pushErr(iPath, 'must be a string or an ingredient object');
            }
          }
        }
      }

      checkPreviz(shot.previz, `${sPath}.previz`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings
  };
}

/**
 * Validate a storyboard and throw a detailed Error listing every field-level JSON path violation.
 *
 * @param {object} sb - Parsed storyboard object
 * @param {string} [context='storyboard'] - File path or label for error reporting
 * @param {object} [options={}] - Validation options forwarded to validateStoryboard
 * @returns {object} The validated storyboard object
 */
function assertValidStoryboard(sb, context = 'storyboard', options = {}) {
  const result = validateStoryboard(sb, options);
  if (!result.valid) {
    const label = context || 'storyboard';
    const details = result.errors.map(e => `  - ${e}`).join('\n');
    const err = new Error(`Invalid storyboard (${label}):\n${details}`);
    err.validationErrors = result.errors;
    err.validationWarnings = result.warnings;
    throw err;
  }
  return sb;
}

/**
 * Convert legacy JSONPath-like string (e.g. "$.shots[0].voice.text") to RFC 6901 JSON Pointer ("/shots/0/voice/text").
 * @param {string} legacyPath
 * @returns {string}
 */
function toJsonPointer(legacyPath) {
  const raw = String(legacyPath || '$').trim();
  if (!raw || raw === '$') return '';
  let rest = raw.startsWith('$') ? raw.slice(1) : raw;
  const tokens = [];
  const tokenRe = /\.([^.[\]]+)|\[(\d+)\]/g;
  let m;
  while ((m = tokenRe.exec(rest)) !== null) {
    const seg = m[1] !== undefined ? m[1] : m[2];
    tokens.push(seg.replace(/~/g, '~0').replace(/\//g, '~1'));
  }
  return tokens.length > 0 ? '/' + tokens.join('/') : '';
}

function parseLegacyFinding(rawMessage, severity) {
  const str = String(rawMessage || '');
  const colonIdx = str.indexOf(': ');
  const legacyPath = colonIdx > 0 && str.startsWith('$') ? str.slice(0, colonIdx) : '$';
  const message = colonIdx > 0 && str.startsWith('$') ? str.slice(colonIdx + 2) : str;
  const pointer = toJsonPointer(legacyPath);

  let code = severity === 'error' ? 'SCHEMA_ERROR' : 'SCHEMA_WARNING';
  let fixHint = `Fix the value at ${pointer || '/'} to match examples/storyboards/schema_v2.json.`;

  if (/unresolved template placeholder/i.test(message)) {
    code = 'UNRESOLVED_PLACEHOLDER';
    fixHint = `Replace the \${...} template placeholder at ${pointer || '/'} with a concrete value (or pass --allow-placeholders only when checking templates).`;
  } else if (/unsafe path traversal|forbidden null byte/i.test(message)) {
    code = 'UNSAFE_PATH';
    fixHint = `Use a safe relative path or alphanumeric/underscore/hyphen identifier without "..", "/", "\\\\", or null bytes at ${pointer || '/'}.`;
  } else if (/unsupported TTS provider/i.test(message)) {
    code = 'UNSUPPORTED_TTS_PROVIDER';
    fixHint = `Set ${pointer || '/voice/provider'} to one of: ${getAllowedTtsProviders().join(', ')}.`;
  } else if (/duplicate shot id/i.test(message)) {
    code = 'DUPLICATE_SHOT_ID';
    fixHint = `Assign a unique "id" to each item in /shots (e.g. shot_01, shot_02).`;
  } else if (/contains no shots/i.test(message)) {
    code = 'EMPTY_SHOTS';
    fixHint = 'Add at least one shot entry to /shots before rendering.';
  }

  return {
    code,
    severity,
    path: pointer || '/',
    message,
    fix_hint: fixHint
  };
}

function resolveSafeLocalAsset(rawPath, baseDir, sbDir) {
  if (typeof rawPath !== 'string') return { ok: true, skipped: true };
  const trimmed = rawPath.trim();
  if (!trimmed || PLACEHOLDER_REGEX.test(trimmed)) return { ok: true, skipped: true };
  if (/^https?:\/\//i.test(trimmed)) return { ok: true, skipped: true };
  if (PATH_TRAVERSAL_SEGMENT_REGEX.test(trimmed) || trimmed.includes('\0')) {
    return { ok: false, unsafe: true, resolved: null };
  }
  const candidates = [];
  if (path.isAbsolute(trimmed)) {
    candidates.push(path.resolve(trimmed));
  } else {
    candidates.push(path.resolve(baseDir, trimmed));
    if (sbDir && path.resolve(sbDir) !== path.resolve(baseDir)) {
      candidates.push(path.resolve(sbDir, trimmed));
    }
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return { ok: true, resolved: cand };
    }
  }
  return { ok: false, unsafe: false, resolved: candidates[0] || trimmed };
}

function extractShotNarration(shot) {
  if (!shot || typeof shot !== 'object') return { text: '', pointerSuffix: '/voice/text' };
  const candidates = [
    { val: shot.voice && typeof shot.voice === 'object' ? shot.voice.text : null, pointerSuffix: '/voice/text' },
    { val: shot.dialogue, pointerSuffix: '/dialogue' },
    { val: shot.audio && typeof shot.audio === 'object' ? shot.audio.voiceover : null, pointerSuffix: '/audio/voiceover' },
    { val: shot.text, pointerSuffix: '/text' }
  ];
  for (const c of candidates) {
    if (typeof c.val === 'string' && c.val.trim()) {
      const trimmed = c.val.trim();
      if (/^\[(?:SILENCE|NONE|SFX|MUSIC)\]$/i.test(trimmed)) {
        return { text: '', pointerSuffix: c.pointerSuffix };
      }
      return { text: trimmed, pointerSuffix: c.pointerSuffix };
    }
  }
  return { text: '', pointerSuffix: '/voice/text' };
}

// Only probe regular local audio files. Disable nested network protocols and playlists.
function audioSeconds(file, projectDir, sbDir) {
  const asset = resolveSafeLocalAsset(file, projectDir, sbDir);
  if (!asset.ok || !asset.resolved) return null;
  try {
    if (!fs.statSync(asset.resolved).isFile()) return null;
    const result = require('node:child_process').spawnSync('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist',
      'wav,mp3,flac,ogg,aac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
      '-show_entries', 'format=duration', '-of', 'csv=p=0', asset.resolved
    ], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 8192 });
    const seconds = Number(result.stdout);
    return result.status === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null; // Missing probe or asset removed during validation.
  }
}

function checkTimeline(sb, shots, durations, warnings, projectDir, sbDir, checkAssets) {
  const timeline = sb.timeline || {};
  const probe = checkAssets && timeline.probe_audio === true;
  if (!shots.length || (!probe && !timeline.total_duration_sec)) return;
  if (durations.some(d => !Number.isFinite(d) || d <= 0)) return;
  const tolerance = timeline.drift_tolerance_sec ?? 1.5;
  // Mirror the compositor's short-clip overlap cap for explicit crossfades.
  const shortest = durations.reduce((a, b) => Math.min(a, b));
  const overlap = Math.min(Math.max(0, sb.xfade_duration || 0), Math.max(0.05, shortest / 2 - 0.05));
  let total = 0;
  const ends = durations.map((duration, i) => {
    total += duration - (i ? overlap : 0);
    return total;
  });

  function compare(actual, target, source, index) {
    if (!Number.isFinite(target) || target <= 0) return;
    const delta = Number((actual - target).toFixed(6));
    if (Math.abs(delta) <= tolerance) return;
    const crossing = ends.findIndex(end => end > target);
    const i = index ?? (crossing < 0 ? shots.length - 1 : crossing);
    const pointer = '/shots/' + i;
    warnings.push({
      code: source === 'timeline.total_duration_sec' ? 'TIMELINE_DRIFT' : 'AUDIO_DRIFT',
      severity: 'warning', path: pointer, jsonPath: '$.shots[' + i + ']',
      shot_index: i, scene_id: shots[i].scene_id ?? shots[i].id ?? i,
      delta_sec: delta, actual_sec: Number(actual.toFixed(6)), target_sec: target,
      message: 'Visual duration differs from ' + source + ' by ' + delta + 's.',
      fix_hint: (delta > 0 ? 'Trim ' : 'Extend ') + Math.abs(delta) +
        's of visual duration starting at ' + pointer + ' to match ' + source + '.'
    });
  }

  compare(total, timeline.total_duration_sec, 'timeline.total_duration_sec');
  if (!probe) return;
  compare(total, audioSeconds(sb.audio_master, projectDir, sbDir), 'audio_master');
  shots.forEach((shot, i) => {
    compare(durations[i], audioSeconds(shot.audio?.file, projectDir, sbDir), 'shot.audio.file', i);
  });
}

function countWords(text) {
  const cleaned = String(text || '')
    .replace(/\{\\[^}]+\}/g, ' ')
    .replace(/\\N/g, ' ')
    .replace(/\[[^\]]+\]/g, ' ')
    .trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function isPodcastShortClipSpec(sb) {
  return Boolean(
    isPlainObject(sb) &&
    !Array.isArray(sb.shots) &&
    typeof sb.source_video === 'string' &&
    (isPlainObject(sb.framing) || Array.isArray(sb.scenes) || Array.isArray(sb.subtitles))
  );
}

/**
 * Small-model-friendly zero-side-effect linter & validator for v2 storyboards.
 * Combines schema/runtime validation with local asset checks, WPS pacing overflow,
 * video prompt guardrail checks, channel alias verification, and opt-in TTS hints.
 *
 * @param {object} sb
 * @param {object} [options]
 * @param {boolean} [options.allowPlaceholders=false]
 * @param {string} [options.storyboardPath]
 * @param {string} [options.projectDir]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {boolean} [options.checkAssets=true]
 * @returns {{ ok: boolean, valid: boolean, code: string, storyboard: string|null, errors: object[], warnings: object[], summary: object, next_step: string }}
 */
function lintStoryboard(sb, options = {}) {
  const allowPlaceholders = Boolean(options && options.allowPlaceholders);
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
  const storyboardPath = (options && options.storyboardPath) || null;
  const sbDir = storyboardPath ? path.dirname(path.resolve(storyboardPath)) : projectDir;
  const env = (options && options.env) || process.env;
  const checkAssets = options && options.checkAssets !== undefined ? Boolean(options.checkAssets) : true;

  if (isPodcastShortClipSpec(sb)) {
    const relLabel = storyboardPath ? path.relative(projectDir, path.resolve(storyboardPath)).replace(/\\/g, '/') : '<clip_spec.json>';
    const displaySb = relLabel && !relLabel.startsWith('..') ? relLabel : (storyboardPath || '<clip_spec.json>');
    return {
      ok: false,
      valid: false,
      code: 'PODCAST_SHORT_CLIP_SPEC',
      storyboard: displaySb,
      errors: [{
        code: 'PODCAST_SHORT_CLIP_SPEC',
        severity: 'error',
        path: '/',
        message: 'Detected a ./videogen podcast-short clip spec (source_video/framing/subtitles[]), not a schema_v2 storyboard.',
        fix_hint: `This file is a ./videogen podcast-short clip spec, not a v2 storyboard. Run: ./videogen podcast-short ${displaySb}`
      }],
      warnings: [],
      summary: { error_count: 1, warning_count: 0, shots_count: 0 },
      next_step: `./videogen podcast-short ${displaySb}`
    };
  }

  const base = validateStoryboard(sb, { allowPlaceholders });
  const errors = base.errors.map(e => parseLegacyFinding(e, 'error'));
  const warnings = base.warnings.map(w => parseLegacyFinding(w, 'warning'));

  if (!isPlainObject(sb)) {
    return {
      ok: false,
      valid: false,
      code: 'VALIDATION_FAILED',
      storyboard: storyboardPath,
      errors,
      warnings,
      summary: { error_count: errors.length, warning_count: warnings.length, shots_count: 0 },
      next_step: 'Provide a valid JSON object matching examples/storyboards/schema_v2.json.'
    };
  }

  const pushFinding = (list, item) => list.push(item);

  // 1. Local asset existence checks
  if (checkAssets) {
    const checkAssetRef = (val, jsonPointer, legacyPath, { required = true, fixHint } = {}) => {
      if (typeof val !== 'string' || !val.trim()) return;
      if (PLACEHOLDER_REGEX.test(val)) return;
      const res = resolveSafeLocalAsset(val, projectDir, sbDir);
      if (res.skipped || res.ok) return;
      if (res.unsafe) return; // already flagged by validateStoryboard
      const targetList = required ? errors : warnings;
      pushFinding(targetList, {
        code: 'MISSING_ASSET_FILE',
        severity: required ? 'error' : 'warning',
        path: jsonPointer,
        message: `File not found: "${val}"`,
        fix_hint: fixHint || `Place "${val}" on disk or remove ${jsonPointer}.`
      });
    };

    const bgmVol = (sb.audio_mix && typeof sb.audio_mix.bgm_volume === 'number')
      ? sb.audio_mix.bgm_volume
      : (typeof sb.bgm_volume === 'number' ? sb.bgm_volume : null);
    const bgmRequired = bgmVol === null ? true : bgmVol > 0;

    if (sb.audio_mix && typeof sb.audio_mix.bgm_path === 'string' && sb.audio_mix.bgm_path.trim()) {
      checkAssetRef(sb.audio_mix.bgm_path, '/audio_mix/bgm_path', '$.audio_mix.bgm_path', {
        required: bgmRequired,
        fixHint: `Place the audio file at "${sb.audio_mix.bgm_path}", or set /audio_mix/bgm_volume to 0 and remove /audio_mix/bgm_path.`
      });
    }
    if (typeof sb.bgm_path === 'string' && sb.bgm_path.trim()) {
      checkAssetRef(sb.bgm_path, '/bgm_path', '$.bgm_path', {
        required: bgmRequired,
        fixHint: `Place the audio file at "${sb.bgm_path}", or set bgm_volume to 0 and remove /bgm_path.`
      });
    }
    if (typeof sb.bgm === 'string' && sb.bgm.trim()) {
      checkAssetRef(sb.bgm, '/bgm', '$.bgm', {
        required: bgmRequired,
        fixHint: `Place the audio file at "${sb.bgm}", or set bgm_volume to 0 and remove /bgm.`
      });
    }
    if (sb.voice && typeof sb.voice.ref_audio === 'string' && sb.voice.ref_audio.trim()) {
      checkAssetRef(sb.voice.ref_audio, '/voice/ref_audio', '$.voice.ref_audio', {
        required: true,
        fixHint: `Place a 5-15s WAV voice sample at "${sb.voice.ref_audio}" or update /voice/ref_audio (or set F5_REF_AUDIO in .env).`
      });
    }
    if (sb.voice && isPlainObject(sb.voice.settings) && typeof sb.voice.settings.ref_audio === 'string' && sb.voice.settings.ref_audio.trim()) {
      checkAssetRef(sb.voice.settings.ref_audio, '/voice/settings/ref_audio', '$.voice.settings.ref_audio', {
        required: true,
        fixHint: `Place a 5-15s WAV voice sample at "${sb.voice.settings.ref_audio}" or update /voice/settings/ref_audio.`
      });
    }
    if (sb.title_card && isPlainObject(sb.title_card)) {
      checkAssetRef(sb.title_card.logo_path, '/title_card/logo_path', '$.title_card.logo_path', { required: true });
      checkAssetRef(sb.title_card.logoPath, '/title_card/logoPath', '$.title_card.logoPath', { required: true });
      checkAssetRef(sb.title_card.font_path, '/title_card/font_path', '$.title_card.font_path', { required: true });
      checkAssetRef(sb.title_card.subtitle_font_path, '/title_card/subtitle_font_path', '$.title_card.subtitle_font_path', { required: true });
    }
    if (sb.closing_card && isPlainObject(sb.closing_card)) {
      checkAssetRef(sb.closing_card.font_path, '/closing_card/font_path', '$.closing_card.font_path', { required: true });
    }
    if (sb.previz && isPlainObject(sb.previz) && Array.isArray(sb.previz.assets)) {
      sb.previz.assets.forEach((asset, idx) => {
        if (!isPlainObject(asset)) return;
        checkAssetRef(asset.path, `/previz/assets/${idx}/path`, `$.previz.assets[${idx}].path`, { required: true });
        checkAssetRef(asset.forma_file, `/previz/assets/${idx}/forma_file`, `$.previz.assets[${idx}].forma_file`, { required: true });
      });
    }
  }

  // 2. TTS provider checks (planned opt-in providers)
  const rawTtsProvider = (sb.voice && sb.voice.provider) || sb.tts_provider || null;
  const normTtsProvider = (typeof rawTtsProvider === 'string' && rawTtsProvider.trim() && !PLACEHOLDER_REGEX.test(rawTtsProvider))
    ? rawTtsProvider.trim().toLowerCase()
    : '';
  const envTtsNone = !normTtsProvider && String((env && env.TTS_PROVIDER) || '').trim().toLowerCase() === 'none';
  const isSilent = sb.tts === false ||
    (sb.project && sb.project.tts === false) ||
    String(sb.mode || (sb.project && sb.project.mode) || '').toLowerCase() === 'cinema_silent' ||
    normTtsProvider === 'none' ||
    envTtsNone;
  if (!isSilent && normTtsProvider) {
    const matchedTts = ttsProviders.getTtsProvider(normTtsProvider);
    if (matchedTts && !matchedTts.implemented) {
      const ptr = (sb.voice && sb.voice.provider) ? '/voice/provider' : '/tts_provider';
      const reqHint = matchedTts.requirements_file ? ` (upcoming opt-in: ${matchedTts.requirements_file})` : '';
      pushFinding(warnings, {
        code: 'PLANNED_TTS_PROVIDER',
        severity: 'warning',
        path: ptr,
        message: `TTS "${matchedTts.id}" does not have a native runtime adapter yet${reqHint}.`,
        fix_hint: `Switch ${ptr} to an implemented backend ("chatterbox", "vieneu", "omnivoice", "qwen3-tts", "kokoro", "f5-tts", or "auto"), or set "tts": false.`
      });
    }
  }

  // 3. Per-shot linter checks (local assets, WPS pacing density, video prompt guardrails)
  const shots = Array.isArray(sb.shots) ? sb.shots : [];
  const defaultShotDur = Number(
    (sb.timeline && sb.timeline.duration_per_shot_sec) ||
    sb.clip_duration ||
    (sb.project && sb.project.duration_per_clip) ||
    10
  ) || 10;
  const durations = shots.map(shot => isPlainObject(shot)
    ? Number(shot.duration_sec || shot.duration_seconds || shot.duration || defaultShotDur)
    : NaN);
  checkTimeline(sb, shots, durations, warnings, projectDir, sbDir, checkAssets);
  const targetWpsRaw = sb.voice && typeof sb.voice.target_density_wps === 'number'
    ? sb.voice.target_density_wps
    : null;
  const wpsLimit = targetWpsRaw ? Number((targetWpsRaw * 1.15).toFixed(2)) : 3.2;
  const effectiveVisualProvider = String(
    (sb.visuals && sb.visuals.provider) || sb.provider || (sb.project && sb.project.provider) || ''
  ).trim().toLowerCase();

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    if (!isPlainObject(shot)) continue;

    // 3a. Shot local asset checks
    if (checkAssets) {
      const singleFileFields = [
        'first_frame', 'last_frame', 'extend_from', 'source_video', 'video', 'image'
      ];
      for (const field of singleFileFields) {
        if (typeof shot[field] === 'string' && shot[field].trim() && !PLACEHOLDER_REGEX.test(shot[field])) {
          const res = resolveSafeLocalAsset(shot[field], projectDir, sbDir);
          if (!res.skipped && !res.ok && !res.unsafe) {
            pushFinding(errors, {
              code: 'MISSING_ASSET_FILE',
              severity: 'error',
              path: `/shots/${i}/${field}`,
              message: `File not found: "${shot[field]}"`,
              fix_hint: `Place "${shot[field]}" on disk or remove /shots/${i}/${field}.`
            });
          }
        }
      }
      if (
        typeof shot.reference_video === 'string' &&
        shot.reference_video.trim() &&
        shot.reference_video.trim().toLowerCase() !== 'auto' &&
        !PLACEHOLDER_REGEX.test(shot.reference_video)
      ) {
        const res = resolveSafeLocalAsset(shot.reference_video, projectDir, sbDir);
        if (!res.skipped && !res.ok && !res.unsafe) {
          pushFinding(errors, {
            code: 'MISSING_ASSET_FILE',
            severity: 'error',
            path: `/shots/${i}/reference_video`,
            message: `File not found: "${shot.reference_video}"`,
            fix_hint: `Use "auto" with --with-previz, or place "${shot.reference_video}" on disk.`
          });
        }
      }
      if (shot.voice && isPlainObject(shot.voice) && typeof shot.voice.ref_audio === 'string' && shot.voice.ref_audio.trim() && !PLACEHOLDER_REGEX.test(shot.voice.ref_audio)) {
        const res = resolveSafeLocalAsset(shot.voice.ref_audio, projectDir, sbDir);
        if (!res.skipped && !res.ok && !res.unsafe) {
          pushFinding(errors, {
            code: 'MISSING_ASSET_FILE',
            severity: 'error',
            path: `/shots/${i}/voice/ref_audio`,
            message: `File not found: "${shot.voice.ref_audio}"`,
            fix_hint: `Place a 5-15s WAV voice sample at "${shot.voice.ref_audio}" or remove /shots/${i}/voice/ref_audio.`
          });
        }
      }
      if (Array.isArray(shot.ingredients)) {
        shot.ingredients.forEach((ing, j) => {
          if (!isPlainObject(ing) || typeof ing.path !== 'string' || !ing.path.trim()) return;
          if (PLACEHOLDER_REGEX.test(ing.path)) return;
          const res = resolveSafeLocalAsset(ing.path, projectDir, sbDir);
          if (!res.skipped && !res.ok && !res.unsafe) {
            pushFinding(errors, {
              code: 'MISSING_ASSET_FILE',
              severity: 'error',
              path: `/shots/${i}/ingredients/${j}/path`,
              message: `File not found: "${ing.path}"`,
              fix_hint: `Place "${ing.path}" on disk or reference a library asset by "name".`
            });
          }
        });
      }
      if (shot.previz && isPlainObject(shot.previz) && Array.isArray(shot.previz.assets)) {
        shot.previz.assets.forEach((asset, j) => {
          if (!isPlainObject(asset)) return;
          for (const f of ['path', 'forma_file']) {
            if (typeof asset[f] === 'string' && asset[f].trim() && !PLACEHOLDER_REGEX.test(asset[f])) {
              const res = resolveSafeLocalAsset(asset[f], projectDir, sbDir);
              if (!res.skipped && !res.ok && !res.unsafe) {
                pushFinding(errors, {
                  code: 'MISSING_ASSET_FILE',
                  severity: 'error',
                  path: `/shots/${i}/previz/assets/${j}/${f}`,
                  message: `File not found: "${asset[f]}"`,
                  fix_hint: `Place "${asset[f]}" on disk or compile via ./videogen asset3d.`
                });
              }
            }
          }
        });
      }
    }

    // 3b. Narration WPS density overflow check
    const shotDur = durations[i];
    if (!isSilent && Number.isFinite(shotDur) && shotDur > 0) {
      const { text, pointerSuffix } = extractShotNarration(shot);
      if (text && !PLACEHOLDER_REGEX.test(text)) {
        const words = countWords(text);
        const wps = Number((words / shotDur).toFixed(2));
        if (wps > wpsLimit) {
          const maxWords = Math.max(1, Math.floor((targetWpsRaw || 2.8) * shotDur));
          pushFinding(warnings, {
            code: 'WPS_DENSITY_OVERFLOW',
            severity: 'warning',
            path: `/shots/${i}${pointerSuffix}`,
            word_count: words,
            duration_sec: shotDur,
            computed_wps: wps,
            target_wps: targetWpsRaw || 2.8,
            message: `${wps} WPS (${words} words/${shotDur}s) exceeds ${wpsLimit} WPS.`,
            fix_hint: `Trim /shots/${i}${pointerSuffix} to <= ${maxWords} words or raise /shots/${i}/duration_sec.`
          });
        }
      }
    }

    // 3c. Video prompt guardrails (CLEAN FOOTAGE ONLY & AUDIO: SFX ONLY)
    const isImage = catalog.inferModality(shot, sb) === 'image';
    const shotProvider = String(shot.provider || effectiveVisualProvider || '').trim().toLowerCase();
    const promptField = (typeof shot.prompt === 'string' && shot.prompt.trim())
      ? { key: 'prompt', val: shot.prompt }
      : ((typeof shot.flow_prompt === 'string' && shot.flow_prompt.trim())
        ? { key: 'flow_prompt', val: shot.flow_prompt }
        : null);

    if (!isImage && shotProvider !== 'offline' && shotProvider !== 'open-media' && promptField && !PLACEHOLDER_REGEX.test(promptField.val)) {
      const hasCleanFootage = /clean\s+footage\s+only/i.test(promptField.val);
      const hasSfxOnly = /audio\s*:\s*sfx\s+only/i.test(promptField.val);
      if (!hasCleanFootage || !hasSfxOnly) {
        const missing = [];
        if (!hasCleanFootage) missing.push('CLEAN FOOTAGE ONLY');
        if (!hasSfxOnly) missing.push('AUDIO: SFX ONLY');
        pushFinding(warnings, {
          code: 'MISSING_PROMPT_GUARDRAIL',
          severity: 'warning',
          path: `/shots/${i}/${promptField.key}`,
          missing_guardrails: missing,
          message: `Missing video guardrail(s): ${missing.join(', ')}.`,
          fix_hint: `Append "CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. AUDIO: SFX ONLY." to /shots/${i}/${promptField.key}.`
        });
      }
    }
  }

  // 4. Unconfigured publish channel alias check
  const rawChannel = (sb.youtube && (sb.youtube.channel || sb.youtube.channel_id)) || sb.channel || null;
  if (typeof rawChannel === 'string' && rawChannel.trim() && !PLACEHOLDER_REGEX.test(rawChannel)) {
    const ch = rawChannel.trim();
    const isUrl = /^https?:\/\//i.test(ch);
    const isRawChannelId = /^UC[a-zA-Z0-9_-]{22}$/i.test(ch);
    if (!isUrl && !isRawChannelId) {
      const configuredChannels = config.getConfiguredYoutubeChannels(env);
      const normKey = ch.toLowerCase().replace(/[\s-]+/g, '_');
      if (!configuredChannels[normKey]) {
        const ptr = (sb.youtube && sb.youtube.channel)
          ? '/youtube/channel'
          : ((sb.youtube && sb.youtube.channel_id) ? '/youtube/channel_id' : '/channel');
        pushFinding(warnings, {
          code: 'UNCONFIGURED_CHANNEL_ALIAS',
          severity: 'warning',
          path: ptr,
          channel_alias: ch,
          message: `Channel alias "${ch}" not mapped in YOUTUBE_CHANNELS_JSON.`,
          fix_hint: `Map "${normKey}" in .env YOUTUBE_CHANNELS_JSON or use --stage-only.`
        });
      }
    }
  }

  const ok = errors.length === 0;
  const relLabel = storyboardPath ? path.relative(projectDir, path.resolve(storyboardPath)).replace(/\\/g, '/') : '<storyboard.json>';
  const displaySb = relLabel && !relLabel.startsWith('..') ? relLabel : (storyboardPath || '<storyboard.json>');

  return {
    ok,
    valid: ok,
    code: ok ? 'VALIDATION_OK' : 'VALIDATION_FAILED',
    storyboard: displaySb,
    errors,
    warnings,
    summary: {
      error_count: errors.length,
      warning_count: warnings.length,
      shots_count: shots.length
    },
    next_step: ok
      ? `./videogen plan ${displaySb} --json`
      : `Fix the ${errors.length} error(s) listed above, then re-run: ./videogen validate ${displaySb} --json`
  };
}

module.exports = {
  validateStoryboard,
  assertValidStoryboard,
  lintStoryboard,
  isPodcastShortClipSpec,
  toJsonPointer,
  extractShotNarration,
  countWords,
  ALLOWED_ASPECT_RATIOS,
  ALLOWED_RESOLUTIONS,
  ALLOWED_TTS_PROVIDERS,
  PLANNED_TTS_PROVIDERS,
  ALLOWED_TTS_BACKENDS,
  ALLOWED_TTS_DEVICES,
  ALLOWED_VISIBILITIES,
  ALLOWED_DISTRIBUTION_MODES,
  PLACEHOLDER_REGEX
};

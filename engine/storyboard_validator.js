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

const ALLOWED_ASPECT_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:5']);
const ALLOWED_RESOLUTIONS = Object.freeze(['720p', '1080p', '4k']);
const ALLOWED_TTS_PROVIDERS = Object.freeze(['vieneu', 'f5-tts', 'f5', 'f5tts', 'kokoro', 'elevenlabs']);
const ALLOWED_VISIBILITIES = Object.freeze(['public', 'unlisted', 'private', 'scheduled']);
const ALLOWED_RENDER_MODES = Object.freeze(['video', 'image']);
const ALLOWED_PACING = Object.freeze(['motion_video', 'static_cuts', 'hard_cuts']);
const ALLOWED_FLOW_MODES = Object.freeze(['text', 'ingredients', 'frames']);
const ALLOWED_INGREDIENT_TYPES = Object.freeze(['character', 'video', 'image']);
const ALLOWED_PREVIZ_STYLES = Object.freeze(['clay', 'lit', 'wireframe', 'lookdev']);
const ALLOWED_PREVIZ_DEVICES = Object.freeze(['auto', 'cuda', 'optix', 'cpu']);
const ALLOWED_MOTION_EFFECTS = Object.freeze(['zoom_in', 'zoom_out', 'pan_left', 'pan_right']);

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
    if (allowPlaceholders && isPlaceholder(val)) return;
    if (IDENTIFIER_UNSAFE_REGEX.test(val)) {
      pushErr(jsonPath, `contains unsafe path traversal or separator ("${val}")`);
    }
  }

  function checkFilePath(val, jsonPath) {
    if (val === undefined || val === null) return;
    if (typeof val !== 'string') {
      pushErr(jsonPath, 'must be a string path');
      return;
    }
    if (allowPlaceholders && isPlaceholder(val)) return;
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

  function checkString(val, jsonPath, { allowNull = true } = {}) {
    if (val === undefined) return;
    if (val === null) {
      if (!allowNull) pushErr(jsonPath, 'must be a string (got null)');
      return;
    }
    if (typeof val !== 'string') {
      pushErr(jsonPath, `must be a string (got ${typeof val})`);
    }
  }

  function checkPreviz(previzObj, jsonPath) {
    if (previzObj === undefined || previzObj === null) return;
    if (!isPlainObject(previzObj)) {
      pushErr(jsonPath, 'must be an object');
      return;
    }
    checkEnum(previzObj.style, ALLOWED_PREVIZ_STYLES, `${jsonPath}.style`, true);
    checkEnum(previzObj.device, ALLOWED_PREVIZ_DEVICES, `${jsonPath}.device`, true);
    checkNumberRange(previzObj.fps, `${jsonPath}.fps`, { min: 0, max: 240, exclusiveMin: true });
    checkNumberRange(previzObj.duration_seconds, `${jsonPath}.duration_seconds`, { min: 0, exclusiveMin: true });
    checkNumberRange(previzObj.samples, `${jsonPath}.samples`, { min: 1, integer: true });
    checkNumberRange(previzObj.width, `${jsonPath}.width`, { min: 64, integer: true });
    checkNumberRange(previzObj.height, `${jsonPath}.height`, { min: 64, integer: true });
    checkBoolean(previzObj.denoise, `${jsonPath}.denoise`);
    if (previzObj.backdrop_color !== undefined && previzObj.backdrop_color !== null) {
      if (typeof previzObj.backdrop_color !== 'string') {
        pushErr(`${jsonPath}.backdrop_color`, 'must be a #RRGGBB hex string');
      } else if (!(allowPlaceholders && isPlaceholder(previzObj.backdrop_color)) && !/^#[0-9A-Fa-f]{6}$/.test(previzObj.backdrop_color)) {
        pushErr(`${jsonPath}.backdrop_color`, `invalid hex color "${previzObj.backdrop_color}" (expected #RRGGBB)`);
      }
    }
    if (previzObj.assets !== undefined && !Array.isArray(previzObj.assets)) {
      pushErr(`${jsonPath}.assets`, 'must be an array');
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
  checkEnum(sb.tts_provider, ALLOWED_TTS_PROVIDERS, '$.tts_provider', true, 'unsupported TTS provider');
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
    checkNumberRange(sb.output_resolution.width, '$.output_resolution.width', { min: 64, integer: true });
    checkNumberRange(sb.output_resolution.height, '$.output_resolution.height', { min: 64, integer: true });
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
    if (sb.geometry.output_resolution !== undefined && sb.geometry.output_resolution !== null) {
      if (!isPlainObject(sb.geometry.output_resolution)) {
        pushErr('$.geometry.output_resolution', 'must be an object');
      } else {
        checkNumberRange(sb.geometry.output_resolution.width, '$.geometry.output_resolution.width', { min: 64, integer: true });
        checkNumberRange(sb.geometry.output_resolution.height, '$.geometry.output_resolution.height', { min: 64, integer: true });
      }
    }
  }

  if (isPlainObject(sb.timeline)) {
    checkNumberRange(sb.timeline.shots_count, '$.timeline.shots_count', { min: 0, integer: true });
    checkNumberRange(sb.timeline.duration_per_shot_sec, '$.timeline.duration_per_shot_sec', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.timeline.total_duration_sec, '$.timeline.total_duration_sec', { min: 0, exclusiveMin: true });
  }

  if (isPlainObject(sb.voice)) {
    checkEnum(sb.voice.provider, ALLOWED_TTS_PROVIDERS, '$.voice.provider', true, 'unsupported TTS provider');
    checkNumberRange(sb.voice.speed, '$.voice.speed', { min: 0, max: 4, exclusiveMin: true });
    checkNumberRange(sb.voice.temperature, '$.voice.temperature', { min: 0, max: 2 });
    checkNumberRange(sb.voice.target_density_wps, '$.voice.target_density_wps', { min: 0, exclusiveMin: true });
    checkBoolean(sb.voice.watermark, '$.voice.watermark');
    checkBoolean(sb.voice.apply_watermark, '$.voice.apply_watermark');
    checkBoolean(sb.voice.studio_eq, '$.voice.studio_eq');
    checkFilePath(sb.voice.ref_audio, '$.voice.ref_audio');
    if (sb.voice.settings !== undefined && sb.voice.settings !== null) {
      if (!isPlainObject(sb.voice.settings)) {
        pushErr('$.voice.settings', 'must be an object');
      } else {
        checkNumberRange(sb.voice.settings.speed, '$.voice.settings.speed', { min: 0, max: 4, exclusiveMin: true });
        checkNumberRange(sb.voice.settings.temperature, '$.voice.settings.temperature', { min: 0, max: 2 });
        checkBoolean(sb.voice.settings.watermark, '$.voice.settings.watermark');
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
      checkString(prof.voice, `${pPath}.voice`, { allowNull: false });
      checkString(prof.voiceName, `${pPath}.voiceName`, { allowNull: false });
      checkString(prof.voice_name, `${pPath}.voice_name`, { allowNull: false });
      checkString(prof.searchKey, `${pPath}.searchKey`, { allowNull: false });
      checkString(prof.search_key, `${pPath}.search_key`, { allowNull: false });
      checkNumberRange(prof.speed, `${pPath}.speed`, { min: 0, max: 4, exclusiveMin: true });
      checkNumberRange(prof.stability, `${pPath}.stability`, { min: 0, max: 100 });
      checkNumberRange(prof.similarity, `${pPath}.similarity`, { min: 0, max: 100 });
      checkNumberRange(prof.style, `${pPath}.style`, { min: 0, max: 100 });
    }
  }

  if (isPlainObject(sb.subtitles)) {
    checkBoolean(sb.subtitles.enabled, '$.subtitles.enabled');
    checkBoolean(sb.subtitles.hardsub, '$.subtitles.hardsub');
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
    checkFilePath(sb.title_card.logo_path, '$.title_card.logo_path');
    checkFilePath(sb.title_card.logoPath, '$.title_card.logoPath');
    checkNumberRange(sb.title_card.start, '$.title_card.start', { min: 0 });
    checkNumberRange(sb.title_card.end, '$.title_card.end', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.title_card.fade, '$.title_card.fade', { min: 0 });
    checkNumberRange(sb.title_card.scrim_opacity, '$.title_card.scrim_opacity', { min: 0, max: 1 });
  }

  if (isPlainObject(sb.closing_card)) {
    checkNumberRange(sb.closing_card.start, '$.closing_card.start', { min: 0 });
    checkNumberRange(sb.closing_card.end, '$.closing_card.end', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.closing_card.duration, '$.closing_card.duration', { min: 0, exclusiveMin: true });
    checkNumberRange(sb.closing_card.fade, '$.closing_card.fade', { min: 0 });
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
      checkEnum(shot.motion_effect, ALLOWED_MOTION_EFFECTS, `${sPath}.motion_effect`, true);

      checkFilePath(shot.image, `${sPath}.image`);
      checkFilePath(shot.reference_video, `${sPath}.reference_video`);

      if (shot.voice !== undefined && shot.voice !== null) {
        if (!isPlainObject(shot.voice)) {
          pushErr(`${sPath}.voice`, 'must be an object');
        } else {
          checkString(shot.voice.text, `${sPath}.voice.text`);
          checkString(shot.voice.speaker, `${sPath}.voice.speaker`);
          checkNumberRange(shot.voice.voice_delay_sec, `${sPath}.voice.voice_delay_sec`, { min: 0 });
        }
      }

      if (shot.audio !== undefined && shot.audio !== null) {
        if (!isPlainObject(shot.audio)) {
          pushErr(`${sPath}.audio`, 'must be an object');
        } else {
          checkString(shot.audio.voiceover, `${sPath}.audio.voiceover`);
          checkString(shot.audio.sub_text, `${sPath}.audio.sub_text`);
          checkNumberRange(shot.audio.voice_delay_sec, `${sPath}.audio.voice_delay_sec`, { min: 0 });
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
              checkString(ing.name, `${iPath}.name`, { allowNull: false });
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

module.exports = {
  validateStoryboard,
  assertValidStoryboard,
  ALLOWED_ASPECT_RATIOS,
  ALLOWED_RESOLUTIONS,
  ALLOWED_TTS_PROVIDERS,
  ALLOWED_VISIBILITIES,
  PLACEHOLDER_REGEX
};

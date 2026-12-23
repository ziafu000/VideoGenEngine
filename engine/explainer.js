/**
 * engine/explainer.js: Parameter-Driven Minimalist 2D Explainer Storyboard Engine.
 *
 * Segments narration scripts into semantic visual clauses and builds structured
 * 2D educational illustration prompts from neutral, configurable style, character,
 * and color-palette parameters (or optional JSON scene overrides).
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const providers = require('./providers');

function parseScenesJsonFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read custom scenes file "${filePath}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in custom scenes file "${filePath}": ${err.message}`);
  }

  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.scenes)) return parsed.scenes;
  if (parsed && Array.isArray(parsed.SCENES)) return parsed.SCENES;

  throw new Error(`Invalid custom scenes format in "${filePath}": expected a JSON array or an object with a "scenes" array.`);
}

// Helper to optionally load bespoke episode scenes strictly from JSON files (no require() / JS execution)
function loadCustomScenes(scenesPath, seriesId, episodeId) {
  if (scenesPath !== null && scenesPath !== undefined && String(scenesPath).trim() !== '') {
    const resolved = path.resolve(String(scenesPath));
    const ext = path.extname(resolved).toLowerCase();
    if (ext !== '.json') {
      throw new Error(
        `Refusing to load custom scenes from "${scenesPath}": only .json scene files are supported for security (JavaScript module loading is disabled).`
      );
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Custom scenes file not found: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Custom scenes path is not a readable file: ${resolved}`);
    }
    return parseScenesJsonFile(resolved);
  }

  // Auto-discover JSON-only scene files in storyboards/ directory if present
  const safeSeries = config.sanitizeIdentifier(seriesId || 'explainer_series', 'explainer_series');
  const safeEpisode = config.sanitizeIdentifier(episodeId || 'ep01', 'ep01');
  const candidates = [
    path.join(config.STORYBOARDS_DIR, `${safeSeries}_${safeEpisode}_scenes.json`),
    path.join(config.STORYBOARDS_DIR, `${safeEpisode}_scenes.json`)
  ];

  for (const c of candidates) {
    if (config.isPathContained(config.STORYBOARDS_DIR, c) && fs.existsSync(c)) {
      return parseScenesJsonFile(c);
    }
  }
  return null;
}

// 1. Default Neutral Color Palettes (overridable via custom scene JSON)
const PALETTES = {
  dark_vignette: {
    name: 'Dark Vignette / Spotlight',
    bg: 'deep charcoal slate watercolor wash vignette framing a bright circular warm spotlight halo in the center on subtle cream paper texture'
  },
  clean_diagram: {
    name: 'Educational Infographic / Diagram Parchment',
    bg: 'stark clean cream-white parchment paper (#fbf9f5) with delicate subtle paper texture, generous negative space, dotted guide lines and educational indicator arrows'
  },
  prehistoric: {
    name: 'Prehistoric Savanna',
    bg: 'warm apricot and terracotta watercolor wash arch with minimalist dry cracked earth ground line and delicate acacia silhouettes'
  },
  ice_age: {
    name: 'Ice Age / Permafrost',
    bg: 'pale slate-blue watercolor wash vignette (#a0c0d0) with delicate paper texture, floating snowflake doodles, flat jagged white ice ground line'
  },
  modern_interior: {
    name: 'Modern Interior (Office, Bedroom & Living Room)',
    bg: 'muted olive and tan flat walls, horizontal wooden plank floorboards, minimalist black-line furniture'
  },
  clean_card: {
    name: 'Punchline Minimal Card',
    bg: 'stark clean pure cream-white parchment paper (#fbf9f5) with a soft warm spotlight circle, 80% negative breathing space'
  }
};

// 2. Neutral default visual descriptors & negative safety footer
const DEFAULT_CHARACTER_DESC = 'Minimalist 2D illustrated presenter figure with clean dark outlines and clear expressive posture interacting with the scene';
const DEFAULT_STYLE_DESC = 'High-contrast 2D educational editorial illustration, clean bold line art, flat vibrant color accents on focal elements, subtle paper texture, directional callout arrows';
const NEGATIVE_PROMPT = 'STRICTLY NO TITLE BANNER, NO TOP HEADER, NO CHANNEL NAME, NO WATERMARK, NO LOGO, NO 3D, NO CGI, NO PHOTOREALISM, NO REALISTIC TEXTURES, NO GRADIENT MESH, NO BLURRY ARTIFACTS, NO STOCK PHOTO.';
const DEFAULT_F5_REF_AUDIO = 'assets/voices/reference_voice.wav';
const DEFAULT_F5_REF_TEXT = 'The quick brown fox jumps over the lazy dog.';

// 3. Segment transcript text into semantic visual clauses (1.5s–2.5s / 4–8 words)
function segmentTranscript(text) {
  if (!text || typeof text !== 'string') return [];

  const clean = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  const sentences = clean.split(/(?<=[.?!;:])\s+/);
  const clauses = [];

  for (const sentence of sentences) {
    if (!sentence.trim()) continue;

    const parts = sentence.split(/(?<=[,;:\-—])\s+/);
    let currentChunk = '';

    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;

      const words = trimmed.split(/\s+/);
      const curWords = currentChunk ? currentChunk.split(/\s+/).length : 0;

      if (currentChunk && (curWords + words.length <= 10 || words.length < 3)) {
        currentChunk = currentChunk + ' ' + trimmed;
      } else {
        if (currentChunk) clauses.push(currentChunk);
        currentChunk = trimmed;
      }
    }
    if (currentChunk) clauses.push(currentChunk);
  }

  return clauses.filter(c => c.length > 0);
}

// 4. Classify visual strategy based on keywords and cognitive semantics
function classifyStrategy(clause, index, prevStrategy) {
  const lower = clause.toLowerCase();

  if (lower.startsWith('maybe you\'re') || lower.endsWith('?') || lower.includes('did you know') || (lower.split(' ').length <= 3 && /[?!]$/.test(lower))) {
    return 'TITLE_CARD';
  }
  if ((lower.includes('vs') || lower.includes('compared to') || lower.includes('split') || lower.includes('left side')) && lower.includes('right')) {
    return 'SPLIT_SCREEN';
  }
  if (
    lower.includes('gland') || lower.includes('kidney') || lower.includes('brain') || lower.includes('circuit') ||
    lower.includes('diagram') || lower.includes('gauge') || lower.includes('heart') || lower.includes('lung') ||
    lower.includes('nerve') || lower.includes('artery') || lower.includes('stomach') || lower.includes('chalkboard')
  ) {
    return 'DIAGRAM';
  }
  if (prevStrategy === 'LITERAL_BEDROOM' || lower.includes('stress') || lower.includes('fall back asleep')) {
    return 'POSE_CHURN';
  }
  return 'LITERAL';
}

// 4.5. Dynamic semantic action resolver (Neutral parameter-driven visual fallback)
function resolveSemanticAction(clause, strategy, index, customScenes = null) {
  // If bespoke scene mapping is loaded from JSON, use it directly
  if (customScenes && customScenes[index] && customScenes[index].scene) {
    return customScenes[index].scene;
  }

  const safeClause = String(clause || '').replace(/\s+/g, ' ').trim();

  if (strategy === 'TITLE_CARD' || strategy === 'CLEAN_CARD') {
    return `A clean focal conceptual visual framing the question or core idea: "${safeClause}"`;
  }
  if (strategy === 'SPLIT_SCREEN') {
    return `A balanced side-by-side split-screen visual comparison illustrating: "${safeClause}"`;
  }
  if (strategy === 'DIAGRAM') {
    return `A clear 2D educational infographic diagram with indicator arrows explaining: "${safeClause}"`;
  }
  if (strategy === 'POSE_CHURN') {
    return `An expressive dynamic reaction composition highlighting the shift in: "${safeClause}"`;
  }

  return `A clear visual metaphor and narrative scene illustrating: "${safeClause}"`;
}

// 5. Build standardized 2D explainer image prompt
function buildPrompt({
  clause,
  strategy,
  index = 0,
  customScenes = null,
  characterDesc = DEFAULT_CHARACTER_DESC,
  styleDesc = DEFAULT_STYLE_DESC,
  negativePrompt = NEGATIVE_PROMPT
}) {
  // If bespoke scene mapping has a dedicated palette, use it
  let paletteKey = 'dark_vignette';
  if (customScenes && customScenes[index] && customScenes[index].palette) {
    paletteKey = customScenes[index].palette;
  } else {
    // Dynamic palette resolution
    if (/\b(ice|snow|cold|winter|freeze|frost|shiver)\b/i.test(clause)) {
      paletteKey = 'ice_age';
    } else if (/\b(ancient|savanna|cave|prehistoric|wilderness|historic)\b/i.test(clause)) {
      paletteKey = 'prehistoric';
    } else if (strategy === 'TITLE_CARD' || strategy === 'CLEAN_CARD') {
      paletteKey = 'clean_card';
    } else if (strategy === 'DIAGRAM' || /\b(diagram|chart|graph|circuit|system|equation|structure|process)\b/i.test(clause)) {
      paletteKey = 'clean_diagram';
    } else if (/\b(office|desk|chair|boardroom|meeting|laptop|bedroom|studio)\b/i.test(clause)) {
      paletteKey = 'modern_interior';
    } else {
      paletteKey = 'dark_vignette';
    }
  }

  const sceneDesc = resolveSemanticAction(clause, strategy, index, customScenes);
  const selectedPalette = PALETTES[paletteKey] || PALETTES.dark_vignette;
  const cleanSceneDesc = String(sceneDesc || '').replace(/\.+$/, '').trim();

  const prompt = `2D editorial illustration of ${cleanSceneDesc}. CHARACTERS: ${characterDesc}. ENVIRONMENT: ${selectedPalette.bg}. STYLE: ${styleDesc}. ${negativePrompt}`;

  return {
    prompt,
    strategy,
    palette: paletteKey
  };
}

/**
 * Helper to measure exact audio duration using ffprobe
 */
function getAudioDuration(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const winPath = config.toWinPath(filePath);
      const out = lifecycle.runExecFileSync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        winPath
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const val = parseFloat(out);
      if (!isNaN(val) && val > 0) return Math.round(val * 100) / 100;
    }
  } catch (e) {
    // Ignore and fallback
  }
  return null;
}

/**
 * Multi-Image Semantic Clause Pacing:
 * Splits longer spoken clauses (> 1.8s) into 2–4 timed visual cuts (~0.8s–1.5s/frame)
 * so visual framing stays synchronized with narration rhythm, with a faster cadence
 * during the opening 4-second hook window.
 */
function applyMultiImagePacing(rawShots, options = {}) {
  const characterDesc = options.characterDesc || DEFAULT_CHARACTER_DESC;
  const styleDesc = options.styleDesc || DEFAULT_STYLE_DESC;
  const negativePrompt = options.negativePrompt || NEGATIVE_PROMPT;
  const pacedShots = [];
  let cumulativeTime = 0;

  for (let i = 0; i < rawShots.length; i++) {
    const orig = rawShots[i];
    const clauseId = orig.clause_id || (orig.audio && orig.audio.clause_id) || `clause_${String(i + 1).padStart(3, '0')}`;
    const origAudio = orig.audio || { voiceover: orig.clause, file: null };
    const primaryAudio = {
      ...origAudio,
      clause_id: clauseId,
      voiceover: origAudio.voiceover !== undefined ? origAudio.voiceover : orig.clause
    };
    const continuationAudio = {
      clause_id: clauseId,
      shared_from: clauseId,
      voiceover: null,
      file: origAudio.file || null
    };

    let dur = orig.duration;
    if (isNaN(dur) || dur <= 0) {
      const words = (orig.clause || '').trim().split(/\s+/).length;
      dur = Math.max(1.2, Math.round((words / 2.5) * 100) / 100);
    }

    const pBg = (PALETTES[orig.palette] && PALETTES[orig.palette].bg)
      || PALETTES.modern_interior.bg;

    const rawPrompt = String(orig.image_prompt || '');
    const basePromptCore = (rawPrompt.includes('. CHARACTERS:') || rawPrompt.includes('.. CHARACTERS:') || rawPrompt.includes('CHARACTERS:'))
      ? rawPrompt
          .split(/\.{1,2}\s*CHARACTERS:|CHARACTERS:/)[0]
          .replace(/^2D (?:editorial|comic) illustration of\s+/i, '')
          .replace(/\.+$/, '')
          .trim()
      : String(orig.clause || '').replace(/\.+$/, '').trim();

    // 1. Opening 4-second hook window: maintain brisk visual cadence (~1.0s/frame)
    if (cumulativeTime < 4.0) {
      if (dur > 1.8) {
        const numCuts = dur >= 3.5 ? 4 : (dur >= 2.5 ? 3 : 2);
        const subDur = Math.round((dur / numCuts) * 100) / 100;
        for (let c = 0; c < numCuts; c++) {
          const actualSubDur = (c === numCuts - 1)
            ? Math.round((dur - subDur * (numCuts - 1)) * 100) / 100
            : subDur;

          let subPrompt = orig.image_prompt;
          if (c > 0) {
            let angle = 'Dynamic close-up reaction';
            if (c === 2) angle = 'Dramatic wide establishing view';
            else if (c === 3) angle = 'Bold focal visual metaphor';
            subPrompt = `2D editorial illustration of ${angle} illustrating ${basePromptCore}. CHARACTERS: ${characterDesc}. ENVIRONMENT: ${pBg}. STYLE: ${styleDesc}. ${negativePrompt}`;
          }

          pacedShots.push({
            id: '',
            clause_id: clauseId,
            is_clause_start: c === 0,
            sub_cut_index: c + 1,
            sub_cut_total: numCuts,
            clause: orig.clause,
            sub_clause: `Hook Cut ${c + 1}/${numCuts}`,
            duration: actualSubDur,
            strategy: 'HOOK',
            palette: orig.palette,
            image_prompt: subPrompt,
            audio: c === 0 ? primaryAudio : { ...continuationAudio }
          });
          cumulativeTime += actualSubDur;
        }
        continue;
      }
    }

    // 2. Short clauses (<= 1.8s) or Title Cards: keep a single crisp cut
    if (dur <= 1.8 || orig.strategy === 'TITLE_CARD') {
      pacedShots.push({
        id: '',
        clause_id: clauseId,
        is_clause_start: true,
        sub_cut_index: 1,
        sub_cut_total: 1,
        clause: orig.clause,
        duration: dur,
        strategy: orig.strategy,
        palette: orig.palette,
        image_prompt: orig.image_prompt,
        audio: primaryAudio
      });
      cumulativeTime += dur;
      continue;
    }

    // 3. Medium clauses (> 1.8s and <= 3.2s): split into 2 timed visual cuts
    if (dur > 1.8 && dur <= 3.2) {
      const dur1 = Math.round(dur * 0.48 * 100) / 100;
      const dur2 = Math.round((dur - dur1) * 100) / 100;

      pacedShots.push({
        id: '',
        clause_id: clauseId,
        is_clause_start: true,
        sub_cut_index: 1,
        sub_cut_total: 2,
        clause: orig.clause,
        sub_clause: 'Action / Focal Setup',
        duration: dur1,
        strategy: orig.strategy,
        palette: orig.palette,
        image_prompt: orig.image_prompt,
        audio: primaryAudio
      });

      const reactionPrompt = `2D editorial illustration of Dynamic close-up reaction focusing on ${basePromptCore}, with expressive visual emphasis and motion lines. CHARACTERS: ${characterDesc}. ENVIRONMENT: ${pBg}. STYLE: ${styleDesc}. ${negativePrompt}`;

      pacedShots.push({
        id: '',
        clause_id: clauseId,
        is_clause_start: false,
        sub_cut_index: 2,
        sub_cut_total: 2,
        clause: orig.clause,
        sub_clause: 'Reaction / Emphasis',
        duration: dur2,
        strategy: 'POSE_CHURN',
        palette: orig.palette,
        image_prompt: reactionPrompt,
        audio: { ...continuationAudio }
      });

      cumulativeTime += dur;
      continue;
    }

    // 4. Long clauses (> 3.2s): split into 3 timed visual cuts
    const dur1 = Math.round((dur / 3) * 100) / 100;
    const dur2 = Math.round((dur / 3) * 100) / 100;
    const dur3 = Math.round((dur - dur1 - dur2) * 100) / 100;

    pacedShots.push({
      id: '',
      clause_id: clauseId,
      is_clause_start: true,
      sub_cut_index: 1,
      sub_cut_total: 3,
      clause: orig.clause,
      sub_clause: 'Setup Context',
      duration: dur1,
      strategy: orig.strategy,
      palette: orig.palette,
      image_prompt: orig.image_prompt,
      audio: primaryAudio
    });

    const actionPrompt = `2D editorial illustration of Focal visual metaphor angle of ${basePromptCore}, bold composition and directional motion trails. CHARACTERS: ${characterDesc}. ENVIRONMENT: ${pBg}. STYLE: ${styleDesc}. ${negativePrompt}`;

    pacedShots.push({
      id: '',
      clause_id: clauseId,
      is_clause_start: false,
      sub_cut_index: 2,
      sub_cut_total: 3,
      clause: orig.clause,
      sub_clause: 'Key Action / Metaphor',
      duration: dur2,
      strategy: 'METAPHOR',
      palette: orig.palette,
      image_prompt: actionPrompt,
      audio: { ...continuationAudio }
    });

    const outcomePrompt = `2D editorial illustration of Outcome and visual takeaway for ${basePromptCore}, clear presenter expression and educational indicator arrows. CHARACTERS: ${characterDesc}. ENVIRONMENT: ${pBg}. STYLE: ${styleDesc}. ${negativePrompt}`;

    pacedShots.push({
      id: '',
      clause_id: clauseId,
      is_clause_start: false,
      sub_cut_index: 3,
      sub_cut_total: 3,
      clause: orig.clause,
      sub_clause: 'Consequence / Takeaway',
      duration: dur3,
      strategy: 'POSE_CHURN',
      palette: orig.palette,
      image_prompt: outcomePrompt,
      audio: { ...continuationAudio }
    });

    cumulativeTime += dur;
  }

  // Assign deterministic sequential IDs: shot_001, shot_002...
  pacedShots.forEach((s, idx) => {
    s.id = `shot_${String(idx + 1).padStart(3, '0')}`;
  });

  return pacedShots;
}

/**
 * Generate a complete production-ready storyboard JSON from a transcript text or file.
 */
function createExplainerStoryboard({
  title = 'Explainer Animation',
  seriesId = 'explainer_series',
  episodeId = 'ep01',
  transcriptText = '',
  aspectRatio = '16:9',
  outputStoryboardPath = null,
  scenesPath = null,
  provider = null,
  imageModel = null,
  characterDesc = DEFAULT_CHARACTER_DESC,
  styleDesc = DEFAULT_STYLE_DESC,
  negativePrompt = NEGATIVE_PROMPT,
  ttsProvider = 'f5-tts',
  voiceProfile = 'default',
  refAudio = null,
  refText = null
}) {
  const customScenes = loadCustomScenes(scenesPath, seriesId, episodeId);
  const rawLines = transcriptText.split('\n').map(l => l.trim()).filter(Boolean);
  const use1to1 = customScenes && Array.isArray(customScenes) && customScenes.length === rawLines.length;

  const clauses = use1to1 ? rawLines : segmentTranscript(transcriptText);
  if (clauses.length === 0) {
    throw new Error('createExplainerStoryboard: Transcript rỗng hoặc không có mệnh đề hợp lệ!');
  }

  const safeSeriesId = config.sanitizeIdentifier(seriesId || 'explainer_series', 'explainer_series');
  const safeEpisodeId = config.sanitizeIdentifier(episodeId || 'ep01', 'ep01');
  const projectId = `${safeSeriesId}_${safeEpisodeId}`;
  const audioRoot = path.resolve(config.AUDIO_DIR || path.join(__dirname, '..', 'audio'));
  const audioDir = path.resolve(audioRoot, projectId);
  if (!config.isPathContained(audioRoot, audioDir)) {
    throw new Error(`Unsafe explainer audio directory outside AUDIO_DIR: ${audioDir}`);
  }
  const relAudioDir = path.posix.join('audio', projectId);

  let prevStrategy = 'LITERAL';
  const shots = clauses.map((clause, idx) => {
    const shotNum = idx + 1;
    const shotId = `shot_${String(shotNum).padStart(3, '0')}`;
    const clauseId = `clause_${String(shotNum).padStart(3, '0')}`;
    const strategy = classifyStrategy(clause, idx, prevStrategy);
    const { prompt, palette } = buildPrompt({
      clause,
      strategy,
      index: idx,
      customScenes,
      characterDesc,
      styleDesc,
      negativePrompt
    });
    prevStrategy = strategy;

    // Check for exact clause audio file duration (prefer clause-indexed file, fallback to legacy shot file)
    const clauseAudioPath = path.resolve(audioDir, `voice_${clauseId}.mp3`);
    const legacyAudioPath = path.resolve(audioDir, `voice_shot_${String(shotNum).padStart(3, '0')}.mp3`);
    if (!config.isPathContained(audioDir, clauseAudioPath) || !config.isPathContained(audioDir, legacyAudioPath)) {
      throw new Error(`Unsafe explainer clause audio path outside ${audioDir}`);
    }
    const audioFilePath = fs.existsSync(clauseAudioPath) ? clauseAudioPath : legacyAudioPath;
    const measuredDuration = getAudioDuration(audioFilePath);
    const duration = measuredDuration || 2.2;
    const relAudioFile = fs.existsSync(audioFilePath)
      ? path.posix.join(relAudioDir, path.basename(audioFilePath))
      : null;

    return {
      id: shotId,
      clause_id: clauseId,
      clause_index: shotNum,
      clause: clause,
      duration: duration,
      strategy: strategy,
      palette: palette,
      image_prompt: prompt,
      audio: {
        clause_id: clauseId,
        voiceover: clause,
        file: relAudioFile
      }
    };
  });

  // Split longer spoken clauses into timed multi-image visual cuts
  const finalShots = applyMultiImagePacing(shots, { characterDesc, styleDesc, negativePrompt });

  const resolvedImageTarget = providers.resolveGenerationTarget(
    {},
    {},
    {
      provider: provider || undefined,
      imageModel: imageModel || undefined,
      modality: 'image'
    }
  );

  const resolvedRefAudio = refAudio || process.env.F5_REF_AUDIO || DEFAULT_F5_REF_AUDIO;
  const resolvedRefText = refText || process.env.F5_REF_TEXT || DEFAULT_F5_REF_TEXT;

  const storyboard = {
    project: {
      id: projectId,
      title: title,
      mode: aspectRatio === '9:16' ? 'shorts' : 'video',
      aspect_ratio: aspectRatio,
      resolution: '1080p',
      format: 'minimalist_explainer'
    },
    format: 'minimalist_explainer',
    pacing: 'static_cuts',
    motion: 'none',
    render_mode: 'image',
    provider: resolvedImageTarget.provider,
    image_model: resolvedImageTarget.model,
    tts_provider: ttsProvider,
    voice: {
      provider: ttsProvider,
      profile: voiceProfile,
      ref_audio: resolvedRefAudio,
      ref_text: resolvedRefText,
      speed: 0.90
    },
    voice_profile: voiceProfile,
    audio_master: path.posix.join(relAudioDir, 'master_voice_clauses.wav'),
    clauses_count: clauses.length,
    bgm_volume: 0,
    hardsub: false,
    shots: finalShots
  };

  if (outputStoryboardPath) {
    const dir = path.dirname(outputStoryboardPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outputStoryboardPath, JSON.stringify(storyboard, null, 2), 'utf8');
    console.log(`[✓] Storyboard explainer đã được lưu tại: ${outputStoryboardPath}`);
  }

  return storyboard;
}

module.exports = {
  PALETTES,
  DEFAULT_CHARACTER_DESC,
  DEFAULT_STYLE_DESC,
  NEGATIVE_PROMPT,
  loadCustomScenes,
  segmentTranscript,
  classifyStrategy,
  buildPrompt,
  getAudioDuration,
  applyMultiImagePacing,
  createExplainerStoryboard
};


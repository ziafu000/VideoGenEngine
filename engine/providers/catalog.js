/**
 * engine/providers/catalog.js: Data-driven Model Catalog & 5-Level Override Resolver.
 *
 * Maps normalized model IDs and human-readable aliases to provider defaults and
 * verified DOM labels (EN/VI) for Google Flow, while allowing arbitrary pass-through
 * models (including nested `<provider>/<model>` syntax such as `gateway/openai/gpt-image-1`).
 *
 * Strict 5-level override precedence:
 *   1. CLI (`--provider`, `--model`, `--image-model`, `--video-model`, `--llm-model`)
 *   2. Shot (`shot.provider`, `shot.model`, `shot.image_model`, `shot.video_model`)
 *   3. Storyboard (`sb.provider`, `sb.model`, `sb.image_model`, `visuals.*`, `project.*`, legacy `engine`)
 *   4. Environment (`VIDEOGEN_DEFAULT_PROVIDER`, `VIDEOGEN_DEFAULT_VIDEO_MODEL`, `VIDEOGEN_DEFAULT_IMAGE_MODEL`, `VIDEOGEN_DEFAULT_LLM_MODEL`)
 *   5. Default (`google-flow` + `Nano Banana 3` for image / `Omni 1.2 Flash` for video; `gateway` for llm)
 */

const DEFAULT_PROVIDER = 'google-flow';
const DEFAULT_IMAGE_MODEL_ID = 'nano-banana-3';
const DEFAULT_VIDEO_MODEL_ID = 'omni-1.2';
const DEFAULT_LLM_PROVIDER = 'gateway';

const PROVIDER_ALIASES = {
  'google-flow': 'google-flow',
  'gateway': 'gateway',
  'gemini': 'gemini',
  'open-media': 'open-media',
  'comfyui': 'comfyui'
};

/**
 * Model catalog covering Google Flow (live-probed on flow.google.com 2026-12-09)
 * and official headless Gemini API models.
 * Adding a new model requires only adding an entry here (or passing its exact label directly).
 */
const MODEL_CATALOG = {
  // --- Google Flow Image Models ---
  'nano-banana-3': {
    id: 'nano-banana-3',
    provider: 'google-flow',
    modality: 'image',
    displayName: 'Nano Banana 3',
    aliases: ['nano-banana-3', 'nano banana 3', 'nano_banana_3', 'nb3', 'banana-3', 'banana 3'],
    domLabels: ['Nano Banana 3'],
    triggerLabels: ['Nano Banana 3'],
    resolutions: ['1K', '2K']
  },
  'nano-banana-pro': {
    id: 'nano-banana-pro',
    provider: 'google-flow',
    modality: 'image',
    displayName: 'Nano Banana Pro',
    aliases: ['nano-banana-pro', 'nano banana pro', 'nano_banana_pro', 'nbp'],
    domLabels: ['Nano Banana Pro'],
    triggerLabels: ['Nano Banana Pro']
  },
  'nano-banana-2.1': {
    id: 'nano-banana-2.1',
    provider: 'google-flow',
    modality: 'image',
    displayName: 'Nano Banana 2.1',
    aliases: ['nano-banana-2.1', 'nano banana 2.1', 'nano_banana_2_1', 'nb2.1'],
    domLabels: ['Nano Banana 2.1'],
    triggerLabels: ['Nano Banana 2.1']
  },
  'nano-banana-2-lite': {
    id: 'nano-banana-2-lite',
    provider: 'google-flow',
    modality: 'image',
    displayName: 'Nano Banana 2 Lite',
    aliases: ['nano-banana-2-lite', 'nano banana 2 lite', 'nano_banana_2_lite', 'nb2-lite'],
    domLabels: ['Nano Banana 2 Lite'],
    triggerLabels: ['Nano Banana 2 Lite']
  },

  // --- Google Flow Video Models ---
  'omni-1.2': {
    id: 'omni-1.2',
    provider: 'google-flow',
    modality: 'video',
    displayName: 'Omni 1.2 Flash',
    aliases: [
      'omni-1.2',
      'omni 1.2',
      'omni_1_2',
      'omni-1.2-flash',
      'omni 1.2 flash',
      'omni_1_2_flash'
    ],
    domLabels: ['Omni 1.2 Flash', 'Omni 1.2'],
    triggerLabels: ['Omni 1.2 Flash', 'Omni 1.2'],
    supportedDurations: { min: 3, max: 15, default: 10 },
    supportedResolutions: ['360p', '720p', '1080p']
  },
  'omni-1.1-flash': {
    id: 'omni-1.1-flash',
    provider: 'google-flow',
    modality: 'video',
    displayName: 'Omni 1.1 Flash',
    aliases: [
      'omni-1.1-flash',
      'omni 1.1 flash',
      'omni_1_1_flash',
      'omni-1.1',
      'omni 1.1',
      'omni_1_1'
    ],
    domLabels: ['Omni 1.1 Flash', 'Omni 1.1'],
    triggerLabels: ['Omni 1.1 Flash', 'Omni 1.1'],
    supportedDurations: [4, 6, 8, 10],
    supportedResolutions: ['360p', '720p', '1080p']
  },
  'veo-3.1-lite': {
    id: 'veo-3.1-lite',
    provider: 'google-flow',
    modality: 'video',
    displayName: 'Veo 3.1 - Lite',
    aliases: ['veo-3.1-lite', 'veo 3.1 - lite', 'veo 3.1 lite', 'veo_3_1_lite'],
    domLabels: ['Veo 3.1 - Lite', 'Veo 3.1 Lite'],
    triggerLabels: ['Veo 3.1 - Lite', 'Veo 3.1 Lite'],
    supportedDurations: [4, 6, 8],
    supportedResolutions: ['720p', '1080p']
  },
  'veo-3.1-fast': {
    id: 'veo-3.1-fast',
    provider: 'google-flow',
    modality: 'video',
    displayName: 'Veo 3.1 - Fast',
    aliases: ['veo-3.1-fast', 'veo 3.1 - fast', 'veo 3.1 fast', 'veo_3_1_fast'],
    domLabels: ['Veo 3.1 - Fast', 'Veo 3.1 Fast'],
    triggerLabels: ['Veo 3.1 - Fast', 'Veo 3.1 Fast'],
    supportedDurations: [4, 6, 8],
    supportedResolutions: ['720p', '1080p']
  },
  'veo-3.1-quality': {
    id: 'veo-3.1-quality',
    provider: 'google-flow',
    modality: 'video',
    displayName: 'Veo 3.1 - Quality',
    aliases: ['veo-3.1-quality', 'veo 3.1 - quality', 'veo 3.1 quality', 'veo_3_1_quality'],
    domLabels: ['Veo 3.1 - Quality', 'Veo 3.1 Quality'],
    triggerLabels: ['Veo 3.1 - Quality', 'Veo 3.1 Quality'],
    supportedDurations: [4, 6, 8],
    supportedResolutions: ['720p', '1080p']
  },
  'veo-3.1': {
    id: 'veo-3.1',
    provider: 'google-flow',
    modality: 'video',
    displayName: 'Veo 3.1',
    aliases: ['veo-3.1', 'veo 3.1', 'veo_3_1'],
    domLabels: ['Veo 3.1'],
    triggerLabels: ['Veo 3.1'],
    supportedDurations: [4, 6, 8],
    supportedResolutions: ['720p', '1080p']
  },

  // --- Official Headless Gemini API Models (Interactions + Files API) ---
  'gemini-omni-1.2-flash': {
    id: 'gemini-omni-1.2-flash',
    provider: 'gemini',
    modality: 'video',
    displayName: 'gemini-omni-1.2-flash',
    aliases: ['gemini-omni-1.2-flash'],
    domLabels: ['gemini-omni-1.2-flash'],
    triggerLabels: ['gemini-omni-1.2-flash'],
    supportedDurations: { min: 3, max: 15, default: 10 },
    supportedResolutions: ['360p', '720p', '1080p', '4k']
  },
  'gemini-nano-banana-3': {
    id: 'gemini-nano-banana-3',
    provider: 'gemini',
    modality: 'image',
    displayName: 'gemini-nano-banana-3',
    aliases: ['gemini-nano-banana-3'],
    domLabels: ['gemini-nano-banana-3'],
    triggerLabels: ['gemini-nano-banana-3'],
    resolutions: ['1K', '2K', '4K', '8K']
  },
  'gemini-nano-banana-2.1': {
    id: 'gemini-nano-banana-2.1',
    provider: 'gemini',
    modality: 'image',
    displayName: 'gemini-nano-banana-2.1',
    aliases: ['gemini-nano-banana-2.1'],
    domLabels: ['gemini-nano-banana-2.1'],
    triggerLabels: ['gemini-nano-banana-2.1'],
    resolutions: ['1K', '2K', '4K']
  },
  'gemini-3.1-flash-lite-image': {
    id: 'gemini-3.1-flash-lite-image',
    provider: 'gemini',
    modality: 'image',
    displayName: 'gemini-3.1-flash-lite-image',
    aliases: ['gemini-3.1-flash-lite-image'],
    domLabels: ['gemini-3.1-flash-lite-image'],
    triggerLabels: ['gemini-3.1-flash-lite-image'],
    resolutions: ['1K', '2K', '4K']
  },
  'gemini-helium': {
    id: 'gemini-helium',
    provider: 'gemini',
    modality: 'llm',
    displayName: 'gemini-helium',
    aliases: ['gemini-helium'],
    domLabels: ['gemini-helium'],
    triggerLabels: ['gemini-helium']
  },
  'gemini-4-neon': {
    id: 'gemini-4-neon',
    provider: 'gemini',
    modality: 'llm',
    displayName: 'gemini-4-neon',
    aliases: ['gemini-4-neon'],
    domLabels: ['gemini-4-neon'],
    triggerLabels: ['gemini-4-neon']
  },
  'gemini-4-carbon': {
    id: 'gemini-4-carbon',
    provider: 'gemini',
    modality: 'llm',
    displayName: 'gemini-4-carbon',
    aliases: ['gemini-4-carbon'],
    domLabels: ['gemini-4-carbon'],
    triggerLabels: ['gemini-4-carbon']
  }
};

function normalizeLookupKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[_\s-]+/g, ' ')
    .trim();
}

function normalizeProviderId(raw, knownProviders = null) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (PROVIDER_ALIASES[trimmed]) return PROVIDER_ALIASES[trimmed];
  if (knownProviders && knownProviders.has(trimmed)) return trimmed;
  return trimmed;
}

function isKnownProviderPrefix(prefix, knownProviders = null) {
  if (!prefix) return false;
  const lower = String(prefix).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PROVIDER_ALIASES, lower)) return true;
  if (knownProviders && knownProviders.has(lower)) return true;
  return false;
}

/**
 * Parse a `<provider>/<model>` reference while preserving nested model IDs
 * such as `gateway/openai/gpt-image-1` or `gateway/fal-ai/kling-v2`.
 * Non-provider prefixes (e.g. `fal-ai/kling-v2` without `gateway/`) remain intact as `model`.
 */
function parseModelRef(raw, knownProviders = null) {
  if (raw === null || raw === undefined) {
    return { provider: null, model: null };
  }
  const str = String(raw).trim();
  if (!str) {
    return { provider: null, model: null };
  }
  const slashIdx = str.indexOf('/');
  if (slashIdx > 0) {
    const head = str.slice(0, slashIdx).trim();
    const tail = str.slice(slashIdx + 1).trim();
    if (tail && isKnownProviderPrefix(head, knownProviders)) {
      return {
        provider: normalizeProviderId(head, knownProviders),
        model: tail
      };
    }
  }
  return { provider: null, model: str };
}

// Build fast alias lookup table
const ALIAS_INDEX = new Map();
for (const entry of Object.values(MODEL_CATALOG)) {
  const keys = new Set([entry.id, entry.displayName, ...(entry.aliases || []), ...(entry.domLabels || [])]);
  for (const k of keys) {
    const norm = normalizeLookupKey(k);
    if (norm && !ALIAS_INDEX.has(norm)) {
      ALIAS_INDEX.set(norm, entry);
    }
  }
}

function normalizeModelId(raw, knownProviders = null) {
  const parsed = parseModelRef(raw, knownProviders);
  const cleaned = String(parsed.model || '').trim();
  if (!cleaned) return '';
  if (cleaned.includes('/')) {
    return cleaned;
  }
  const lookup = ALIAS_INDEX.get(normalizeLookupKey(cleaned));
  if (lookup) return lookup.id;
  return cleaned.toLowerCase().replace(/\s+/g, '-');
}

function findCatalogEntry(rawModel, knownProviders = null) {
  const parsed = parseModelRef(rawModel, knownProviders);
  const cleanRaw = parsed.model ? String(parsed.model).trim() : '';
  if (!cleanRaw) return null;
  const hit = ALIAS_INDEX.get(normalizeLookupKey(cleanRaw));
  if (!hit) return null;
  if (parsed.provider && hit.provider !== parsed.provider) return null;
  return hit;
}

/**
 * Resolve a model string to a catalog spec or arbitrary pass-through spec.
 */
function resolveModelSpec(rawModel, options = {}) {
  const modality = options.modality || null;
  const provider = options.provider ? normalizeProviderId(options.provider, options.knownProviders) : null;
  const parsed = parseModelRef(rawModel, options.knownProviders);
  const effectiveProvider = provider || parsed.provider || null;
  const cleanRaw = parsed.model ? String(parsed.model).trim() : '';

  if (!cleanRaw) return null;

  const normKey = normalizeLookupKey(cleanRaw);
  const catalogHit = ALIAS_INDEX.get(normKey);
  if (catalogHit && (!effectiveProvider || catalogHit.provider === effectiveProvider)) {
    if (modality && catalogHit.modality !== modality) {
      return null;
    }
    return {
      ...catalogHit,
      domLabels: [...(catalogHit.domLabels || [catalogHit.displayName])],
      triggerLabels: [...(catalogHit.triggerLabels || catalogHit.domLabels || [catalogHit.displayName])],
      isCatalogEntry: true,
      raw: cleanRaw
    };
  }

  return {
    id: cleanRaw.includes('/') ? cleanRaw : normalizeModelId(cleanRaw, options.knownProviders),
    provider: effectiveProvider,
    modality: modality || null,
    displayName: cleanRaw,
    aliases: [cleanRaw],
    domLabels: [cleanRaw],
    triggerLabels: [cleanRaw],
    isCatalogEntry: false,
    raw: cleanRaw
  };
}

/**
 * Clean a Google Flow DOM option or trigger label by stripping leading emoji,
 * dropdown icons, and multi-line deprecation notices (e.g. "Sẽ ngừng hoạt động...").
 */
function cleanDomModelLabel(rawText) {
  const str = String(rawText || '');
  const firstLine = str.split(/\r?\n/)[0] || str;
  return firstLine
    .replace(/\b(?:Sẽ ngừng hoạt động.*|Retiring.*|Deprecated.*|Will be deprecated.*)$/i, '')
    .replace(/\b(?:arrow_drop_down|expand_more|check|done)\b/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Match a single DOM dropdown option text against a resolved modelSpec.
 * Returns match rank (3 = exact cleaned label, 2 = word-boundary prefix, 1 = substring) or 0 for no match.
 */
function scoreDomModelMatch(optionText, modelSpecOrName) {
  const spec = typeof modelSpecOrName === 'string'
    ? resolveModelSpec(modelSpecOrName)
    : modelSpecOrName;
  if (!spec) return 0;

  const cleanedOpt = cleanDomModelLabel(optionText).toLowerCase();
  const fullOpt = String(optionText || '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!cleanedOpt && !fullOpt) return 0;

  const candidateLabels = Array.from(new Set(
    [...(spec.domLabels || []), spec.displayName, spec.raw]
      .filter(Boolean)
      .map(l => cleanDomModelLabel(l).toLowerCase())
      .filter(Boolean)
  ));

  let best = 0;
  for (const label of candidateLabels) {
    if (cleanedOpt === label) {
      return 3;
    }
    // Word-boundary prefix match (e.g. "omni 1.2" matches "omni 1.2 flash",
    // but "nano banana 2" does NOT match "nano banana 2.1")
    const prefixRe = new RegExp(`^${escapeRegex(label)}(?:\\s+|$)`, 'i');
    if (prefixRe.test(cleanedOpt)) {
      best = Math.max(best, 2);
      continue;
    }
    // Token-bounded containment on full text (handles inline banners when innerText flattens newlines)
    const tokenRe = new RegExp(`(?:^|\\s)${escapeRegex(label)}(?:\\s|$)`, 'i');
    if (tokenRe.test(fullOpt)) {
      best = Math.max(best, 1);
    }
  }
  return best;
}

/**
 * Pick the highest-scoring matching option index from a list of Flow dropdown items.
 * Returns -1 when no option matches (so callers fail fast with discovered options).
 */
function findMatchingDomModelIndex(options = [], modelSpecOrName) {
  if (!Array.isArray(options) || options.length === 0) return -1;
  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < options.length; i++) {
    const item = options[i];
    const text = typeof item === 'string' ? item : (item && (item.rawText || item.text || item.ariaLabel || ''));
    const score = scoreDomModelMatch(text, modelSpecOrName);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = typeof item === 'object' && item && typeof item.index === 'number' ? item.index : i;
    }
  }
  return bestIdx;
}

/**
 * Verify whether a settings trigger button text (e.g. "🍌 Nano Banana 3 crop_16_9 x1")
 * explicitly displays the requested model.
 */
function matchesTriggerModelText(triggerText, modelSpecOrName) {
  const spec = typeof modelSpecOrName === 'string'
    ? resolveModelSpec(modelSpecOrName)
    : modelSpecOrName;
  if (!spec || !triggerText) return false;

  const cleanedTrigger = String(triggerText)
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  const labels = Array.from(new Set(
    [...(spec.triggerLabels || []), ...(spec.domLabels || []), spec.displayName, spec.raw]
      .filter(Boolean)
      .map(l => cleanDomModelLabel(l).toLowerCase())
      .filter(Boolean)
  ));

  return labels.some(label => {
    const re = new RegExp(`(?:^|\\s)${escapeRegex(label)}(?:\\s|$)`, 'i');
    return re.test(cleanedTrigger);
  });
}

function inferModality(shot = {}, sb = {}, cliOptions = {}) {
  if (cliOptions && cliOptions.modality) {
    return String(cliOptions.modality).trim().toLowerCase();
  }
  if (shot && shot.modality) {
    return String(shot.modality).trim().toLowerCase();
  }
  if (shot && shot.type) {
    const t = String(shot.type).trim().toLowerCase();
    if (t === 'image' || t === 'video' || t === 'llm') return t;
  }
  const visuals = (sb && sb.visuals) || {};
  const isImageEngineToken = (val) => {
    const v = String(val || '').trim().toLowerCase();
    return v === 'image_mode' || v === 'nano_banana_pro' || v === 'image';
  };
  const isSbImage = Boolean(
    (sb && sb.render_mode === 'image') ||
    (sb && sb.format === 'minimalist_explainer') ||
    isImageEngineToken(sb && sb.engine) ||
    isImageEngineToken(sb && sb.visual_engine) ||
    visuals.mode === 'image' ||
    visuals.render_mode === 'image' ||
    isImageEngineToken(visuals.engine)
  );
  if (isSbImage) return 'image';
  if (shot && !shot.flow_prompt && shot.image_prompt) return 'image';
  return 'video';
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * Resolve effective provider & model for a generation request using strict 5-level precedence:
 *   1. CLI (`cliOptions`)
 *   2. Shot (`shot`)
 *   3. Storyboard (`sb`)
 *   4. Environment (`env`)
 *   5. Default (`google-flow` + `Nano Banana 3` / `Omni 1.2 Flash`; `gateway` for `llm`)
 */
function resolveGenerationTarget(shot = {}, sb = {}, cliOptions = {}, env = process.env, extra = {}) {
  const knownProviders = extra && extra.knownProviders ? extra.knownProviders : null;
  const modality = inferModality(shot, sb, cliOptions);
  const safeShot = shot && typeof shot === 'object' ? shot : {};
  const safeSb = sb && typeof sb === 'object' ? sb : {};
  const safeCli = cliOptions && typeof cliOptions === 'object' ? cliOptions : {};
  const safeEnv = env && typeof env === 'object' ? env : {};
  const sbVisuals = safeSb.visuals && typeof safeSb.visuals === 'object' ? safeSb.visuals : {};
  const sbProject = safeSb.project && typeof safeSb.project === 'object' ? safeSb.project : {};
  const shotVisuals = safeShot.visuals && typeof safeShot.visuals === 'object' ? safeShot.visuals : {};

  const sbDefaultModality = inferModality({}, safeSb, {});

  const pickModelForModality = (obj, subObj1 = null, subObj2 = null, allowGenericModel = true) => {
    const specific = modality === 'image'
      ? firstNonEmpty(
        obj.imageModel, obj.image_model,
        subObj1 && subObj1.image_model,
        subObj2 && subObj2.image_model
      )
      : (modality === 'llm'
        ? firstNonEmpty(
          obj.llmModel, obj.llm_model,
          subObj1 && subObj1.llm_model,
          subObj2 && subObj2.llm_model
        )
        : firstNonEmpty(
          obj.videoModel, obj.video_model,
          subObj1 && subObj1.video_model,
          subObj2 && subObj2.video_model
        ));

    if (specific) return specific;
    if (!allowGenericModel) return null;

    return firstNonEmpty(
      obj.model,
      subObj1 && subObj1.model,
      subObj2 && subObj2.model
    );
  };

  // Level 1: CLI
  const cliSpecificModel = pickModelForModality(safeCli, null, null, false);
  let cliModelRaw = cliSpecificModel || pickModelForModality(safeCli, null, null, true);
  if (!cliSpecificModel && cliModelRaw && !safeCli.modality && sbDefaultModality !== modality) {
    const cliHit = findCatalogEntry(cliModelRaw, knownProviders);
    if (cliHit && cliHit.modality !== modality) {
      cliModelRaw = null;
    }
  }
  const cliExplicitProvider = normalizeProviderId(safeCli.provider, knownProviders);

  // Level 2: Shot
  const shotModelRaw = pickModelForModality(safeShot, shotVisuals, null, modality !== 'llm');
  const shotExplicitProvider = normalizeProviderId(
    modality === 'llm'
      ? firstNonEmpty(safeShot.llm_provider)
      : firstNonEmpty(safeShot.provider, shotVisuals.provider),
    knownProviders
  );

  // Level 3: Storyboard (including legacy `engine: "nano_banana_pro"` backward compatibility)
  const allowSbGeneric = modality !== 'llm' && sbDefaultModality === modality;
  let sbModelRaw = pickModelForModality(safeSb, sbVisuals, sbProject, allowSbGeneric);
  if (!sbModelRaw && modality === 'image') {
    const legacyImageEngine = firstNonEmpty(safeSb.engine, safeSb.visual_engine, sbVisuals.engine);
    if (legacyImageEngine && normalizeLookupKey(legacyImageEngine) === 'nano banana pro') {
      sbModelRaw = 'Nano Banana Pro';
    }
  }
  const sbExplicitProvider = normalizeProviderId(
    modality === 'llm'
      ? firstNonEmpty(safeSb.llm_provider, safeSb.llm && safeSb.llm.provider)
      : firstNonEmpty(safeSb.provider, sbVisuals.provider, sbProject.provider),
    knownProviders
  );

  // Level 4: Environment
  const envModelRaw = modality === 'image'
    ? firstNonEmpty(safeEnv.VIDEOGEN_DEFAULT_IMAGE_MODEL)
    : (modality === 'llm'
      ? firstNonEmpty(safeEnv.VIDEOGEN_DEFAULT_LLM_MODEL)
      : firstNonEmpty(safeEnv.VIDEOGEN_DEFAULT_VIDEO_MODEL));
  const envExplicitProvider = normalizeProviderId(
    modality === 'llm'
      ? firstNonEmpty(safeEnv.VIDEOGEN_DEFAULT_LLM_PROVIDER)
      : firstNonEmpty(safeEnv.VIDEOGEN_DEFAULT_PROVIDER),
    knownProviders
  );

  const buildLevel = (name, explicitProvider, rawModel) => {
    const parsed = parseModelRef(rawModel, knownProviders);
    const hit = parsed.model ? findCatalogEntry(rawModel, knownProviders) : null;
    const validHit = hit && hit.modality === modality ? hit : null;
    return {
      name,
      explicitProvider,
      parsed,
      catalogHit: validHit
    };
  };

  const levels = [
    buildLevel('cli', cliExplicitProvider, cliModelRaw),
    buildLevel('shot', shotExplicitProvider, shotModelRaw),
    buildLevel('storyboard', sbExplicitProvider, sbModelRaw),
    buildLevel('env', envExplicitProvider, envModelRaw)
  ];

  let resolvedProvider = null;
  let providerSource = 'default';
  let providerLevelIdx = levels.length;
  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i];
    const candidate = lvl.explicitProvider || lvl.parsed.provider || (lvl.catalogHit ? lvl.catalogHit.provider : null);
    if (candidate) {
      resolvedProvider = candidate;
      providerSource = lvl.name;
      providerLevelIdx = i;
      break;
    }
  }
  if (!resolvedProvider) {
    resolvedProvider = modality === 'llm' ? DEFAULT_LLM_PROVIDER : DEFAULT_PROVIDER;
    providerSource = 'default';
    providerLevelIdx = levels.length;
  }

  let resolvedModelRaw = null;
  let modelSource = 'default';
  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i];
    if (!lvl.parsed.model) continue;
    const levelOwnerProvider = lvl.parsed.provider || lvl.explicitProvider || (lvl.catalogHit ? lvl.catalogHit.provider : null);
    if (levelOwnerProvider && levelOwnerProvider !== resolvedProvider) {
      if (i !== providerLevelIdx || (lvl.parsed.provider && lvl.parsed.provider !== resolvedProvider)) {
        continue;
      }
    }
    resolvedModelRaw = lvl.parsed.model;
    modelSource = lvl.name;
    break;
  }

  // Level 5 default model based on resolved provider & modality
  if (!resolvedModelRaw) {
    if (resolvedProvider === 'google-flow') {
      if (modality === 'image') resolvedModelRaw = DEFAULT_IMAGE_MODEL_ID;
      else if (modality === 'video') resolvedModelRaw = DEFAULT_VIDEO_MODEL_ID;
      else resolvedModelRaw = null;
    } else if (resolvedProvider === 'gateway') {
      if (modality === 'image') resolvedModelRaw = 'gpt-image-1';
      else if (modality === 'llm') resolvedModelRaw = 'gpt-4o-mini';
      else resolvedModelRaw = null;
    } else if (resolvedProvider === 'gemini') {
      if (modality === 'image') resolvedModelRaw = 'gemini-nano-banana-3';
      else if (modality === 'video') resolvedModelRaw = 'gemini-omni-1.2-flash';
      else if (modality === 'llm') resolvedModelRaw = 'gemini-helium';
      else resolvedModelRaw = null;
    } else if (resolvedProvider === 'comfyui') {
      if (modality === 'image' || modality === 'video') resolvedModelRaw = 'workflow';
      else resolvedModelRaw = null;
    } else if (resolvedProvider === 'open-media') {
      if (modality === 'image' || modality === 'video') resolvedModelRaw = 'auto';
      else resolvedModelRaw = null;
    }
    modelSource = 'default';
  }

  const spec = resolvedModelRaw
    ? resolveModelSpec(resolvedModelRaw, { modality, provider: resolvedProvider, knownProviders })
    : null;
  if (resolvedModelRaw && !spec) {
    const mismatchHit = findCatalogEntry(resolvedModelRaw, knownProviders);
    const mismatchModality = mismatchHit ? mismatchHit.modality : 'incompatible';
    const err = new Error(
      `[Provider Config Error] Model "${resolvedModelRaw}" (${resolvedProvider}) thuộc chế độ "${mismatchModality}", không tương thích với chế độ "${modality}".`
    );
    err.code = 'PROVIDER_CONFIG_ERROR';
    err.fatal = true;
    err.retryable = false;
    throw err;
  }
  const modelId = spec ? spec.id : null;
  const displayName = spec ? spec.displayName : null;

  return {
    provider: resolvedProvider,
    modality,
    modelId,
    model: displayName,
    rawModel: resolvedModelRaw,
    qualifiedModel: modelId ? `${resolvedProvider}/${modelId}` : resolvedProvider,
    spec,
    sources: {
      provider: providerSource,
      model: modelSource
    }
  };
}

function listCatalogModels(filter = {}) {
  return Object.values(MODEL_CATALOG).filter(entry => {
    if (filter.provider && entry.provider !== filter.provider) return false;
    if (filter.modality && entry.modality !== filter.modality) return false;
    return true;
  });
}

module.exports = {
  DEFAULT_PROVIDER,
  DEFAULT_IMAGE_MODEL_ID,
  DEFAULT_VIDEO_MODEL_ID,
  DEFAULT_LLM_PROVIDER,
  PROVIDER_ALIASES,
  MODEL_CATALOG,
  normalizeLookupKey,
  normalizeProviderId,
  normalizeModelId,
  parseModelRef,
  resolveModelSpec,
  cleanDomModelLabel,
  scoreDomModelMatch,
  findMatchingDomModelIndex,
  matchesTriggerModelText,
  inferModality,
  resolveGenerationTarget,
  listCatalogModels
};

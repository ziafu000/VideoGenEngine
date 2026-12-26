'use strict';

/**
 * engine/tts_providers/index.js: Modular TTS Provider Registry & Router.
 *
 * Mirrors engine/providers/index.js with zero npm runtime dependencies:
 *   - registerTtsProvider() / unregisterTtsProvider() / getTtsProvider() / listTtsProviders()
 *   - Single source of truth for all 7 first-class TTS adapters (vieneu, chatterbox,
 *     omnivoice, qwen3-tts, kokoro, f5-tts, elevenlabs) plus built-in "none" silent-cinema
 *   - Deterministic `provider: "auto"` routing based on voice.language + local hardware/env
 *     (including Kokoro-82M 0-VRAM CPU English fallback and OmniVoice multilingual routing)
 *     while preserving legacy unset default ("vieneu")
 *   - Structured JSON-serializable missing-dependency error helpers (TTS_MISSING_DEP)
 */

const config = require('../config');
const helpers = require('./helpers');
const vieneuProvider = require('./vieneu');
const chatterboxProvider = require('./chatterbox');
const omnivoiceProvider = require('./omnivoice');
const qwen3TtsProvider = require('./qwen3_tts');
const kokoroProvider = require('./kokoro');
const f5Provider = require('./f5');
const elevenlabsProvider = require('./elevenlabs');
const { PLANNED_TTS_PROVIDERS, NONE_TTS_PROVIDER } = require('./planned');

const registry = new Map();
const aliasIndex = new Map();

function normalizeProviderRecord(provider) {
  if (!provider || typeof provider !== 'object' || !provider.id || typeof provider.id !== 'string') {
    throw new Error('registerTtsProvider requires an object with a valid string "id".');
  }
  const id = provider.id.trim().toLowerCase();
  if (!id || id === 'auto') {
    throw new Error(`Invalid TTS provider id "${provider.id}". "auto" is a reserved routing keyword.`);
  }
  const aliases = Array.isArray(provider.aliases)
    ? Array.from(new Set(provider.aliases.map(a => String(a || '').trim().toLowerCase()).filter(a => a && a !== id && a !== 'auto')))
    : [];
  const caps = (provider.capabilities && typeof provider.capabilities === 'object') ? provider.capabilities : {};
  const languages = Array.isArray(provider.languages) && provider.languages.length > 0
    ? provider.languages.map(l => String(l).trim().toLowerCase())
    : ['multi'];
  const implemented = provider.implemented !== undefined
    ? Boolean(provider.implemented)
    : (typeof provider.synthesizeStoryboard === 'function');

  return {
    ...provider,
    id,
    aliases,
    name: provider.name || id,
    mode: provider.mode || (provider.requiresBridge ? 'cdp-browser' : 'local-gpu'),
    hardware: provider.hardware || (provider.requiresBridge ? 'Browser CDP' : 'CPU / GPU'),
    languages,
    license: provider.license || 'Custom',
    recommended: provider.recommended || 'custom',
    implemented,
    requiresBridge: Boolean(provider.requiresBridge),
    import_name: provider.import_name !== undefined ? provider.import_name : null,
    alt_import_names: Array.isArray(provider.alt_import_names) ? [...provider.alt_import_names] : [],
    missing_package: provider.missing_package !== undefined ? provider.missing_package : (provider.import_name || null),
    python_env_key: provider.python_env_key !== undefined ? provider.python_env_key : null,
    requirements_file: provider.requirements_file !== undefined ? provider.requirements_file : null,
    default_model: provider.default_model !== undefined ? provider.default_model : null,
    default_backend: provider.default_backend !== undefined ? provider.default_backend : 'auto',
    setup_hint: provider.setup_hint || `Custom registered TTS provider "${id}".`,
    fix_command: provider.fix_command !== undefined ? provider.fix_command : null,
    fallback_suggestion: provider.fallback_suggestion !== undefined ? provider.fallback_suggestion : null,
    capabilities: {
      tts: caps.tts !== undefined ? Boolean(caps.tts) : (id !== 'none'),
      voice_cloning: Boolean(caps.voice_cloning),
      voice_design: Boolean(caps.voice_design),
      paralinguistic_tags: Boolean(caps.paralinguistic_tags),
      batch: Boolean(caps.batch),
      onnx_cpu: Boolean(caps.onnx_cpu)
    }
  };
}

function registerTtsProvider(provider) {
  const normalized = normalizeProviderRecord(provider);
  const existing = registry.get(normalized.id);
  if (existing && Array.isArray(existing.aliases)) {
    for (const oldAlias of existing.aliases) {
      if (aliasIndex.get(oldAlias) === normalized.id) {
        aliasIndex.delete(oldAlias);
      }
    }
  }
  registry.set(normalized.id, normalized);
  for (const alias of normalized.aliases) {
    aliasIndex.set(alias, normalized.id);
  }
  return normalized;
}

function unregisterTtsProvider(id) {
  if (!id) return false;
  const norm = String(id).trim().toLowerCase();
  const canonical = registry.has(norm) ? norm : aliasIndex.get(norm);
  if (!canonical || !registry.has(canonical)) return false;
  const existing = registry.get(canonical);
  if (existing && Array.isArray(existing.aliases)) {
    for (const alias of existing.aliases) {
      if (aliasIndex.get(alias) === canonical) aliasIndex.delete(alias);
    }
  }
  return registry.delete(canonical);
}

function getTtsProvider(id) {
  if (!id || typeof id !== 'string') return null;
  const norm = id.trim().toLowerCase();
  if (!norm) return null;
  if (registry.has(norm)) return registry.get(norm);
  const aliased = aliasIndex.get(norm);
  return aliased ? (registry.get(aliased) || null) : null;
}

function toPublicMetadata(p) {
  return {
    id: p.id,
    aliases: [...(p.aliases || [])],
    name: p.name,
    mode: p.mode,
    hardware: p.hardware,
    languages: [...(p.languages || [])],
    license: p.license,
    recommended: p.recommended,
    implemented: Boolean(p.implemented),
    requiresBridge: Boolean(p.requiresBridge),
    import_name: p.import_name,
    alt_import_names: [...(p.alt_import_names || [])],
    missing_package: p.missing_package,
    python_env_key: p.python_env_key,
    requirements_file: p.requirements_file,
    default_model: p.default_model,
    default_backend: p.default_backend,
    capabilities: { ...(p.capabilities || {}) },
    setup_hint: p.setup_hint,
    fix_command: p.fix_command,
    fallback_suggestion: p.fallback_suggestion
  };
}

function listTtsProviders(options = {}) {
  const includePlanned = options.includePlanned !== false;
  const includeNone = options.includeNone !== false;
  const implementedOnly = Boolean(options.implementedOnly);

  const out = [];
  for (const p of registry.values()) {
    if (!includeNone && p.id === 'none') continue;
    if ((!includePlanned || implementedOnly) && !p.implemented) continue;
    out.push(toPublicMetadata(p));
  }
  return out;
}

function getPlannedTtsProviderIds() {
  return Array.from(registry.values())
    .filter(p => !p.implemented)
    .map(p => p.id);
}

function getTtsEngineSpec(providerId) {
  const p = getTtsProvider(providerId);
  return p ? toPublicMetadata(p) : null;
}

function getTtsCatalog() {
  return listTtsProviders({ includePlanned: true, includeNone: true });
}

// Register all 7 built-in first-class TTS providers + silent-cinema ("none") in canonical display order
registerTtsProvider(vieneuProvider);
registerTtsProvider(chatterboxProvider);
registerTtsProvider(omnivoiceProvider);
registerTtsProvider(qwen3TtsProvider);
registerTtsProvider(kokoroProvider);
registerTtsProvider(f5Provider);
for (const planned of PLANNED_TTS_PROVIDERS) {
  registerTtsProvider(planned);
}
registerTtsProvider(elevenlabsProvider);
registerTtsProvider(NONE_TTS_PROVIDER);

function normalizeLanguageCode(storyboardData = {}) {
  const raw = (storyboardData && storyboardData.voice && storyboardData.voice.language)
    || (storyboardData && storyboardData.language)
    || (storyboardData && storyboardData.project && storyboardData.project.language)
    || 'en';
  const norm = String(raw || 'en').trim().toLowerCase();
  if (norm === 'vi' || norm.startsWith('vi-') || norm.startsWith('vi_') || norm === 'vietnamese') return 'vi';
  if (norm === 'en' || norm.startsWith('en-') || norm.startsWith('en_') || norm === 'english') return 'en';
  if (norm === 'zh' || norm.startsWith('zh-') || norm.startsWith('zh_') || norm === 'chinese') return 'zh';
  return norm || 'en';
}

function checkTtsPythonAvailability(providerId, options = {}) {
  const spec = getTtsProvider(providerId);
  const env = (options && options.env) || process.env;
  if (!spec) return { ok: false, status: 'unknown', python_bin: null };
  if (spec.id === 'none') return { ok: true, status: 'ready', python_bin: null };
  if (spec.requiresBridge) {
    const online = Boolean(options && options.renderCdpOnline);
    return { ok: online, status: online ? 'ready' : 'cdp_offline', python_bin: null };
  }
  const pyBin = config.resolveTtsPython(spec.id, { env });
  if (!spec.implemented) {
    return { ok: false, status: 'planned', python_bin: helpers.maskPathValue(pyBin) };
  }
  if (!spec.import_name) {
    return { ok: true, status: 'ready', python_bin: null };
  }
  if (options && options.skipPythonProbe) {
    return { ok: false, status: 'missing_dep', python_bin: helpers.maskPathValue(pyBin) };
  }
  const imports = [spec.import_name, ...(spec.alt_import_names || [])].filter(Boolean);
  const res = helpers.checkPythonModuleAvailable(pyBin, imports, options);
  return {
    ok: res.ok,
    status: res.ok ? 'ready' : 'missing_dep',
    pythonMissing: res.pythonMissing,
    missingModule: res.missingModule,
    python_bin: helpers.maskPathValue(pyBin)
  };
}

function detectGpuAvailableForAuto(options = {}) {
  if (options && options.hardware && options.hardware.gpu) {
    return Boolean(options.hardware.gpu.available);
  }
  if (options && typeof options.gpuAvailable === 'boolean') {
    return options.gpuAvailable;
  }
  if (options && options.skipGpuProbe) {
    return false;
  }
  try {
    const capabilities = require('../capabilities');
    const hw = capabilities.detectHardware(options);
    return Boolean(hw && hw.gpu && hw.gpu.available);
  } catch {
    return false;
  }
}

/**
 * Resolve the effective TTS provider with full diagnostic detail.
 *
 * Rules:
 * - Unset `voice.provider` / `tts_provider` / `env.TTS_PROVIDER`: preserves legacy default `'vieneu'`.
 * - Explicit `'auto'`: selects best available/recommended provider from `voice.language` + hardware + local env
 *   (EN GPU -> chatterbox, EN CPU -> kokoro, VI -> vieneu, multi -> omnivoice).
 * - Registered custom or built-in providers (`vieneu`, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`,
 *   `f5-tts` + aliases `f5`/`f5tts`, `elevenlabs`, `none`): returns canonical registered ID.
 */
function resolveTtsProviderDetail(storyboardData = {}, env = process.env, options = {}) {
  const raw = (storyboardData && storyboardData.voice && storyboardData.voice.provider)
    || (storyboardData && storyboardData.tts_provider)
    || (env && env.TTS_PROVIDER)
    || '';

  const normalized = String(raw || '').trim().toLowerCase();

  // Preserve 100% deterministic legacy default when unset
  if (!normalized) {
    return {
      provider: 'vieneu',
      requested: null,
      auto: false,
      language: normalizeLanguageCode(storyboardData),
      reason: 'default_legacy_vieneu',
      ready: null
    };
  }

  // Automatic routing based on language + hardware + local readiness
  if (normalized === 'auto') {
    const lang = normalizeLanguageCode(storyboardData);
    const gpuAvailable = detectGpuAvailableForAuto(options);
    const probeOpts = { ...options, env };
    const probeCache = new Map();
    const isReady = (pid) => {
      if (!probeCache.has(pid)) {
        probeCache.set(pid, checkTtsPythonAvailability(pid, probeOpts).ok);
      }
      return probeCache.get(pid);
    };

    const pick = (providerId, reason, ready) => ({
      provider: providerId,
      requested: 'auto',
      auto: true,
      language: lang,
      gpu_available: gpuAvailable,
      reason,
      ready
    });

    if (lang === 'vi') {
      if (isReady('vieneu')) return pick('vieneu', 'auto:vi:vieneu_ready', true);
      if (isReady('omnivoice')) return pick('omnivoice', 'auto:vi:omnivoice_ready', true);
      if (isReady('elevenlabs')) return pick('elevenlabs', 'auto:vi:elevenlabs_cdp_ready', true);
      return pick('vieneu', 'auto:vi:vieneu_recommended', false);
    }

    if (lang === 'en') {
      const chatterboxPreferred = gpuAvailable || Boolean(env && env.CHATTERBOX_PYTHON);
      if (isReady('chatterbox') && chatterboxPreferred) return pick('chatterbox', 'auto:en:chatterbox_ready', true);
      if (!gpuAvailable && isReady('kokoro')) return pick('kokoro', 'auto:en:kokoro_cpu_ready', true);
      if (isReady('kokoro')) return pick('kokoro', 'auto:en:kokoro_ready', true);
      if (isReady('f5-tts')) return pick('f5-tts', 'auto:en:f5_ready', true);
      if (isReady('chatterbox')) return pick('chatterbox', 'auto:en:chatterbox_cpu_ready', true);
      if (isReady('omnivoice')) return pick('omnivoice', 'auto:en:omnivoice_ready', true);
      if (isReady('qwen3-tts')) return pick('qwen3-tts', 'auto:en:qwen3_tts_ready', true);
      if (isReady('vieneu')) return pick('vieneu', 'auto:en:vieneu_ready', true);
      if (isReady('elevenlabs')) return pick('elevenlabs', 'auto:en:elevenlabs_cdp_ready', true);
      if (gpuAvailable) return pick('chatterbox', 'auto:en:chatterbox_recommended_gpu', false);
      return pick('kokoro', 'auto:en:kokoro_recommended_cpu_fallback', false);
    }

    if (lang === 'zh') {
      if (isReady('qwen3-tts')) return pick('qwen3-tts', 'auto:zh:qwen3_tts_ready', true);
      if (isReady('omnivoice')) return pick('omnivoice', 'auto:zh:omnivoice_ready', true);
      if (isReady('f5-tts')) return pick('f5-tts', 'auto:zh:f5_ready', true);
      if (isReady('kokoro')) return pick('kokoro', 'auto:zh:kokoro_ready', true);
      if (isReady('elevenlabs')) return pick('elevenlabs', 'auto:zh:elevenlabs_cdp_ready', true);
      return gpuAvailable
        ? pick('qwen3-tts', 'auto:zh:qwen3_tts_recommended_gpu', false)
        : pick('f5-tts', 'auto:zh:f5_recommended', false);
    }

    // Multilingual / other languages
    if (isReady('omnivoice')) return pick('omnivoice', 'auto:multi:omnivoice_ready', true);
    if (isReady('qwen3-tts')) return pick('qwen3-tts', 'auto:multi:qwen3_tts_ready', true);
    if (isReady('chatterbox') && gpuAvailable) return pick('chatterbox', 'auto:multi:chatterbox_ready', true);
    if (isReady('kokoro')) return pick('kokoro', 'auto:multi:kokoro_ready', true);
    if (isReady('vieneu')) return pick('vieneu', 'auto:multi:vieneu_ready', true);
    if (isReady('f5-tts')) return pick('f5-tts', 'auto:multi:f5_ready', true);
    if (isReady('chatterbox')) return pick('chatterbox', 'auto:multi:chatterbox_cpu_ready', true);
    if (isReady('elevenlabs')) return pick('elevenlabs', 'auto:multi:elevenlabs_cdp_ready', true);
    return gpuAvailable
      ? pick('omnivoice', 'auto:multi:omnivoice_recommended_gpu', false)
      : pick('kokoro', 'auto:multi:kokoro_recommended_cpu', false);
  }

  const matched = getTtsProvider(normalized);
  if (matched) {
    if (!matched.implemented) {
      throw new Error(
        `TTS provider "${matched.id}" is planned and not yet runnable (${matched.requirements_file || 'upcoming'}). ` +
        `Switch voice.provider to "chatterbox", "vieneu", "omnivoice", "qwen3-tts", "kokoro", "f5-tts", "auto", or "elevenlabs".`
      );
    }
    return {
      provider: matched.id,
      requested: raw,
      auto: false,
      language: normalizeLanguageCode(storyboardData),
      reason: 'explicit',
      ready: null
    };
  }

  const runnableIds = listTtsProviders({ implementedOnly: true, includeNone: false }).map(p => p.id);
  throw new Error(
    `Unsupported TTS provider "${raw}". Supported providers: ${runnableIds.join(', ')}, auto (aliases: f5, f5tts).`
  );
}

function resolveTtsProvider(storyboardData = {}, env = process.env, options = {}) {
  return resolveTtsProviderDetail(storyboardData, env, options).provider;
}

function ttsProviderRequiresBridge(storyboardData = {}, env = process.env, options = {}) {
  const providerId = resolveTtsProvider(storyboardData, env, options);
  const spec = getTtsProvider(providerId);
  return Boolean(spec && spec.requiresBridge);
}

async function synthesizeStoryboard(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const detail = resolveTtsProviderDetail(storyboardData, env, options);
  const provider = getTtsProvider(detail.provider);

  if (!provider || typeof provider.synthesizeStoryboard !== 'function') {
    throw new Error(`TTS provider "${detail.provider}" does not implement synthesizeStoryboard().`);
  }

  if (detail.auto) {
    console.log(`[TTS Auto-Router] Selected "${detail.provider}" for language="${detail.language}" (${detail.reason}).`);
  }

  return await provider.synthesizeStoryboard(storyboardData, targetShotIds, sbPath, options);
}

module.exports = {
  registerTtsProvider,
  unregisterTtsProvider,
  getTtsProvider,
  listTtsProviders,
  getTtsCatalog,
  getTtsEngineSpec,
  getPlannedTtsProviderIds,
  resolveTtsProvider,
  resolveTtsProviderDetail,
  ttsProviderRequiresBridge,
  checkTtsPythonAvailability,
  synthesizeStoryboard,
  buildMissingTtsDepError: helpers.buildMissingTtsDepError,
  isTtsMissingDepError: helpers.isTtsMissingDepError,
  helpers,
  providers: {
    vieneu: vieneuProvider,
    chatterbox: chatterboxProvider,
    omnivoice: omnivoiceProvider,
    'qwen3-tts': qwen3TtsProvider,
    kokoro: kokoroProvider,
    'f5-tts': f5Provider,
    elevenlabs: elevenlabsProvider
  }
};

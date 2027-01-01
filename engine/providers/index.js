/**
 * engine/providers/index.js: Unified Provider Registry & Multi-Provider Router.
 *
 * Central entry point for visual (`image`, `video`, `character_sheet`) and `llm`
 * generation across interchangeable providers (`google-flow`, `gateway`, `gemini`, `open-media`, or custom).
 *
 * Enforces:
 *   - 5-level override resolution (`CLI > Shot > Storyboard > .env > Default`)
 *   - Pre-render fail-fast capability validation (`image`, `video`, `video_ingredients`, `character_sheet`, `llm`)
 *   - Fail-closed paid-call budget cap (`--max-paid-calls` / `VIDEOGEN_MAX_PAID_CALLS`, `PaidCallBudget`) before billable remote calls
 *   - Content-hash caching incorporating `provider` and normalized `model`
 *   - Shared post-render MD5 zero-dupe guard and `ffprobe` validation
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');
const catalog = require('./catalog');
const googleFlowProvider = require('./google_flow');
const gatewayProvider = require('./gateway');
const geminiProvider = require('./gemini');
const openMediaProvider = require('./open_media');
const comfyuiProvider = require('./comfyui');

const registry = new Map();

function registerProvider(provider) {
  if (!provider || typeof provider !== 'object' || !provider.id || typeof provider.id !== 'string') {
    throw new Error('registerProvider yêu cầu object có thuộc tính "id" hợp lệ.');
  }
  const id = provider.id.trim().toLowerCase();
  const caps = provider.capabilities && typeof provider.capabilities === 'object'
    ? provider.capabilities
    : {};

  const bridgeTabs = Array.isArray(provider.bridgeTabs)
    ? Array.from(new Set(provider.bridgeTabs.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)))
    : [];
  const postImageDelayMs = (typeof provider.postImageDelayMs === 'number' && Number.isFinite(provider.postImageDelayMs) && provider.postImageDelayMs > 0)
    ? provider.postImageDelayMs
    : 0;

  const normalized = {
    ...provider,
    id,
    name: provider.name || id,
    requiresBridge: Boolean(provider.requiresBridge),
    bridgeTabs,
    isPaid: Boolean(provider.isPaid),
    postImageDelayMs,
    capabilities: {
      image: Boolean(caps.image),
      video: Boolean(caps.video),
      video_ingredients: Boolean(caps.video_ingredients),
      character_sheet: Boolean(caps.character_sheet),
      llm: Boolean(caps.llm)
    }
  };
  registry.set(id, normalized);
  return normalized;
}

function unregisterProvider(id) {
  if (!id) return false;
  return registry.delete(String(id).trim().toLowerCase());
}

function getKnownProviderIds() {
  return new Set(registry.keys());
}

function resolveGenerationTarget(shot = {}, sb = {}, cliOptions = {}, env = process.env, extra = {}) {
  return catalog.resolveGenerationTarget(shot, sb, cliOptions, env, {
    ...extra,
    knownProviders: extra && extra.knownProviders ? extra.knownProviders : getKnownProviderIds()
  });
}

function getProvider(id) {
  if (!id) return null;
  const normalizedId = catalog.normalizeProviderId(id, getKnownProviderIds());
  return registry.get(normalizedId) || null;
}

function listProviders() {
  return Array.from(registry.values()).map(p => ({
    id: p.id,
    name: p.name,
    requiresBridge: Boolean(p.requiresBridge),
    bridgeTabs: Array.isArray(p.bridgeTabs) ? [...p.bridgeTabs] : [],
    isPaid: Boolean(p.isPaid),
    capabilities: { ...p.capabilities }
  }));
}

/**
 * Determine whether a provider executes billable remote API calls (`gemini`, `gateway`,
 * or custom providers registered with `isPaid: true`).
 * `google-flow` CDP, `offline`, and cache hits are NOT classified as paid remote API calls.
 */
function isPaidProvider(providerOrId) {
  if (!providerOrId) return false;
  if (typeof providerOrId === 'object') {
    return Boolean(providerOrId.isPaid);
  }
  const normId = String(providerOrId).trim().toLowerCase();
  if (!normId || normId === 'offline' || normId === 'google-flow' || normId === 'open-media') return false;
  const reg = getProvider(normId);
  if (reg) return Boolean(reg.isPaid);
  return normId === 'gemini' || normId === 'gateway';
}

/**
 * Parse and validate a non-negative integer `--max-paid-calls` / `VIDEOGEN_MAX_PAID_CALLS` value.
 * Returns `null` when unset (unless `required: true`), or a non-negative integer >= 0.
 * Throws a structured `INVALID_MAX_PAID_CALLS` error on negative, fractional, or non-numeric input.
 */
function parseMaxPaidCalls(rawValue, options = {}) {
  const source = (options && options.source) || '--max-paid-calls';
  if (rawValue === undefined || rawValue === null || (typeof rawValue === 'string' && rawValue.trim() === '')) {
    if (options && options.required) {
      const err = new Error(`Invalid ${source}: expected a non-negative integer (e.g. 0, 5, 10).`);
      err.code = 'INVALID_MAX_PAID_CALLS';
      err.fatal = true;
      throw err;
    }
    return null;
  }

  const str = typeof rawValue === 'number' ? String(rawValue) : String(rawValue).trim();
  if (!/^\d+$/.test(str)) {
    const err = new Error(`Invalid ${source} value "${rawValue}": must be a non-negative integer (0, 1, 2, ...).`);
    err.code = 'INVALID_MAX_PAID_CALLS';
    err.fatal = true;
    throw err;
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < 0) {
    const err = new Error(`Invalid ${source} value "${rawValue}": must be a safe non-negative integer.`);
    err.code = 'INVALID_MAX_PAID_CALLS';
    err.fatal = true;
    throw err;
  }
  return num;
}

/**
 * Resolve effective max paid calls from explicit option (CLI/caller) > env `VIDEOGEN_MAX_PAID_CALLS` > null (unlimited).
 */
function resolveMaxPaidCalls(options = {}, env = process.env) {
  if (options && options.maxPaidCalls !== undefined && options.maxPaidCalls !== null) {
    return parseMaxPaidCalls(options.maxPaidCalls, { source: '--max-paid-calls' });
  }
  const safeEnv = env || process.env;
  if (safeEnv && safeEnv.VIDEOGEN_MAX_PAID_CALLS !== undefined && String(safeEnv.VIDEOGEN_MAX_PAID_CALLS).trim() !== '') {
    return parseMaxPaidCalls(safeEnv.VIDEOGEN_MAX_PAID_CALLS, { source: 'VIDEOGEN_MAX_PAID_CALLS' });
  }
  return null;
}

function isMaxPaidCallsError(err) {
  return Boolean(err && err.code === 'MAX_PAID_CALLS_EXCEEDED');
}

class PaidCallBudget {
  constructor(limit = null) {
    this.limit = limit === null || limit === undefined ? null : parseMaxPaidCalls(limit, { source: '--max-paid-calls' });
    this.used = 0;
    this.calls = [];
  }

  consume(context = {}) {
    const providerId = typeof context.provider === 'object' && context.provider !== null
      ? context.provider.id
      : context.provider;
    if (!isPaidProvider(context.provider)) {
      return { charged: false, used: this.used, limit: this.limit };
    }
    if (this.limit !== null && this.used + 1 > this.limit) {
      const modalityLabel = context.modality || 'api';
      const shotSuffix = context.shotId ? ` for shot "${context.shotId}"` : '';
      const err = new Error(
        `Paid API call budget exceeded (${this.used}/${this.limit}) before ${modalityLabel} call to provider "${providerId}"${shotSuffix}. ` +
        `Aborted fail-closed before sending HTTP request.`
      );
      err.code = 'MAX_PAID_CALLS_EXCEEDED';
      err.limit = this.limit;
      err.used = this.used;
      err.provider = providerId || null;
      err.modality = context.modality || null;
      err.shotId = context.shotId || null;
      err.fatal = true;
      err.retryable = false;
      err.next_step = `Re-run with --max-paid-calls ${this.used + 1} (or higher), or use cached renders / --provider offline.`;
      throw err;
    }
    this.used += 1;
    this.calls.push({
      provider: providerId || null,
      modality: context.modality || null,
      model: context.model || null,
      shotId: context.shotId || null
    });
    return { charged: true, used: this.used, limit: this.limit };
  }
}

function createPaidCallBudget(limit = null) {
  return new PaidCallBudget(limit);
}

function resolveActivePaidCallBudget(options = {}, env = process.env) {
  if (options && options.paidCallBudget instanceof PaidCallBudget) {
    return options.paidCallBudget;
  }
  const limit = resolveMaxPaidCalls(options, env);
  if (limit === null) return null;
  return new PaidCallBudget(limit);
}

function resolveProvider(id) {
  const provider = getProvider(id);
  if (!provider) {
    const available = Array.from(registry.keys()).join(', ');
    throw new Error(`Provider không tồn tại: "${id}". Các provider đã đăng ký: [${available}].`);
  }
  return provider;
}

/**
 * Fail-fast capability check before running generation or opening browser sessions.
 */
function validateCapabilities(provider, requirements = {}, contextLabel = 'request') {
  const caps = (provider && provider.capabilities) || {};
  const pid = (provider && provider.id) || 'unknown';

  if (requirements.image && !caps.image) {
    throw new Error(`[Provider Capability Error] Provider "${pid}" không hỗ trợ tạo ảnh (image) cho ${contextLabel}.`);
  }
  if (requirements.video && !caps.video) {
    throw new Error(`[Provider Capability Error] Provider "${pid}" không hỗ trợ tạo video (video) cho ${contextLabel}.`);
  }
  if (requirements.llm && !caps.llm) {
    throw new Error(`[Provider Capability Error] Provider "${pid}" không hỗ trợ LLM text/vision (llm) cho ${contextLabel}. Hãy dùng --provider=gateway hoặc --provider=gemini.`);
  }
  if (requirements.video_ingredients && !caps.video_ingredients) {
    throw new Error(
      `[Provider Capability Error] ${contextLabel} sử dụng ingredients / reference_video / characters[], nhưng provider "${pid}" không hỗ trợ "video_ingredients". ` +
      `Hãy chuyển sang --provider=google-flow hoặc bỏ ingredients trên shot này.`
    );
  }
  if (requirements.character_sheet && !caps.character_sheet) {
    throw new Error(
      `[Provider Capability Error] ${contextLabel} yêu cầu tạo tài sản nhân vật (character_sheet), nhưng provider "${pid}" không hỗ trợ "character_sheet". ` +
      `Hãy dùng --provider=google-flow.`
    );
  }
  return true;
}

// Register built-in providers
registerProvider(googleFlowProvider);
registerProvider(gatewayProvider);
registerProvider(geminiProvider);
registerProvider(openMediaProvider);
registerProvider(comfyuiProvider);

function cleanupStaleAttributionSidecars(outFile, providerId) {
  if (!outFile) return;
  if (providerId !== 'open-media') {
    openMediaProvider.removeAttributionSidecar(outFile);
  }
  const ext = path.extname(outFile).toLowerCase();
  const altExt = ext === '.png' ? '.mp4' : (ext === '.mp4' ? '.png' : null);
  if (altExt) {
    const altFile = path.join(path.dirname(outFile), `${path.basename(outFile, ext)}${altExt}`);
    openMediaProvider.removeAttributionSidecar(altFile);
  }
}

/**
 * Single image generation entry point via Unified Provider Registry.
 */
async function generateImage(options = {}) {
  const {
    shot = {},
    storyboard = {},
    env = process.env
  } = options;

  const target = resolveGenerationTarget(
    shot,
    storyboard,
    {
      provider: options.provider,
      model: options.model,
      imageModel: options.imageModel,
      modality: 'image'
    },
    env
  );

  const provider = resolveProvider(target.provider);
  validateCapabilities(provider, { image: true }, options.contextLabel || 'image generation');

  if (typeof provider.generateImage !== 'function') {
    throw new Error(`Provider "${provider.id}" chưa cài đặt phương thức generateImage().`);
  }

  const budget = resolveActivePaidCallBudget(options, env);
  if (budget) {
    budget.consume({
      provider,
      modality: 'image',
      model: target.modelId || target.model,
      shotId: options.shotId || (shot && shot.id) || null
    });
  }

  const imgRes = await provider.generateImage({
    ...options,
    model: target.model,
    modelId: target.modelId,
    modelSpec: target.spec,
    provider: provider.id,
    env
  });
  if (options.outputPath) {
    cleanupStaleAttributionSidecars(options.outputPath, provider.id);
  }
  return imgRes;
}

/**
 * Single video generation entry point via Unified Provider Registry.
 */
async function generateVideo(options = {}) {
  const {
    shot = {},
    storyboard = {},
    ingredients = [],
    env = process.env
  } = options;

  const target = resolveGenerationTarget(
    shot,
    storyboard,
    {
      provider: options.provider,
      model: options.model,
      videoModel: options.videoModel,
      modality: 'video'
    },
    env
  );

  const provider = resolveProvider(target.provider);
  const hasIngredients = Array.isArray(ingredients) && ingredients.length > 0;
  validateCapabilities(
    provider,
    { video: true, video_ingredients: hasIngredients },
    options.contextLabel || `video generation (${options.shotId || 'shot'})`
  );

  if (typeof provider.generateVideo !== 'function') {
    throw new Error(`Provider "${provider.id}" chưa cài đặt phương thức generateVideo().`);
  }

  const budget = resolveActivePaidCallBudget(options, env);
  if (budget) {
    budget.consume({
      provider,
      modality: 'video',
      model: target.modelId || target.model,
      shotId: options.shotId || (shot && shot.id) || null
    });
  }

  const vidRes = await provider.generateVideo({
    ...options,
    model: target.model,
    modelId: target.modelId,
    modelSpec: target.spec,
    provider: provider.id,
    ingredients,
    env
  });
  if (options.outputPath) {
    cleanupStaleAttributionSidecars(options.outputPath, provider.id);
  }
  return vidRes;
}

/**
 * Text / Multimodal Vision completion entry point via Unified Provider Registry.
 */
async function generateText(options = {}) {
  const {
    shot = {},
    storyboard = {},
    env = process.env
  } = options;

  const target = resolveGenerationTarget(
    shot,
    storyboard,
    {
      provider: options.provider,
      model: options.model,
      llmModel: options.llmModel,
      modality: 'llm'
    },
    env
  );

  const provider = resolveProvider(target.provider);
  validateCapabilities(provider, { llm: true }, options.contextLabel || 'llm generateText');

  if (typeof provider.generateText !== 'function') {
    throw new Error(`Provider "${provider.id}" chưa cài đặt phương thức generateText().`);
  }

  const budget = resolveActivePaidCallBudget(options, env);
  if (budget) {
    budget.consume({
      provider,
      modality: 'llm',
      model: target.modelId || target.model,
      shotId: options.shotId || (shot && shot.id) || null
    });
  }

  return await provider.generateText({
    ...options,
    model: target.model,
    modelId: target.modelId,
    modelSpec: target.spec,
    provider: provider.id,
    env
  });
}

/**
 * Character sheet creation routed through Unified Provider Registry with fail-fast capability check.
 */
async function createCharacterAssets(sb, options = {}) {
  const env = options.env || process.env;
  const target = resolveGenerationTarget(
    {},
    sb || {},
    {
      provider: options.provider,
      model: options.model,
      imageModel: options.imageModel,
      modality: 'image'
    },
    env
  );

  const provider = resolveProvider(target.provider);
  validateCapabilities(provider, { character_sheet: true }, 'createCharacterAssets');

  if (typeof provider.createCharacterAssets !== 'function') {
    throw new Error(`Provider "${provider.id}" chưa cài đặt phương thức createCharacterAssets().`);
  }

  const budget = resolveActivePaidCallBudget(options, env);
  if (budget && Array.isArray(sb && sb.characters) && sb.characters.length > 0) {
    budget.consume({
      provider,
      modality: 'character_sheet',
      model: target.modelId || target.model,
      shotId: null
    });
  }

  return await provider.createCharacterAssets(sb, {
    ...options,
    paidCallBudget: budget,
    imageModel: target.model,
    modelSpec: target.spec
  });
}

function isOfflineVisualStoryboard(sb = {}, cliOptions = {}, env = process.env) {
  const safeCli = typeof cliOptions === 'string'
    ? { provider: cliOptions }
    : (cliOptions && typeof cliOptions === 'object' ? cliOptions : {});

  const cliProv = typeof safeCli.provider === 'string' ? safeCli.provider.trim().toLowerCase() : '';
  if (cliProv === 'offline') return true;

  const shots = Array.isArray(sb && sb.shots) ? sb.shots : [];
  const sampleShots = shots.length > 0 ? shots : [{}];
  for (const s of sampleShots) {
    try {
      const t = resolveGenerationTarget(s, sb, safeCli, env);
      if (t.provider !== 'offline') return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Determine whether any targeted shot (or character sheet) in a storyboard requires the Chrome CDP bridge.
 */
function storyboardRequiresBridge(sb = {}, options = {}) {
  const env = options.env || process.env;
  const shots = Array.isArray(sb && sb.shots) ? sb.shots : [];
  const targetShots = Array.isArray(options.targetShots) ? options.targetShots : [];
  const cliOpts = {
    provider: options.provider,
    model: options.model,
    imageModel: options.imageModel,
    videoModel: options.videoModel
  };

  if (typeof cliOpts.provider === 'string' && cliOpts.provider.trim().toLowerCase() === 'offline') {
    return false;
  }

  if (Array.isArray(sb && sb.characters) && sb.characters.length > 0 && !options.skipCharacters) {
    const charTarget = resolveGenerationTarget(
      {},
      sb,
      { provider: options.provider, imageModel: options.imageModel, modality: 'image' },
      env
    );
    if (charTarget.provider !== 'offline') {
      const charProvider = getProvider(charTarget.provider);
      if (charProvider && charProvider.requiresBridge) return true;
    }
  }

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const shotId = config.sanitizeIdentifier(s.id || `shot_${String(i + 1).padStart(2, '0')}`, `shot_${i + 1}`);
    if (targetShots.length > 0 && !targetShots.includes(shotId)) continue;
    const t = resolveGenerationTarget(s, sb, cliOpts, env);
    if (t.provider === 'offline') continue;
    const shotProvider = getProvider(t.provider);
    if (shotProvider && shotProvider.requiresBridge) return true;
  }
  return false;
}

/**
 * Return the deduplicated list of Chrome CDP bridge tab names required by the storyboard's targeted shots/characters.
 */
function getRequiredBridgeTabs(sb = {}, options = {}) {
  const env = options.env || process.env;
  const shots = Array.isArray(sb && sb.shots) ? sb.shots : [];
  const targetShots = Array.isArray(options.targetShots) ? options.targetShots : [];
  const cliOpts = {
    provider: options.provider,
    model: options.model,
    imageModel: options.imageModel,
    videoModel: options.videoModel
  };

  if (typeof cliOpts.provider === 'string' && cliOpts.provider.trim().toLowerCase() === 'offline') {
    return [];
  }

  const tabs = new Set();

  const collectFromProvider = (providerId) => {
    if (providerId === 'offline') return;
    const p = getProvider(providerId);
    if (!p || !p.requiresBridge) return;
    if (Array.isArray(p.bridgeTabs)) {
      for (const tab of p.bridgeTabs) {
        if (tab) tabs.add(tab);
      }
    }
  };

  if (Array.isArray(sb && sb.characters) && sb.characters.length > 0 && !options.skipCharacters) {
    const charTarget = resolveGenerationTarget(
      {},
      sb,
      { provider: options.provider, imageModel: options.imageModel, modality: 'image' },
      env
    );
    collectFromProvider(charTarget.provider);
  }

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const shotId = config.sanitizeIdentifier(s.id || `shot_${String(i + 1).padStart(2, '0')}`, `shot_${i + 1}`);
    if (targetShots.length > 0 && !targetShots.includes(shotId)) continue;
    const t = resolveGenerationTarget(s, sb, cliOpts, env);
    collectFromProvider(t.provider);
  }

  return Array.from(tabs);
}

/**
 * Multi-provider storyboard renderer with upfront fail-fast capability checks,
 * provider/model-aware content hash caching, MD5 deduplication, and lazy session pooling.
 */
async function renderStoryboard(sb, options = {}) {
  const {
    resolution: requestedResolution = null,
    targetShots = [],
    sbPath = '',
    force = false,
    provider: cliProvider = null,
    model: cliModel = null,
    imageModel: cliImageModel = null,
    videoModel: cliVideoModel = null,
    env = process.env,
    rendersDir = config.RENDERS_DIR,
    circuitBreaker = null,
    jitterMinMs = undefined,
    jitterMaxMs = undefined,
    rng = undefined,
    sleepFn = undefined,
    getClientFn = undefined,
    useJev = undefined,
    obstacleFn = undefined
  } = options;

  const cliOpts = {
    provider: cliProvider,
    model: cliModel,
    imageModel: cliImageModel,
    videoModel: cliVideoModel
  };

  const activeBudget = resolveActivePaidCallBudget(options, env);

  const sbProject = (sb && sb.project) || {};
  const sbGeometry = (sb && sb.geometry) || {};
  const flowProjectUrl = options.flowProjectUrl || sb.flow_project_url || sbProject.flow_project_url || null;
  const rawFlowMode = options.flowMode || sb.flow_mode || sbProject.flow_mode || null;
  const flowMode = rawFlowMode ? String(rawFlowMode).toLowerCase() : null;
  const isShorts = (sb.ratio === '9:16') || (sb.aspect_ratio === '9:16') || (sbGeometry.aspect_ratio === '9:16') || (sb.format === 'shorts_40s') || (sbProject.aspect_ratio === '9:16');
  const ratio = options.ratio || sb.ratio || sb.aspect_ratio || sbGeometry.aspect_ratio || sbProject.aspect_ratio || (isShorts ? '9:16' : '16:9');
  const resolution = requestedResolution || sb.resolution || sbProject.resolution || sbGeometry.resolution || '1080p';
  const clipDurationNum = Number(options.clipDuration || sb.clip_duration || sb.duration_per_shot_sec || sbProject.clip_duration || 10);
  const clipDuration = Number.isFinite(clipDurationNum) && clipDurationNum > 0 ? clipDurationNum : 10;

  const baseName = sbPath ? path.basename(sbPath, '.json') : 'storyboard';
  const rawEpisodeName = sb.series_id || (sb.project && sb.project.id ? sb.project.id : '') || sb.project_name || baseName;
  const episodeName = config.sanitizeIdentifier(rawEpisodeName, 'storyboard');
  const epRenderDir = path.resolve(rendersDir, episodeName);
  if (!config.isPathContained(rendersDir, epRenderDir)) {
    throw new Error(`Đường dẫn thư mục render không an toàn: ${epRenderDir}`);
  }
  if (!fs.existsSync(epRenderDir)) fs.mkdirSync(epRenderDir, { recursive: true });

  const shots = Array.isArray(sb.shots) ? sb.shots : [];
  const knownProviders = getKnownProviderIds();
  const cliProvLower = typeof cliOpts.provider === 'string' ? cliOpts.provider.trim().toLowerCase() : '';

  // Phase 1: Plan & fail-fast validate ALL target shots BEFORE touching any browser or API
  const renderPlan = [];
  const offlineResults = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(rawShotId, `shot_${i + 1}`);
    if (targetShots.length > 0 && !targetShots.includes(shotId)) continue;

    if (cliProvLower === 'offline') {
      offlineResults.push({ shotId, status: 'offline', file: null, provider: 'offline', model: 'offline_stills' });
      continue;
    }

    const target = resolveGenerationTarget(s, sb, cliOpts, env, { knownProviders });
    if (target.provider === 'offline') {
      offlineResults.push({ shotId, status: 'offline', file: null, provider: 'offline', model: 'offline_stills' });
      continue;
    }
    const provider = resolveProvider(target.provider);
    const isShotImage = target.modality === 'image';
    const resolvedIngredients = isShotImage
      ? []
      : helpers.resolveShotIngredients(s, { sb, sbPath, episodeName, shotId, rendersDir });

    const hasIngredients = resolvedIngredients.length > 0;
    validateCapabilities(
      provider,
      {
        image: isShotImage,
        video: !isShotImage,
        video_ingredients: !isShotImage && hasIngredients
      },
      `shot "${shotId}"`
    );

    const effectiveRatio = s.aspect_ratio || s.ratio || ratio;
    const effectiveResolution = s.resolution || resolution;
    const explicitFlowMode = (typeof s.flow_mode === 'string' && s.flow_mode.trim())
      ? s.flow_mode.trim()
      : ((typeof flowMode === 'string' && flowMode.trim()) ? flowMode.trim() : null);
    const effectiveFlowMode = isShotImage ? null : (explicitFlowMode || (hasIngredients ? 'ingredients' : 'frames'));
    const shotDuration = isShotImage ? null : (Number(s.duration_sec || s.duration_seconds || s.duration || clipDuration) || clipDuration);

    const ext = isShotImage ? '.png' : '.mp4';
    const outFile = path.join(epRenderDir, `${shotId}${ext}`);
    const promptText = s.image_prompt || s.flow_prompt || s.prompt || '';
    const hasLocalMediaIngredients = resolvedIngredients.some(ing => Boolean(ing.path))
      || Boolean(s.first_frame || s.last_frame || s.extend_from || s.source_video || s.video);
    // Snapshot provider-dependent configuration before evaluating the cache.
    const preparedRequest = typeof provider.prepareRenderRequest === 'function'
      ? provider.prepareRenderRequest({ shot: s, storyboard: sb, sbPath, env, prompt: promptText,
        ratio: effectiveRatio, resolution: effectiveResolution, clipDuration: shotDuration })
      : null;
    const contentHash = helpers.computeShotContentHash(s, {
      isShotImage,
      resolution: effectiveResolution,
      ratio: effectiveRatio,
      clipDuration: shotDuration,
      flowMode: effectiveFlowMode,
      ingredients: resolvedIngredients,
      provider: target.provider,
      model: target.modelId || target.model || '',
      providerCacheKey: preparedRequest?.cacheKey,
      sbPath
    });
    const hashFile = path.join(epRenderDir, `.${shotId}.hash`);

    renderPlan.push({
      index: i,
      shot: s,
      shotId,
      target,
      provider,
      isShotImage,
      resolvedIngredients,
      hasLocalMediaIngredients,
      effectiveRatio,
      effectiveResolution,
      shotDuration,
      explicitFlowMode,
      outFile,
      hashFile,
      contentHash,
      preparedRequest,
      promptText
    });
  }

  // Determine upfront which planned shots will be skipped from cache vs. regenerated/overwritten
  // so MD5 deduplication excludes a target shot's own previous file (preventing false self-collision
  // on --force / cache-invalidated re-renders) while still catching true cross-shot duplicates.
  const filesScheduledForOverwrite = new Set();
  for (const item of renderPlan) {
    if (force) {
      item.cachedSkip = false;
      item.cacheDecision = { skip: false, reason: 'forced' };
    } else if (item.isShotImage) {
      const hit = fs.existsSync(item.outFile)
        && fs.statSync(item.outFile).size > 1000
        && fs.existsSync(item.hashFile)
        && fs.readFileSync(item.hashFile, 'utf8').trim() === item.contentHash;
      item.cachedSkip = hit;
      item.cacheDecision = { skip: hit, reason: hit ? 'cached' : 'miss' };
    } else if (fs.existsSync(item.outFile)) {
      const cacheDecision = helpers.shouldSkipCachedVideo(
        item.outFile,
        item.hashFile,
        item.contentHash,
        item.hasLocalMediaIngredients
      );
      item.cachedSkip = Boolean(cacheDecision.skip);
      item.cacheDecision = cacheDecision;
    } else {
      item.cachedSkip = false;
      item.cacheDecision = { skip: false, reason: 'missing' };
    }

    if (item.cachedSkip && item.target.provider === 'open-media') {
      const existingAttribution = openMediaProvider.readAttributionSidecar(item.outFile);
      if (existingAttribution) {
        item.cachedAttribution = existingAttribution;
      } else {
        item.cachedSkip = false;
        item.cacheDecision = { skip: false, reason: 'attribution_missing' };
      }
    }

    if (!item.cachedSkip) {
      filesScheduledForOverwrite.add(path.resolve(item.outFile));
    }
  }

  for (const item of renderPlan) {
    if (item.cachedSkip) continue;
    if (typeof item.provider.validateRequest === 'function') {
      item.provider.validateRequest({
        modality: item.target.modality,
        model: item.target.model,
        modelSpec: item.target.spec,
        shot: item.shot,
        storyboard: sb,
        preparedRequest: item.preparedRequest,
        ingredients: item.resolvedIngredients,
        ratio: item.effectiveRatio,
        resolution: item.effectiveResolution,
        clipDuration: item.shotDuration,
        sbPath,
        baseUrl: options.baseUrl,
        apiKey: options.apiKey,
        env
      });
    }
  }

  const seenHashes = new Set();
  const seenVideoHashes = new Set();
  if (fs.existsSync(epRenderDir)) {
    for (const f of fs.readdirSync(epRenderDir)) {
      const fullPath = path.resolve(epRenderDir, f);
      if (filesScheduledForOverwrite.has(fullPath)) continue;
      try {
        if (f.endsWith('.png')) {
          seenHashes.add(await helpers.hashFileMd5Stream(fullPath));
        } else if (f.endsWith('.mp4')) {
          seenVideoHashes.add(await helpers.hashFileMd5Stream(fullPath));
        }
      } catch {}
    }
  }

  const summaryHeader = renderPlan.length > 0
    ? `${renderPlan[0].target.provider}/${renderPlan[0].target.model || 'default'}`
    : 'empty';
  console.log(`=== BẮT ĐẦU RENDER (${summaryHeader}) CHO: ${(sb.project && sb.project.title) || sb.title || episodeName} [${ratio} · ${resolution.toUpperCase()}] ===`);

  const activeSessions = new Map();
  const results = [...offlineResults];

  try {
    for (let planIdx = 0; planIdx < renderPlan.length; planIdx++) {
      const item = renderPlan[planIdx];
      const {
        index,
        shot,
        shotId,
        target,
        provider,
        isShotImage,
        resolvedIngredients,
        explicitFlowMode,
        outFile,
        hashFile,
        contentHash,
        promptText,
        cachedSkip,
        cacheDecision
      } = item;

      if (!force) {
        if (isShotImage) {
          if (cachedSkip) {
            cleanupStaleAttributionSidecars(outFile, target.provider);
            console.log(`[✓] [${index + 1}/${shots.length}] ${shotId}: Đã tồn tại với nội dung & model đồng nhất (${target.qualifiedModel}), bỏ qua.`);
            results.push({
              shotId,
              status: 'cached',
              file: outFile,
              provider: target.provider,
              model: target.model,
              ...(item.cachedAttribution ? { attribution: item.cachedAttribution } : {})
            });
            continue;
          }
        } else if (fs.existsSync(outFile)) {
          if (cachedSkip) {
            cleanupStaleAttributionSidecars(outFile, target.provider);
            const existingProbe = cacheDecision.probe;
            console.log(`[✓] [${index + 1}/${shots.length}] ${shotId}: Đã tồn tại & đạt kiểm định ffprobe (${existingProbe.width}x${existingProbe.height}, ${existingProbe.duration.toFixed(2)}s), bỏ qua (dùng --force để render lại).`);
            results.push({
              shotId,
              status: 'cached',
              file: outFile,
              provider: target.provider,
              model: target.model,
              ...(item.cachedAttribution ? { attribution: item.cachedAttribution } : {})
            });
            continue;
          } else {
            console.warn(`[!] [${index + 1}/${shots.length}] ${shotId}: Cache vô hiệu (${cacheDecision.reason}), sẽ render lại với ${target.qualifiedModel}.`);
          }
        }
      }

      // Lazy-open provider session (e.g. shared CDP tab for google-flow)
      let session = activeSessions.get(provider.id) || null;
      if (!session && typeof provider.openSession === 'function') {
        session = await provider.openSession({
          sb,
          options,
          env,
          circuitBreaker,
          jitterMinMs,
          jitterMaxMs,
          rng,
          sleepFn,
          getClientFn,
          useJev,
          obstacleFn
        });
        activeSessions.set(provider.id, session);
      }

      console.log(`\n>>> [${index + 1}/${shots.length}] Xử lý ${shotId} [${target.qualifiedModel}]...`);
      try {
        if (activeBudget) {
          activeBudget.consume({
            provider,
            modality: isShotImage ? 'image' : 'video',
            model: target.modelId || target.model,
            shotId
          });
        }
        if (isShotImage) {
          console.log(`    [-] [${target.provider}/${target.model}] Gửi câu lệnh vẽ ảnh: "${promptText.slice(0, 60)}..."`);
          const imgRes = await provider.generateImage({
            prompt: promptText,
            outputPath: outFile,
            ratio: shot.aspect_ratio || shot.ratio || ratio,
            resolution: shot.resolution || resolution,
            model: target.model,
            modelId: target.modelId,
            modelSpec: target.spec,
            shot,
            storyboard: sb,
            preparedRequest: item.preparedRequest,
            sbPath,
            flowProjectUrl,
            seenHashes,
            session,
            env,
            baseUrl: options.baseUrl,
            apiKey: options.apiKey,
            timeoutMs: options.timeoutMs,
            pollIntervalMs: options.pollIntervalMs,
            retryBaseDelayMs: options.retryBaseDelayMs,
            fetchFn: options.fetchFn,
            circuitBreaker,
            jitterMinMs,
            jitterMaxMs,
            rng,
            sleepFn,
            getClientFn,
            useJev,
            obstacleFn
          });
          cleanupStaleAttributionSidecars(outFile, target.provider);
          try { lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8'); } catch {}
          results.push({
            shotId,
            status: 'rendered',
            file: outFile,
            provider: target.provider,
            model: target.model,
            meta: imgRes,
            ...(imgRes && imgRes.attribution ? { attribution: imgRes.attribution } : {})
          });
          const hasRemainingRenderWork = renderPlan.slice(planIdx + 1).some(next => !next.cachedSkip);
          if (provider.postImageDelayMs > 0 && hasRemainingRenderWork) {
            const delayFn = typeof sleepFn === 'function' ? sleepFn : (ms => new Promise(r => setTimeout(r, ms)));
            await delayFn(provider.postImageDelayMs);
          }
        } else {
          const effectiveFlowMode = explicitFlowMode || (resolvedIngredients.length > 0 ? 'ingredients' : null);
          const shotDuration = Number(shot.duration_sec || shot.duration_seconds || shot.duration || clipDuration) || clipDuration;
          const vidRes = await provider.generateVideo({
            shotId,
            prompt: promptText,
            outputPath: outFile,
            ratio: shot.aspect_ratio || shot.ratio || ratio,
            resolution: shot.resolution || resolution,
            clipDuration: shotDuration,
            durationLabel: `${shotDuration} giây`,
            flowMode: effectiveFlowMode,
            flowProjectUrl,
            model: target.model,
            modelId: target.modelId,
            modelSpec: target.spec,
            shot,
            storyboard: sb,
            preparedRequest: item.preparedRequest,
            sbPath,
            firstFrame: shot.first_frame,
            lastFrame: shot.last_frame,
            stripAudio: Boolean(shot.strip_audio),
            extendFrom: shot.extend_from,
            previousInteractionId: shot.previous_interaction_id,
            sourceVideo: shot.source_video || shot.video,
            ingredients: resolvedIngredients,
            seenVideoHashes,
            session,
            env,
            baseUrl: options.baseUrl,
            apiKey: options.apiKey,
            timeoutMs: options.timeoutMs,
            pollIntervalMs: options.pollIntervalMs,
            retryBaseDelayMs: options.retryBaseDelayMs,
            keepRemoteFiles: options.keepRemoteFiles,
            fetchFn: options.fetchFn,
            circuitBreaker,
            jitterMinMs,
            jitterMaxMs,
            rng,
            sleepFn,
            getClientFn,
            useJev,
            obstacleFn
          });
          cleanupStaleAttributionSidecars(outFile, target.provider);
          try { lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8'); } catch {}
          results.push({
            shotId,
            status: 'rendered',
            file: outFile,
            provider: target.provider,
            model: target.model,
            meta: vidRes,
            ...(vidRes && vidRes.attribution ? { attribution: vidRes.attribution } : {})
          });
        }
      } catch (err) {
        const msg = String((err && err.message) || err || '');
        console.error(`    [!] Lỗi khi xử lý ${shotId} [${target.qualifiedModel}]: ${msg}`);
        results.push({ shotId, status: 'failed', error: msg, provider: target.provider, model: target.model });
        const isFatal = helpers.isFatalProviderError(err, msg) ||
          Boolean(typeof provider.isFatalError === 'function' && provider.isFatalError(err, msg));
        if (isFatal) {
          throw err;
        }
      }
    }
  } finally {
    for (const [pid, session] of activeSessions.entries()) {
      const provider = registry.get(pid);
      if (provider && typeof provider.closeSession === 'function') {
        await provider.closeSession(session).catch(() => {});
      }
    }
    activeSessions.clear();
  }

  const failedShotIds = results.filter(r => r.status === 'failed').map(r => r.shotId);
  const failedCount = failedShotIds.length;
  const attributions = results
    .filter(r => r && r.attribution && typeof r.attribution === 'object')
    .map(r => ({ shot_id: r.shotId, ...r.attribution }));
  console.log('\n✓ Hoàn tất lượt render qua Unified Provider Registry!');
  return {
    episodeName,
    renderDir: epRenderDir,
    results,
    attributions,
    failedCount,
    failedShotIds,
    paidCallsUsed: activeBudget ? activeBudget.used : 0,
    maxPaidCalls: activeBudget ? activeBudget.limit : null
  };
}

/**
 * Run non-destructive health checks across all registered providers (never exposing secrets).
 */
async function healthCheck(options = {}) {
  const report = {};
  for (const provider of registry.values()) {
    if (typeof provider.healthCheck === 'function') {
      try {
        report[provider.id] = await provider.healthCheck(options);
      } catch (err) {
        report[provider.id] = {
          id: provider.id,
          configured: false,
          ready: false,
          status: 'error',
          detail: gatewayProvider.redactSecret(err && err.message ? err.message : String(err))
        };
      }
    } else {
      report[provider.id] = {
        id: provider.id,
        configured: true,
        ready: true,
        status: 'registered',
        detail: 'Custom registered provider'
      };
    }
  }
  return report;
}

module.exports = {
  catalog,
  registerProvider,
  unregisterProvider,
  getKnownProviderIds,
  getProvider,
  listProviders,
  isPaidProvider,
  parseMaxPaidCalls,
  resolveMaxPaidCalls,
  createPaidCallBudget,
  isMaxPaidCallsError,
  PaidCallBudget,
  resolveProvider,
  resolveGenerationTarget,
  isOfflineVisualStoryboard,
  validateCapabilities,
  storyboardRequiresBridge,
  getRequiredBridgeTabs,
  generateImage,
  generateVideo,
  generateText,
  createCharacterAssets,
  renderStoryboard,
  healthCheck
};

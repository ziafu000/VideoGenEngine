/**
 * engine/providers/google_flow.js: Google Flow Provider Adapter (Chrome CDP).
 *
 * Wraps `engine/flow.js` as a first-class provider in the Unified Provider Registry,
 * supporting image generation (Nano Banana 3 default, Nano Banana Pro, etc.),
 * video generation (Omni 1.2 Flash default, Omni 1.1 Flash, Veo 3.1, etc.),
 * multi-modal ingredients (`@Character`, local `video`/`image` references),
 * and `/character` asset sheet creation.
 */

const config = require('../config');
const cdpMod = require('../cdp');
const flow = require('../flow');
const catalog = require('./catalog');

function pickFlowRuntimeOptions(options = {}) {
  const out = {};
  for (const key of ['env', 'jitterMinMs', 'jitterMaxMs', 'rng', 'sleepFn', 'getClientFn', 'paceTabSwitch', 'useJev', 'obstacleFn']) {
    if (options && options[key] !== undefined) {
      out[key] = options[key];
    }
  }
  return out;
}

async function openSession(options = {}) {
  const cdp = await flow.getFlowClient(options.cdp || null, options);
  const circuitBreaker = flow.getFlowCircuitBreaker(options, cdp);
  return {
    cdp,
    circuitBreaker,
    openedProjectUrl: null,
    navOptions: pickFlowRuntimeOptions(options)
  };
}

async function ensureProjectOpened(session, flowProjectUrl, options = {}) {
  if (!flowProjectUrl || !session || !session.cdp) return;
  const norm = String(flowProjectUrl).replace(/\/+$/, '');
  if (session.openedProjectUrl !== norm) {
    await flow.openFlowProject(flowProjectUrl, {
      ...(session.navOptions || {}),
      ...pickFlowRuntimeOptions(options),
      cdp: session.cdp,
      circuitBreaker: options.circuitBreaker || session.circuitBreaker || null
    });
    session.openedProjectUrl = norm;
  }
}

async function closeSession(session) {
  if (session && session.cdp && typeof session.cdp.close === 'function') {
    session.cdp.close(true);
    session.cdp = null;
  }
}

async function generateImage(options = {}) {
  const {
    prompt,
    outputPath,
    ratio = '16:9',
    model = null,
    modelSpec = null,
    seenHashes = null,
    timeoutSec = 80,
    retries = 3,
    flowProjectUrl = null,
    session = null,
    cdp = null
  } = options;

  const activeCdp = (session && session.cdp) || cdp || null;
  const runtimeOpts = {
    ...((session && session.navOptions) || {}),
    ...pickFlowRuntimeOptions(options)
  };
  const activeBreaker = options.circuitBreaker || (session && session.circuitBreaker) || null;
  if (session && flowProjectUrl) {
    await ensureProjectOpened(session, flowProjectUrl, options);
  } else if (flowProjectUrl) {
    await flow.openFlowProject(flowProjectUrl, {
      ...runtimeOpts,
      cdp: activeCdp,
      circuitBreaker: activeBreaker
    });
  }

  const effectiveModel = model || (modelSpec && modelSpec.displayName) || catalog.resolveModelSpec(catalog.DEFAULT_IMAGE_MODEL_ID).displayName;
  const res = await flow.generateImage({
    ...runtimeOpts,
    prompt,
    outputPath,
    ratio,
    model: effectiveModel,
    modelSpec: modelSpec || catalog.resolveModelSpec(effectiveModel, { modality: 'image', provider: 'google-flow' }),
    seenHashes,
    timeoutSec,
    retries,
    cdp: activeCdp,
    circuitBreaker: activeBreaker
  });

  return {
    ...res,
    provider: 'google-flow',
    model: effectiveModel
  };
}

async function generateVideo(options = {}) {
  const {
    prompt,
    outputPath,
    shotId = 'shot_01',
    ratio = '16:9',
    resolution = '1080p',
    clipDuration = 10,
    durationLabel = null,
    flowMode = null,
    flowProjectUrl = null,
    model = null,
    modelSpec = null,
    ingredients = [],
    seenVideoHashes = null,
    maxAttempts = 3,
    timeoutSec = 240,
    session = null,
    cdp = null
  } = options;

  const activeCdp = (session && session.cdp) || cdp || null;
  const runtimeOpts = {
    ...((session && session.navOptions) || {}),
    ...pickFlowRuntimeOptions(options)
  };
  const activeBreaker = options.circuitBreaker || (session && session.circuitBreaker) || null;
  if (session && flowProjectUrl) {
    await ensureProjectOpened(session, flowProjectUrl, options);
  } else if (flowProjectUrl) {
    await flow.openFlowProject(flowProjectUrl, {
      ...runtimeOpts,
      cdp: activeCdp,
      circuitBreaker: activeBreaker
    });
  }

  const effectiveModel = model || (modelSpec && modelSpec.displayName) || catalog.resolveModelSpec(catalog.DEFAULT_VIDEO_MODEL_ID).displayName;
  const res = await flow.generateVideoShot({
    ...runtimeOpts,
    shotId,
    prompt,
    outputPath,
    ratio,
    resolution,
    clipDuration,
    durationLabel: durationLabel || `${clipDuration} giây`,
    flowMode,
    model: effectiveModel,
    modelSpec: modelSpec || catalog.resolveModelSpec(effectiveModel, { modality: 'video', provider: 'google-flow' }),
    ingredients,
    seenVideoHashes,
    maxAttempts,
    timeoutSec,
    cdp: activeCdp,
    circuitBreaker: activeBreaker
  });

  return {
    ...res,
    provider: 'google-flow',
    model: effectiveModel
  };
}

async function createCharacterAssets(sb, options = {}) {
  return await flow.createCharacterAssets(sb, options);
}

async function healthCheck(options = {}) {
  const pre = options && options.renderCdpProbe;
  if (pre && typeof pre === 'object') {
    const activeUrl = pre.url || config.CDP_URL;
    if (pre.online) {
      const flowTab = Boolean(pre.hasFlowTab);
      return {
        id: 'google-flow',
        configured: true,
        ready: true,
        cdpUrl: activeUrl,
        flowTabOpen: flowTab,
        status: flowTab ? 'ready' : 'bridge_online_no_tab',
        detail: flowTab
          ? `CDP online (${activeUrl}), Google Flow tab open`
          : `CDP online (${activeUrl}), Google Flow tab not open yet`
      };
    }
    if (pre.httpStatus && pre.httpStatus > 0) {
      return {
        id: 'google-flow',
        configured: true,
        ready: false,
        status: 'bridge_error',
        detail: `CDP Bridge (${activeUrl}) returned HTTP ${pre.httpStatus}`
      };
    }
    return {
      id: 'google-flow',
      configured: true,
      ready: false,
      cdpUrl: activeUrl,
      flowTabOpen: false,
      status: 'cdp_offline',
      detail: `CDP bridge offline at ${activeUrl} (run ./videogen bridge)`
    };
  }

  try {
    const { probeJsonEndpoint } = require('../capabilities');
    const probe = await probeJsonEndpoint(`${config.CDP_URL}/json/version`, { timeoutMs: 2000 });
    if (!probe.ok) {
      if (probe.status > 0) {
        return {
          id: 'google-flow',
          configured: true,
          ready: false,
          status: 'bridge_error',
          detail: `CDP Bridge (${config.CDP_URL}) returned HTTP ${probe.status}`
        };
      }
      throw new Error('CDP offline');
    }
    const pages = await cdpMod.listPages();
    const flowTab = pages.find(p => p.type === 'page' && p.url && p.url.includes('flow.google.com'));
    return {
      id: 'google-flow',
      configured: true,
      ready: true,
      cdpUrl: config.CDP_URL,
      flowTabOpen: Boolean(flowTab),
      status: flowTab ? 'ready' : 'bridge_online_no_tab',
      detail: flowTab
        ? `CDP online (${config.CDP_URL}), Google Flow tab open`
        : `CDP online (${config.CDP_URL}), Google Flow tab not open yet`
    };
  } catch {
    return {
      id: 'google-flow',
      configured: true,
      ready: false,
      cdpUrl: config.CDP_URL,
      flowTabOpen: false,
      status: 'cdp_offline',
      detail: `CDP bridge offline at ${config.CDP_URL} (run ./videogen bridge)`
    };
  }
}

function isFatalError(err, msg = null) {
  if (flow.isCircuitBreakerError(err)) return true;
  const text = msg !== null && msg !== undefined ? String(msg) : String((err && err.message) || err || '');
  const kind = flow.classifyFlowShotError(text);
  return kind === 'insufficient_credits' ||
    kind === 'circuit_breaker' ||
    text.includes('[Flow Preflight Error]');
}

const googleFlowProvider = {
  id: 'google-flow',
  name: 'Google Flow (Chrome CDP)',
  requiresBridge: true,
  bridgeTabs: ['flow'],
  isPaid: false,
  postImageDelayMs: 3500,
  capabilities: {
    image: true,
    video: true,
    video_ingredients: true,
    character_sheet: true,
    llm: false
  },
  isFatalError,
  openSession,
  closeSession,
  generateImage,
  generateVideo,
  createCharacterAssets,
  healthCheck
};

module.exports = googleFlowProvider;

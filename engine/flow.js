const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getClientForPage, sleep } = require('./cdp');
const config = require('./config');
const lifecycle = require('./lifecycle');
const jev = require('./jev');
const catalog = require('./providers/catalog');
const {
  VIDEO_INGREDIENT_EXTS,
  IMAGE_INGREDIENT_EXTS,
  normalizeIngredientSpec,
  resolveShotIngredients,
  computeIngredientFingerprint,
  computeShotContentHash,
  shouldSkipCachedVideo,
  verifyVideoFileWithFfprobe,
  isFatalProviderError
} = require('./providers/helpers');

class FlowCircuitBreakerError extends Error {
  constructor({
    reason = 'unknown',
    message = '',
    detail = '',
    consecutiveRefusals = 0,
    threshold = config.DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD,
    immediate = true
  } = {}) {
    super(message || `[Flow Circuit Breaker] Halted immediately (${reason}): ${detail || 'safety protection triggered'}`);
    this.name = 'FlowCircuitBreakerError';
    this.code = 'FLOW_CIRCUIT_BREAKER_TRIPPED';
    this.circuitBreakerTripped = true;
    this.fatal = true;
    this.reason = reason;
    this.detail = detail;
    this.consecutiveRefusals = consecutiveRefusals;
    this.threshold = threshold;
    this.immediate = Boolean(immediate);
  }
}

function isCircuitBreakerError(err) {
  return Boolean(
    err && (
      err instanceof FlowCircuitBreakerError ||
      err.circuitBreakerTripped === true ||
      err.code === 'FLOW_CIRCUIT_BREAKER_TRIPPED'
    )
  );
}

/**
 * Fail-closed circuit breaker for Google Flow automation.
 *
 * - Halts immediately on CAPTCHA, human-verification, rate-limit / HTTP 429, or flow-credit-banner.
 * - Counts consecutive policy refusals and halts when reaching `threshold` (default 2).
 * - Resets consecutive policy-refusal count to 0 on any successful turn.
 * - Safety invariant: NEVER solves, clicks through, waits out, or bypasses CAPTCHAs or human verification.
 */
class FlowCircuitBreaker {
  constructor(options = {}) {
    this.threshold = config.getFlowCircuitBreakerThreshold(options);
    this.consecutivePolicyRefusals = 0;
    this.tripped = false;
    this.tripReason = null;
    this.tripError = null;
    this.useJev = options.useJev !== false;
    this.obstacleFn = typeof options.obstacleFn === 'function' ? options.obstacleFn : null;
  }

  assertOpen() {
    if (this.tripped && this.tripError) {
      throw this.tripError;
    }
  }

  recordSuccess() {
    this.consecutivePolicyRefusals = 0;
  }

  trip({ reason, detail = '', message = null, immediate = true }) {
    const cleanDetail = String(detail || '').replace(/[\r\n\t]+/g, ' ').trim();
    const finalMessage = message ||
      `[Flow Circuit Breaker] Halted immediately (${reason}): ${cleanDetail || 'account/safety protection triggered'}. Manual intervention required; do not bypass challenges.`;
    const err = new FlowCircuitBreakerError({
      reason,
      message: finalMessage,
      detail: cleanDetail,
      consecutiveRefusals: this.consecutivePolicyRefusals,
      threshold: this.threshold,
      immediate
    });
    this.tripped = true;
    this.tripReason = reason;
    this.tripError = err;
    throw err;
  }

  recordPolicyRefusal(detail = '') {
    this.assertOpen();
    this.consecutivePolicyRefusals += 1;
    if (this.consecutivePolicyRefusals >= this.threshold) {
      this.trip({
        reason: 'consecutive_policy_refusals',
        detail,
        immediate: false,
        message: `[Flow Circuit Breaker] Halted after ${this.consecutivePolicyRefusals} consecutive policy refusals (threshold=${this.threshold}): ${String(detail || '').replace(/[\r\n\t]+/g, ' ').trim() || 'policy refusal'}`
      });
    }
    return {
      tripped: false,
      consecutivePolicyRefusals: this.consecutivePolicyRefusals,
      threshold: this.threshold
    };
  }

  inspect(input = {}, inspectOptions = {}) {
    this.assertOpen();
    const signal = jev.detectCircuitBreakerSignal(input, {
      useJev: this.useJev,
      obstacleFn: this.obstacleFn
    });
    if (!signal || !signal.triggered) {
      return { triggered: false, signal: null };
    }
    if (signal.immediate) {
      const msg = signal.reason === 'flow_credit_banner'
        ? `[Flow Circuit Breaker] [Google Flow] Insufficient credits (flow-credit-banner): ${signal.detail}`
        : `[Flow Circuit Breaker] Halted immediately (${signal.reason}): ${signal.detail}`;
      this.trip({
        reason: signal.reason,
        detail: signal.detail,
        message: msg,
        immediate: true
      });
    }
    if (signal.reason === 'policy_refusal') {
      if (inspectOptions && inspectOptions.immediateOnly) {
        return {
          triggered: true,
          tripped: false,
          signal,
          consecutivePolicyRefusals: this.consecutivePolicyRefusals,
          threshold: this.threshold
        };
      }
      const refusalState = this.recordPolicyRefusal(signal.detail);
      return { triggered: true, signal, ...refusalState };
    }
    return { triggered: false, signal };
  }

  reset() {
    this.consecutivePolicyRefusals = 0;
    this.tripped = false;
    this.tripReason = null;
    this.tripError = null;
  }
}

function getFlowCircuitBreaker(options = {}, cdp = null) {
  if (options && options.circuitBreaker instanceof FlowCircuitBreaker) {
    if (cdp && typeof cdp === 'object') cdp._circuitBreaker = options.circuitBreaker;
    return options.circuitBreaker;
  }
  if (cdp && cdp._circuitBreaker instanceof FlowCircuitBreaker) {
    return cdp._circuitBreaker;
  }
  const breaker = new FlowCircuitBreaker({
    env: options && options.env,
    threshold: options && options.circuitBreakerThreshold,
    useJev: options && options.useJev,
    obstacleFn: options && options.obstacleFn
  });
  if (cdp && typeof cdp === 'object') {
    cdp._circuitBreaker = breaker;
  }
  return breaker;
}

function buildJitterOptions(options = {}) {
  return {
    env: options && options.env,
    minMs: options && options.jitterMinMs,
    maxMs: options && options.jitterMaxMs,
    rng: options && options.rng,
    sleepFn: options && options.sleepFn
  };
}

let hasActivatedFlowTab = false;

async function paceTabSwitch(options = {}, contextLabel = 'tab switch') {
  const delayMs = await config.sleepWithFlowJitter(buildJitterOptions(options));
  if (delayMs > 0) {
    console.log(`    [-] [Flow Pacing] Bounded jitter ${(delayMs / 1000).toFixed(2)}s before ${contextLabel}...`);
  }
  return delayMs;
}

async function pacePromptSubmission(cdp, options = {}) {
  const shouldPace = Boolean(
    (cdp && cdp._hasSubmittedPrompt) ||
    (options && options.paceBeforeSubmit)
  );
  if (!shouldPace) return 0;
  const delayMs = await config.sleepWithFlowJitter(buildJitterOptions(options));
  if (delayMs > 0) {
    console.log(`    [-] [Flow Pacing] Bounded jitter ${(delayMs / 1000).toFixed(2)}s before next prompt submission...`);
  }
  return delayMs;
}

const IS_VISIBLE_ELEMENT_FN = `const isVisible = (el) => {
  if (!el || el.hidden) return false;
  if (typeof el.getAttribute === 'function' && el.getAttribute('hidden') !== null) return false;
  if (typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(el);
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    if (r && (r.width <= 0 || r.height <= 0)) return false;
  }
  return true;
};`;

const COLLECT_VISIBLE_ERROR_CARDS_EXPR = `(() => {
  ${IS_VISIBLE_ELEMENT_FN}
  const cards = Array.from(document.querySelectorAll('flow-error-tile, [class*="error"], mat-card'));
  const matches = [];
  for (const c of cards) {
    if (!isVisible(c)) continue;
    const txt = (c.innerText || c.textContent || '').replace(/\\s+/g, ' ').trim();
    if (txt && (
      txt.includes('Không thành công') ||
      txt.includes('hoạt động bất thường') ||
      txt.includes('unusual activity') ||
      txt.includes('vi phạm') ||
      /policy|violate|refused|blocked|rate limit|too many requests|429|captcha|verify you are human/i.test(txt)
    )) {
      matches.push(txt);
    }
  }
  return matches;
})()`;

function buildErrorTextCountMap(errors) {
  const counts = new Map();
  if (!Array.isArray(errors)) return counts;
  for (const txt of errors) {
    if (typeof txt === 'string' && txt) {
      counts.set(txt, (counts.get(txt) || 0) + 1);
    }
  }
  return counts;
}

function findNewErrorCardText(currentErrors, initialErrorCounts) {
  if (!Array.isArray(currentErrors) || currentErrors.length === 0) return null;
  const curCounts = buildErrorTextCountMap(currentErrors);
  for (const txt of currentErrors) {
    const prevCount = (initialErrorCounts && initialErrorCounts.get(txt)) || 0;
    if ((curCounts.get(txt) || 0) > prevCount) {
      return txt;
    }
  }
  return null;
}

/**
 * Inspect active Google Flow DOM state for fail-closed circuit-breaker triggers
 * (CAPTCHA iframes/widgets, human-verification dialogs, rate limits, and flow-credit-banner).
 * Never interacts with or attempts to solve/click through any CAPTCHA or verification gate.
 */
async function inspectFlowPageForCircuitBreaker(cdp, breaker, options = {}) {
  if (!cdp || typeof cdp.evaluate !== 'function') return { triggered: false, signal: null };
  const activeBreaker = breaker || getFlowCircuitBreaker(options, cdp);
  activeBreaker.assertOpen();

  const snapshot = await cdp.evaluate(`(() => {
    ${IS_VISIBLE_ELEMENT_FN}

    const warnBtn = document.querySelector('.prompt-warning-button');
    const warnLabel = (warnBtn && isVisible(warnBtn)) ? (warnBtn.getAttribute('aria-label') || '') : '';

    const bannerNodes = Array.from(document.querySelectorAll('flow-credit-banner, .credit-banner, [class*="credit-banner"]'));
    const creditBannerText = bannerNodes
      .filter(isVisible)
      .map(el => (el.innerText || el.textContent || '').trim())
      .filter(Boolean)
      .join(' ');

    const iframes = Array.from(document.querySelectorAll('iframe'));
    const hasCaptchaIframe = iframes.some((fr) => {
      const src = String((fr && (fr.src || (typeof fr.getAttribute === 'function' ? fr.getAttribute('src') : ''))) || '').toLowerCase();
      if (!src) return false;
      const isInteractiveChallenge = (
        src.includes('recaptcha/api2/bframe') ||
        src.includes('recaptcha/enterprise/bframe') ||
        src.includes('hcaptcha.com') ||
        src.includes('challenges.cloudflare.com') ||
        src.includes('turnstile') ||
        src.includes('arkoselabs') ||
        src.includes('funcaptcha')
      );
      return isInteractiveChallenge && isVisible(fr);
    });

    const captchaEls = Array.from(document.querySelectorAll('.g-recaptcha, .h-captcha, .cf-turnstile, .captcha-challenge, [data-captcha]'));
    const hasCaptchaElement = captchaEls.some(isVisible);

    const alertNodes = Array.from(document.querySelectorAll(
      '[role="alert"], [role="alertdialog"], [role="dialog"], snack-bar-container, .mat-mdc-snack-bar-container, flow-error-tile'
    ));
    const alertText = alertNodes
      .filter(isVisible)
      .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' ');

    const hasFlowEditor = Boolean(document.querySelector('.ProseMirror'));
    let interstitialText = '';
    if (!hasFlowEditor) {
      const title = String(document.title || '').replace(/\\s+/g, ' ').trim();
      const bodyText = (document.body && (document.body.innerText || document.body.textContent) || '')
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 1200);
      interstitialText = [title, bodyText].filter(Boolean).join(' ').trim();
    }

    return {
      warnLabel,
      creditBannerText,
      hasCreditBanner: creditBannerText.length > 0,
      hasCaptchaIframe,
      hasCaptchaElement,
      alertText,
      interstitialText
    };
  })()`).catch(() => null);

  if (!snapshot || typeof snapshot !== 'object') {
    return { triggered: false, signal: null };
  }

  const combinedText = [snapshot.alertText, snapshot.interstitialText]
    .filter(Boolean)
    .join(' ')
    .trim();

  return activeBreaker.inspect({
    text: combinedText,
    domSignals: {
      hasCaptchaIframe: Boolean(snapshot.hasCaptchaIframe),
      hasCaptchaElement: Boolean(snapshot.hasCaptchaElement),
      hasCreditBanner: Boolean(snapshot.hasCreditBanner),
      creditBannerText: snapshot.creditBannerText || '',
      warnLabel: snapshot.warnLabel || ''
    }
  }, { immediateOnly: options.immediateOnly !== false });
}

async function getFlowClient(existingCdp = null, options = {}) {
  if (existingCdp && typeof existingCdp.isOpen === 'function' && existingCdp.isOpen()) {
    existingCdp.retain();
    return existingCdp;
  }
  const getClientFn = typeof options.getClientFn === 'function' ? options.getClientFn : getClientForPage;
  const shouldPaceSwitch = Boolean(options.paceTabSwitch || hasActivatedFlowTab);
  if (shouldPaceSwitch) {
    await paceTabSwitch(options, 'Google Flow tab switch');
  }
  const client = await getClientFn('flow.google.com');
  await client.send('Page.bringToFront').catch(() => {});
  hasActivatedFlowTab = true;
  return client;
}

/**
 * Prune stale offscreen DOM tiles, unload background media elements, and release V8 RemoteObject handles
 * to prevent DOM/Base64 memory bloat during multi-hundred-shot batch runs.
 */
async function pruneFlowDomMemory(cdp, maxTiles = 12) {
  if (!cdp || (typeof cdp.isOpen === 'function' && !cdp.isOpen())) return;
  try {
    await cdp.evaluate(`((limit) => {
      const videoTiles = Array.from(document.querySelectorAll('flow-video-tile'));
      for (let i = limit; i < videoTiles.length; i++) {
        const tile = videoTiles[i];
        const vids = tile.querySelectorAll('video');
        vids.forEach(v => {
          try {
            v.pause();
            v.removeAttribute('src');
            v.load();
          } catch {}
        });
        const imgs = tile.querySelectorAll('img');
        imgs.forEach(img => {
          try { img.removeAttribute('src'); } catch {}
        });
      }
      const imageTiles = Array.from(document.querySelectorAll('flow-image-tile, flow-media-tile'));
      for (let i = limit; i < imageTiles.length; i++) {
        const tile = imageTiles[i];
        const imgs = tile.querySelectorAll('img');
        imgs.forEach(img => {
          try { img.removeAttribute('src'); } catch {}
        });
      }
      return true;
    })(${Number(maxTiles) || 12})`);
  } catch {}
  if (typeof cdp.releaseMemory === 'function') {
    await cdp.releaseMemory();
  }
}

const SETTINGS_TRIGGER_SELECTOR = '.settings-trigger-button, button.prompt-settings-trigger';
const FIND_VISIBLE_SETTINGS_TRIGGER_FN = `function findVisibleSettingsTrigger() {
  const btns = Array.from(document.querySelectorAll(${JSON.stringify(SETTINGS_TRIGGER_SELECTOR)}));
  return btns.find((b) => {
    if (!b || b.hidden || (typeof b.getAttribute === 'function' && b.getAttribute('hidden') !== null)) return false;
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(b);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
    }
    if (typeof b.getBoundingClientRect === 'function') {
      const r = b.getBoundingClientRect();
      if (r && (r.width <= 0 || r.height <= 0)) return false;
    }
    return true;
  }) || null;
}`;

// 1. Get status of Google Flow UI
async function getStatus(options = {}) {
  const cdp = await getFlowClient(options.cdp, options);
  try {
    return await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      const pm = document.querySelector('.ProseMirror');
      const genBtn = document.querySelector('button.generate-icon-button, button[aria-label="Start generation"], button[aria-label="Bắt đầu tạo"]');
      const videoTiles = document.querySelectorAll('flow-video-tile');
      const pendingTile = document.querySelector('flow-pending-tile');
      const loading = document.querySelectorAll('mat-progress-spinner, mat-progress-bar, .loading, .spinner');
      const activeChips = Array.from(document.querySelectorAll('flow-character-ingredient-chip')).filter(c => !c.innerText.includes('add'));
      const settingsBtn = findVisibleSettingsTrigger();

      return {
        promptValue: pm ? pm.innerText.trim() : null,
        attachedCharacters: activeChips.map(c => c.innerText.trim()),
        generateBtnReady: genBtn ? !genBtn.disabled : false,
        totalVideoTiles: videoTiles.length,
        isGenerating: !!pendingTile || loading.length > 0,
        currentSettings: settingsBtn ? settingsBtn.innerText.replace(/[\\r\\n]+/g, ' ').trim() : ''
      };
    })()`);
  } finally {
    cdp.close();
  }
}

// 2. Clear attached characters / ingredients, prompt text, and dismiss any stale error cards/toasts
async function clearCharacters(options = {}) {
  const cdp = await getFlowClient(options.cdp, options);
  try {
    return await cdp.evaluate(`(async () => {
      // Dismiss any failed generation cards only (never delete valid tiles or assets)
      const errTiles = Array.from(document.querySelectorAll('flow-error-tile'));
      errTiles.forEach(t => {
        const delBtns = Array.from(t.querySelectorAll('button')).filter(b => {
          const txt = (b.innerText || b.textContent || '').trim();
          const aria = (b.getAttribute('aria-label') || '').trim();
          return txt.includes('delete_forever') || txt.includes('Xóa') || txt.includes('Xoá') || aria === 'Xóa' || aria === 'Xoá';
        });
        delBtns.forEach(b => b.click());
      });
      if (errTiles.length > 0) {
        await new Promise(r => setTimeout(r, 600));
      }

      // Dismiss any lingering snackbars / toasts
      const snackDismiss = Array.from(document.querySelectorAll('snack-bar-container button, .mat-mdc-snack-bar-container button')).find(b => b.innerText && (b.innerText.includes('Đóng') || b.innerText.includes('Close')));
      if (snackDismiss) snackDismiss.click();

      // Clear any attached ingredient chips (loop up to 4 passes for Angular re-render)
      for (let pass = 0; pass < 4; pass++) {
        const cancelButtons = Array.from(document.querySelectorAll(
          'flow-ingredient-bar button, .ingredient-bar button, flow-ingredient-chip button, flow-ingredient-chip mat-icon, flow-character-ingredient-chip button, flow-character-ingredient-chip mat-icon, [class*="ingredient-chip"] button, .prompt-ingredients button'
        )).filter(b => {
          const txt = (b.innerText || b.textContent || '').trim().toLowerCase();
          const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
          if (aria.includes('thêm thành phần') || aria.includes('add ingredient')) return false;
          return txt.includes('cancel') || txt.includes('close') || aria.includes('xóa') || aria.includes('xoá') || aria.includes('remove') || aria.includes('delete');
        });
        if (cancelButtons.length === 0) break;
        cancelButtons.forEach(b => b.click());
        await new Promise(r => setTimeout(r, 250));
      }

      const clearBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText && (b.innerText.includes('Xoá câu lệnh') || b.innerText.includes('Xóa câu lệnh') || b.innerText.includes('Clear prompt')));
      if (clearBtn) clearBtn.click();

      const pm = document.querySelector('.ProseMirror');
      if (pm) {
        pm.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      }
      return true;
    })()`);
  } finally {
    cdp.close();
  }
}

// Pure helper: normalize ingredient / character label for exact matching
function normalizeIngredientLabel(label) {
  return String(label || '').replace(/^@/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const MATERIAL_ICON_LIGATURES = new Set([
  'image', 'images', 'photo', 'photo_library', 'collections', 'perm_media',
  'videocam', 'movie', 'video_library', 'smart_display',
  'accessibility_new', 'person', 'people', 'group', 'face', 'portrait', 'badge',
  'drive_folder_upload', 'upload', 'upload_file', 'file_upload', 'cloud_upload', 'folder',
  'dashboard', 'grid_view', 'apps', 'category',
  'brush', 'palette', 'style', 'auto_awesome',
  'voice_selection', 'mic', 'record_voice_over', 'graphic_eq'
]);

/**
 * Pure helper: strip a leading Material icon ligature token from a UI tab label
 * when followed by actual label text (e.g. "image Hình ảnh" -> "hình ảnh",
 * "accessibility_new Nhân vật" -> "nhân vật", while preserving bare "image" -> "image").
 */
function stripMaterialIconPrefix(label) {
  const norm = normalizeIngredientLabel(label);
  if (!norm) return '';
  const spaceIdx = norm.indexOf(' ');
  if (spaceIdx <= 0) return norm;
  const firstToken = norm.slice(0, spaceIdx);
  const rest = norm.slice(spaceIdx + 1).trim();
  if (!rest) return norm;
  if (MATERIAL_ICON_LIGATURES.has(firstToken) || /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(firstToken)) {
    return rest;
  }
  return norm;
}

/**
 * Pure helper: resolve effective Google Flow video sub-mode (`ingredients` vs `frames` vs null).
 * Auto-defaults to `'ingredients'` when a shot carries ingredients and `flowMode` is unset/null/empty,
 * preventing Google Flow from staying in `Khung hình` (Frames) where `button.add-menu-trigger` is hidden.
 */
function resolveEffectiveFlowMode(flowMode, ingredients = []) {
  const normalized = typeof flowMode === 'string' ? flowMode.trim().toLowerCase() : '';
  if (normalized) return normalized;
  if (Array.isArray(ingredients) && ingredients.length > 0) {
    return 'ingredients';
  }
  return null;
}

/**
 * Pure helper: parse Google Flow account panel credit metadata from raw DOM strings.
 * Handles English ("1,250 Google Flow credits") and Vietnamese ("140 tín dụng Google Flow",
 * "1.250 tín dụng Google Flow") formats cleanly.
 */
function parseFlowCredits(raw = {}) {
  const creditsText = String((raw && raw.creditsText) || '').replace(/\s+/g, ' ').trim();
  const refreshLabel = String((raw && (raw.refreshLabel || raw.refreshText)) || '').replace(/\s+/g, ' ').trim();
  const accountBadge = String((raw && raw.accountBadge) || '').replace(/\s+/g, ' ').trim();
  let credits = null;
  const numMatch = creditsText.match(/(\d+(?:[.,]\d{3})+|\d+)/);
  if (numMatch) {
    const digitsOnly = numMatch[1].replace(/[.,]/g, '');
    const parsed = parseInt(digitsOnly, 10);
    if (Number.isFinite(parsed)) credits = parsed;
  }
  return {
    credits,
    creditsText,
    refreshLabel,
    accountBadge
  };
}

/**
 * Pure helper: match bilingual VI/EN Google Flow Ingredients picker tab labels,
 * tolerating leading Material icon ligature tokens in `innerText`.
 */
function matchIngredientTabLabel(label, type) {
  const norm = stripMaterialIconPrefix(label);
  const t = String(type || '').trim().toLowerCase();
  if (!norm || !t) return false;
  const tabMap = {
    character: new Set(['nhân vật', 'characters', 'character']),
    video: new Set(['video', 'videos']),
    image: new Set(['hình ảnh', 'ảnh', 'images', 'image'])
  };
  const allowed = tabMap[t];
  return Boolean(allowed && allowed.has(norm));
}

/**
 * Pure helper: exact accessible-name matcher for Google Flow ingredient options.
 * Default type='character' preserves legacy behavior verbatim: matches "<name> Nhân vật",
 * "<name> Character", or exact "<name>" ONLY — NEVER substring matching.
 * When type='video' or 'image', matches exact typed suffixes ("Video", "Hình ảnh", "Image")
 * or exact bare name / filename stem without substring collisions.
 */
function matchExactIngredientOption(options, targetName, opts = {}) {
  const type = String((opts && opts.type) || 'character').trim().toLowerCase();
  const cleanTarget = normalizeIngredientLabel(targetName);
  if (!cleanTarget || !Array.isArray(options) || options.length === 0) return null;

  const targetVariants = [cleanTarget];
  if (type === 'video') {
    const stem = cleanTarget.replace(/\.(mp4|mov|webm)$/i, '');
    if (stem && stem !== cleanTarget) targetVariants.push(stem);
  } else if (type === 'image') {
    const stem = cleanTarget.replace(/\.(png|jpe?g|webp)$/i, '');
    if (stem && stem !== cleanTarget) targetVariants.push(stem);
  }

  const typedSuffixesByType = {
    character: ['nhân vật', 'character'],
    video: ['video', 'videos'],
    image: ['hình ảnh', 'ảnh', 'image', 'images']
  };
  const suffixes = typedSuffixesByType[type] || typedSuffixesByType.character;

  const typedCandidates = new Set();
  const bareCandidates = new Set();
  for (const v of targetVariants) {
    bareCandidates.add(v);
    for (const sfx of suffixes) {
      typedCandidates.add(`${v} ${sfx}`);
    }
  }

  const roleOptions = options.filter(o => o && typeof o === 'object' && o.role === 'option');
  const pool = roleOptions.length > 0 ? roleOptions : options;

  // Pass 1: prefer "<name> <TypeSuffix>"
  for (const item of pool) {
    const rawText = typeof item === 'string' ? item : (item.text || '');
    const rawAria = typeof item === 'object' && item ? (item.ariaLabel || item.aria || '') : '';
    const normText = normalizeIngredientLabel(rawText);
    const normAria = normalizeIngredientLabel(rawAria);
    if (typedCandidates.has(normText) || typedCandidates.has(normAria)) {
      return item;
    }
  }

  // Pass 2: exact bare name / stem match (still zero substring matching)
  for (const item of pool) {
    const rawText = typeof item === 'string' ? item : (item.text || '');
    const rawAria = typeof item === 'object' && item ? (item.ariaLabel || item.aria || '') : '';
    const normText = normalizeIngredientLabel(rawText);
    const normAria = normalizeIngredientLabel(rawAria);
    if (bareCandidates.has(normText) || bareCandidates.has(normAria)) {
      return item;
    }
  }

  return null;
}

async function tryClickExactOverlayOption(cdp, targetName, options = {}) {
  const type = (options && options.type) || 'character';
  const descriptors = await cdp.evaluate(`(() => {
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'));
    const allOptions = panes.flatMap(p => Array.from(p.querySelectorAll('[role="option"], button[role="option"]')));
    const pool = allOptions.length > 0
      ? allOptions
      : panes.flatMap(p => Array.from(p.querySelectorAll('.asset-item, .character-tile-container, button')));
    return pool.map((el, index) => ({
      index,
      role: el.getAttribute('role') || '',
      text: el.innerText || el.textContent || '',
      ariaLabel: el.getAttribute('aria-label') || ''
    }));
  })()`);

  const hit = matchExactIngredientOption(descriptors, targetName, { type });
  if (!hit || typeof hit.index !== 'number') return false;

  return await cdp.evaluate(`((targetIndex) => {
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'));
    const allOptions = panes.flatMap(p => Array.from(p.querySelectorAll('[role="option"], button[role="option"]')));
    const pool = allOptions.length > 0
      ? allOptions
      : panes.flatMap(p => Array.from(p.querySelectorAll('.asset-item, .character-tile-container, button')));
    const el = pool[targetIndex];
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  })(${hit.index})`);
}

async function switchIngredientTab(cdp, tabType) {
  const tabs = await cdp.evaluate(`(() => {
    const candidates = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="tab"], .cdk-overlay-pane button, .cdk-overlay-pane mat-list-item'));
    return candidates.map((el, index) => {
      let cleanText = '';
      if (typeof el.cloneNode === 'function') {
        try {
          const clone = el.cloneNode(true);
          if (typeof clone.querySelectorAll === 'function') {
            clone.querySelectorAll('mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, [aria-hidden="true"]').forEach(n => n.remove());
          }
          cleanText = (clone.textContent || '').replace(/\\s+/g, ' ').trim();
        } catch {}
      }
      const rawText = el.innerText || el.textContent || '';
      return {
        index,
        text: cleanText || rawText,
        rawText,
        ariaLabel: el.getAttribute('aria-label') || ''
      };
    });
  })()`);

  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  const hit = tabs.find(t =>
    matchIngredientTabLabel(t.text, tabType) ||
    matchIngredientTabLabel(t.rawText, tabType) ||
    matchIngredientTabLabel(t.ariaLabel, tabType)
  );
  if (!hit || typeof hit.index !== 'number') return false;

  return await cdp.evaluate(`((targetIndex) => {
    const candidates = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="tab"], .cdk-overlay-pane button, .cdk-overlay-pane mat-list-item'));
    const el = candidates[targetIndex];
    if (!el) return false;
    el.click();
    return true;
  })(${hit.index})`);
}

async function dismissIngredientsOverlay(cdp) {
  try {
    const stillOpen = await cdp.evaluate(`(() => {
      return Array.from(document.querySelectorAll('.cdk-overlay-pane button')).some(b => {
        const t = (b.innerText || '').trim();
        return t.includes('Thêm vào câu lệnh') || t.includes('Add to prompt') || t.includes('Tải nội dung') || t.includes('Upload');
      });
    })()`);
    if (stillOpen) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
      await sleep(200);
    }
  } catch {}
}

/**
 * Pure helper: pick the upload action button index from `.cdk-overlay-pane` candidates,
 * excluding `[role="tab"]` elements and exact tab labels ("Tệp tải lên", "Uploads") so
 * clicking upload never selects the Uploads tab instead of the file upload trigger.
 */
function findUploadButtonIndex(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return -1;
  const tabLabels = new Set([
    'tệp tải lên', 'uploads', 'tất cả', 'all',
    'video', 'videos', 'hình ảnh', 'ảnh', 'images', 'image',
    'nhân vật', 'characters', 'character'
  ]);

  const filtered = candidates
    .map((c, idx) => ({
      idx: typeof c.index === 'number' ? c.index : idx,
      role: String(c.role || '').trim().toLowerCase(),
      inTab: Boolean(c.inTab),
      text: String(c.text || '').replace(/\s+/g, ' ').trim().toLowerCase(),
      aria: String(c.ariaLabel || c.aria || '').replace(/\s+/g, ' ').trim().toLowerCase()
    }))
    .filter(c => {
      if (c.role === 'tab' || c.inTab) return false;
      const strippedText = stripMaterialIconPrefix(c.text);
      if ((c.text && tabLabels.has(c.text) || (strippedText && tabLabels.has(strippedText))) && !c.aria.includes('tải nội dung') && !c.aria.includes('upload file') && !c.aria.includes('upload media')) {
        return false;
      }
      return true;
    });

  // Pass 1: prefer explicit upload-action labels
  const explicit = filtered.find(c =>
    c.text.includes('tải nội dung') ||
    c.text.includes('upload file') ||
    c.text.includes('upload media') ||
    c.text.includes('upload...') ||
    c.aria.includes('tải nội dung') ||
    c.aria.includes('upload file') ||
    c.aria.includes('upload media')
  );
  if (explicit) return explicit.idx;

  // Pass 2: fallback to non-tab bare upload buttons
  const fallback = filtered.find(c =>
    c.text.includes('tải lên') ||
    c.text.includes('upload') ||
    c.aria.includes('tải lên') ||
    c.aria.includes('upload')
  );
  return fallback ? fallback.idx : -1;
}

/**
 * Upload a local video or image file into Google Flow's Ingredients picker via CDP
 * and attach it to the active prompt. Local path uploads always upload fresh file
 * content; selecting existing Flow library assets uses `{ type, name }` via `addIngredient`.
 */
async function uploadMediaIngredient(filePath, options = {}) {
  const {
    type = 'video',
    timeoutSec = 90,
    pollIntervalMs = 500
  } = options;

  const normType = String(type || 'video').trim().toLowerCase();
  if (normType !== 'video' && normType !== 'image') {
    throw new Error(`uploadMediaIngredient chỉ hỗ trợ type "video" hoặc "image" (nhận được "${type}").`);
  }

  const absPath = path.resolve(String(filePath || ''));
  if (!filePath || !fs.existsSync(absPath)) {
    throw new Error(`Không tìm thấy file media reference để tải lên Google Flow: ${absPath}`);
  }

  const ext = path.extname(absPath).toLowerCase();
  if (normType === 'video' && !VIDEO_INGREDIENT_EXTS.has(ext)) {
    throw new Error(`Định dạng video không được hỗ trợ (${ext}): ${absPath}`);
  }
  if (normType === 'image' && !IMAGE_INGREDIENT_EXTS.has(ext)) {
    throw new Error(`Định dạng ảnh không được hỗ trợ (${ext}): ${absPath}`);
  }

  if (normType === 'video') {
    const probe = verifyVideoFileWithFfprobe(absPath);
    if (!probe.valid) {
      throw new Error(`File video reference không hợp lệ hoặc bị hỏng (${probe.reason}): ${absPath}`);
    }
  } else {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size < 100) {
      throw new Error(`File ảnh reference trống hoặc không hợp lệ (${stat.size} bytes): ${absPath}`);
    }
  }

  const winPath = config.toWinUploadPath(absPath);
  const filename = path.basename(absPath);
  const stem = path.basename(absPath, ext);
  const waitStep = Math.max(10, Math.min(Number(pollIntervalMs) || 500, 1000));
  const cdp = await getFlowClient(options.cdp, options);

  try {
    // 1. Open Ingredients picker
    const opened = await cdp.evaluate(`(() => {
      const addBtn = document.querySelector(
        'button[aria-label="Thêm thành phần vào ô nhập câu lệnh"], button[aria-label="Add ingredient to prompt"], button[aria-label="Add ingredients to prompt"], button.add-menu-trigger'
      );
      if (!addBtn) return { opened: false };
      if (!String(addBtn.className || '').includes('add-menu-trigger-active')) addBtn.click();
      return { opened: true };
    })()`);

    if (!opened || !opened.opened) {
      throw new Error('Không tìm thấy nút mở menu Thành phần (Ingredients picker) trên Google Flow.');
    }
    await sleep(Math.min(waitStep, 500));

    // 2. Switch to target tab (Video / Hình ảnh)
    const switched = await switchIngredientTab(cdp, normType);
    if (switched) await sleep(Math.min(waitStep, 400));

    // 3. Intercept file chooser & upload fresh local file via CDP
    let interceptEnabled = false;
    let fileChooserEvent = null;
    const onFileChooser = (params) => {
      fileChooserEvent = params;
    };

    try {
      await cdp.send('Page.enable');
      await cdp.send('DOM.enable');
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
      interceptEnabled = true;
      if (typeof cdp.on === 'function') {
        cdp.on('Page.fileChooserOpened', onFileChooser);
      }

      const uploadCandidates = await cdp.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="button"], .cdk-overlay-pane label'));
        return btns.map((el, index) => ({
          index,
          role: el.getAttribute('role') || '',
          inTab: Boolean(el.closest('[role="tab"]')),
          text: el.innerText || el.textContent || '',
          ariaLabel: el.getAttribute('aria-label') || ''
        }));
      })()`);

      const uploadBtnIndex = findUploadButtonIndex(uploadCandidates);
      let clickedUpload = false;

      if (uploadBtnIndex >= 0) {
        const clickRes = await cdp.send('Runtime.evaluate', {
          expression: `((targetIndex) => {
            const btns = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="button"], .cdk-overlay-pane label'));
            const uploadBtn = btns[targetIndex];
            if (!uploadBtn) return { clicked: false };
            uploadBtn.click();
            return { clicked: true, label: (uploadBtn.innerText || '').trim() };
          })(${uploadBtnIndex})`,
          userGesture: true,
          returnByValue: true
        });
        clickedUpload = Boolean(clickRes && clickRes.result && clickRes.result.value && clickRes.result.value.clicked);

        if (clickedUpload) {
          for (let tick = 0; tick < 8; tick++) {
            if (fileChooserEvent) break;
            await sleep(Math.min(waitStep, 250));
          }
        }
      }

      if (fileChooserEvent && fileChooserEvent.backendNodeId) {
        await cdp.send('DOM.setFileInputFiles', {
          files: [winPath],
          backendNodeId: fileChooserEvent.backendNodeId
        });
      } else {
        const doc = await cdp.send('DOM.getDocument', { depth: -1 });
        const rootId = doc && doc.root && doc.root.nodeId;
        const query = rootId
          ? await cdp.send('DOM.querySelector', { nodeId: rootId, selector: 'input[type="file"]' })
          : null;
        if (query && query.nodeId) {
          await cdp.send('DOM.setFileInputFiles', {
            files: [winPath],
            nodeId: query.nodeId
          });
        } else {
          throw new Error(
            clickedUpload
              ? 'Đã bấm nút tải lên nhưng không bắt được hộp thoại chọn file hoặc thẻ input[type="file"] trên Google Flow.'
              : 'Không tìm thấy nút "Tải nội dung..." / "Upload..." trong menu Thành phần Google Flow.'
          );
        }
      }
    } finally {
      if (typeof cdp.off === 'function') {
        cdp.off('Page.fileChooserOpened', onFileChooser);
      } else if (typeof cdp.removeListener === 'function') {
        cdp.removeListener('Page.fileChooserOpened', onFileChooser);
      }
      if (interceptEnabled) {
        await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      }
    }

    // 4. Poll overlay until upload/transcoding spinners clear AND "Thêm vào câu lệnh" / "Add to prompt" is enabled
    const deadline = Date.now() + Math.max(1, Number(timeoutSec) || 90) * 1000;
    let readyToInsert = false;

    while (Date.now() < deadline) {
      const state = await cdp.evaluate(`(() => {
        const consent = document.querySelector('flow-upload-consent-dialog');
        if (consent) {
          const cancel = Array.from(consent.querySelectorAll('button'))
            .find(b => /^(huỷ|hủy|cancel)$/i.test((b.innerText || '').trim()));
          if (cancel) cancel.click();
          return { consentRequired: true };
        }

        const errorNodes = Array.from(document.querySelectorAll(
          'mat-snack-bar-container, [role="alert"], .mdc-snackbar__label, .cdk-overlay-pane [class*="error"]'
        ));
        for (const n of errorNodes) {
          const txt = (n.innerText || n.textContent || '').replace(/\\s+/g, ' ').trim();
          const low = txt.toLowerCase();
          if (txt && (
            low.includes('không thể tải') || low.includes('failed to upload') ||
            low.includes('upload failed') || low.includes('unsupported') ||
            low.includes('không được hỗ trợ') || low.includes('quá lớn') ||
            low.includes('too large') || low.includes('lỗi tải') ||
            low.includes('không thành công') || low.includes('error uploading')
          )) {
            return { errorText: txt };
          }
        }

        const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'));
        const hasSpinner = panes.some(p => Boolean(
          p.querySelector('mat-progress-spinner, [role="progressbar"], mat-progress-bar, [class*="spinner"], [class*="loading"] svg')
        ));

        const insertBtn = Array.from(document.querySelectorAll('.cdk-overlay-pane button, button')).find(b => {
          const t = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
          return t.includes('Thêm vào câu lệnh') || t.includes('Add to prompt');
        });
        const insertEnabled = Boolean(
          insertBtn && !insertBtn.disabled && insertBtn.getAttribute('aria-disabled') !== 'true'
        );

        return { errorText: null, hasSpinner, insertFound: Boolean(insertBtn), insertEnabled };
      })()`);

      // The rights attestation is the account owner's to accept; never click it on their behalf.
      if (state && state.consentRequired) {
        await sleep(600); // let the dialog close so Escape reaches the picker underneath
        await dismissIngredientsOverlay(cdp);
        throw new Error(`[Flow Preflight Error] Google Flow yêu cầu chủ tài khoản đồng ý điều khoản quyền tải lên trước khi nhận "${filename}". Hãy tải một file bất kỳ lên trực tiếp trong Google Flow, chọn "Tôi đồng ý, không hiện lại" / "I agree, don't show again", rồi chạy lại.`);
      }

      if (state && state.errorText) {
        await dismissIngredientsOverlay(cdp);
        throw new Error(`Google Flow từ chối tải lên file "${filename}": ${state.errorText}`);
      }

      if (state && !state.hasSpinner && state.insertEnabled) {
        readyToInsert = true;
        break;
      }

      await sleep(waitStep);
    }

    if (!readyToInsert) {
      await dismissIngredientsOverlay(cdp);
      throw new Error(`Timeout sau ${timeoutSec}s khi chờ Google Flow tải lên và xử lý file "${filename}".`);
    }

    // 5. Click "Thêm vào câu lệnh" / "Add to prompt" and verify chip attachment
    const attachRes = await cdp.evaluate(`(async (rawName) => {
      const insertBtn = Array.from(document.querySelectorAll('.cdk-overlay-pane button, button')).find(b => {
        const t = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
        return t.includes('Thêm vào câu lệnh') || t.includes('Add to prompt');
      });
      if (!insertBtn || insertBtn.disabled || insertBtn.getAttribute('aria-disabled') === 'true') {
        return { ok: false, reason: 'insert_button_unavailable', chips: [] };
      }
      insertBtn.click();
      await new Promise(r => setTimeout(r, 350));

      const chips = Array.from(document.querySelectorAll(
        '.ProseMirror .mention-chip, flow-character-ingredient-chip, flow-ingredient-chip, flow-video-ingredient-chip, flow-image-ingredient-chip, [class*="ingredient-chip"]'
      )).map(c => (c.innerText || c.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);

      return { ok: true, name: rawName, chips };
    })(${JSON.stringify(stem)})`);

    if (!attachRes || !attachRes.ok) {
      await dismissIngredientsOverlay(cdp);
      throw new Error(`Không thể gắn media reference "${filename}" vào câu lệnh (${(attachRes && attachRes.reason) || 'unknown'}).`);
    }

    await dismissIngredientsOverlay(cdp);
    return {
      ok: true,
      type: normType,
      name: stem,
      filename,
      path: absPath,
      winPath,
      chips: attachRes.chips || []
    };
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      cdp.close();
    }
  }
}

// 3a. Attach an ingredient via Flow's Ingredients picker ("Thêm thành phần vào ô nhập câu lệnh") with exact matching.
// Accepts either a legacy character string or a normalized ingredient object { type, name, path }.
async function addIngredient(spec, options = {}) {
  const normalized = normalizeIngredientSpec(spec, options);
  if (normalized.path && (normalized.type === 'video' || normalized.type === 'image')) {
    return await uploadMediaIngredient(normalized.path, {
      ...options,
      type: normalized.type
    });
  }

  const targetName = normalized.name;
  const targetType = normalized.type;
  const cdp = await getFlowClient(options.cdp, options);
  try {
    const opened = await cdp.evaluate(`(() => {
      const addBtn = document.querySelector(
        'button[aria-label="Thêm thành phần vào ô nhập câu lệnh"], button[aria-label="Add ingredient to prompt"], button[aria-label="Add ingredients to prompt"], button.add-menu-trigger'
      );
      if (!addBtn) return { fallbackToMention: true };
      if (!String(addBtn.className || '').includes('add-menu-trigger-active')) addBtn.click();
      return { opened: true };
    })()`);

    if (opened && opened.fallbackToMention) {
      if (targetType !== 'character') {
        throw new Error(`Không tìm thấy menu Thành phần để gắn ${targetType} "${targetName}".`);
      }
      return await addCharacter(targetName, { ...options, cdp, skipIngredientPicker: true });
    }
    await sleep(700);

    let clicked = await tryClickExactOverlayOption(cdp, targetName, { type: targetType });
    if (!clicked) {
      const switchedTab = await switchIngredientTab(cdp, targetType);
      if (switchedTab) {
        await sleep(600);
        clicked = await tryClickExactOverlayOption(cdp, targetName, { type: targetType });
      }
    }

    if (!clicked) {
      const searched = await cdp.evaluate(`((query) => {
        const searchInput = document.querySelector('.cdk-overlay-pane input[placeholder*="Tìm kiếm"], .cdk-overlay-pane input[placeholder*="Search"], .cdk-overlay-pane input');
        if (!searchInput) return false;
        searchInput.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(searchInput, query);
        else searchInput.value = query;
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })(${JSON.stringify(String(targetName || '').replace(/^@/, ''))})`);
      if (searched) {
        await sleep(500);
        clicked = await tryClickExactOverlayOption(cdp, targetName, { type: targetType });
      }
    }

    if (!clicked) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
      throw new Error('Không tìm thấy chính xác thành phần "' + targetName + '" trong menu Thành phần');
    }

    await sleep(550);
    const res = await cdp.evaluate(`(async (rawTargetName) => {
      const insertBtn = Array.from(document.querySelectorAll('.cdk-overlay-pane button, button')).find(b => {
        const t = (b.innerText || '').trim();
        return t.includes('Thêm vào câu lệnh') || t.includes('Add to prompt');
      });
      if (insertBtn && !insertBtn.disabled) {
        insertBtn.click();
        await new Promise(r => setTimeout(r, 600));
      }

      const chips = Array.from(document.querySelectorAll('.ProseMirror .mention-chip, flow-character-ingredient-chip, flow-ingredient-chip, flow-video-ingredient-chip, flow-image-ingredient-chip'))
        .map(c => (c.innerText || '').replace(/\\s+/g, ' ').trim());
      return { ok: true, character: rawTargetName, name: rawTargetName, chips };
    })(${JSON.stringify(targetName)})`);

    await dismissIngredientsOverlay(cdp);
    return { ...res, type: targetType };
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      cdp.close();
    }
  }
}

// 3. Add character ingredient chip (prefers Ingredients picker with exact matching; falls back to @ mention with exact matching)
async function addCharacter(charName, options = {}) {
  const cdp = await getFlowClient(options.cdp, options);
  try {
    if (!options.skipIngredientPicker) {
      const hasPicker = await cdp.evaluate(`!!document.querySelector('button[aria-label="Thêm thành phần vào ô nhập câu lệnh"], button[aria-label="Add ingredient to prompt"], button[aria-label="Add ingredients to prompt"], button.add-menu-trigger')`);
      if (hasPicker) {
        return await addIngredient(charName, { ...options, cdp });
      }
    }

    const prepRes = await cdp.evaluate(`(async () => {
      const pm = document.querySelector('.ProseMirror');
      if (!pm) return { error: 'Không tìm thấy ô nhập prompt .ProseMirror' };

      pm.focus();
      const p = pm.querySelector('p') || pm;
      const range = document.createRange();
      range.selectNodeContents(p);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);

      if (pm.querySelectorAll('.mention-chip').length > 0 && !p.innerText.endsWith(' ')) {
        document.execCommand('insertText', false, ' ');
      }
      document.execCommand('insertText', false, '@');
      await new Promise(r => setTimeout(r, 750));

      // Click tab 'Nhân vật' if available in overlay
      const navItems = Array.from(document.querySelectorAll('.cdk-overlay-pane mat-list-item, .cdk-overlay-pane button, .cdk-overlay-pane span'));
      const charTab = navItems.find(i => (i.innerText || '').includes('Nhân vật'));
      if (charTab) {
        charTab.click();
        await new Promise(r => setTimeout(r, 750));
      }
      return { ok: true };
    })()`);
    if (prepRes && prepRes.error) {
      throw new Error(prepRes.error);
    }

    let clicked = await tryClickExactOverlayOption(cdp, charName);
    if (!clicked) {
      const searched = await cdp.evaluate(`((query) => {
        const searchInput = document.querySelector('.cdk-overlay-pane input[placeholder*="Tìm kiếm"], .cdk-overlay-pane input[placeholder*="Search"], .cdk-overlay-pane input');
        if (!searchInput) return false;
        searchInput.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(searchInput, query);
        else searchInput.value = query;
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })(${JSON.stringify(String(charName || '').replace(/^@/, ''))})`);
      if (searched) {
        await sleep(450);
        clicked = await tryClickExactOverlayOption(cdp, charName);
      }
    }
    if (!clicked) {
      throw new Error('Không tìm thấy chính xác nhân vật ' + charName + ' trong menu');
    }

    const res = await cdp.evaluate(`(async (rawTargetName) => {
      const norm = (s) => String(s || '').replace(/^@/, '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const cleanName = norm(rawTargetName);

      await new Promise(r => setTimeout(r, 650));
      const insertBtn = Array.from(document.querySelectorAll('button')).find(b => (b.innerText || '').includes('Thêm vào câu lệnh') || (b.innerText || '').includes('Add to prompt'));
      if (insertBtn) insertBtn.click();

      // Wait for overlay to close and mention-chip to settle in live ProseMirror (up to 2.0s)
      for (let w = 0; w < 14; w++) {
        await new Promise(r => setTimeout(r, 150));
        const mChips = Array.from(document.querySelectorAll('.ProseMirror .mention-chip')).map(c => norm(c.innerText));
        if (mChips.includes(cleanName)) break;
      }
      await new Promise(r => setTimeout(r, 250));

      const chips = Array.from(document.querySelectorAll('.ProseMirror .mention-chip')).map(c => c.innerText.trim());
      const ingCount = document.querySelectorAll('flow-character-ingredient-chip').length;
      return { ok: true, character: rawTargetName, chipsInPrompt: chips, ingCount };
    })(${JSON.stringify(charName)})`);
    return res;
  } finally {
    cdp.close();
  }
}

// 4. Submit prompt with Zero Physical Descriptors check & chip preservation
async function submitPrompt(promptText, options = {}) {
  // Pre-flight prompt screening with TypeSafe Jev if available
  try {
    const parsed = jev.screenPrompt(promptText);
    if (parsed.safe === false && parsed.risk_score > 0.70) {
      console.warn(`[!] CẢNH BÁO TYPESAFE JEV: Prompt có rủi ro chính sách cao (${parsed.risk_score}): ${parsed.reason}`);
    }
  } catch {}

  // Pre-flight Timeline Prompting syntax check for multi-second video clips
  const hasTimelineMarkers = /\[?\b\d+(\.\d+)?s?\s*[-–—]\s*\d+(\.\d+)?s?\]?/i.test(promptText);
  if (!hasTimelineMarkers && promptText.length > 60 && !promptText.includes('NO TITLE BANNER')) {
    console.warn(`[!] [SOP TIMELINE PROMPTING] Lưu ý: Prompt video chưa chứa mốc thời gian (ví dụ: [0.0s - 3.0s]). Đảm bảo áp dụng Timeline Prompting theo WORKFLOW.md §8.1 để tối ưu camera choreography.`);
  }

  const cdp = await getFlowClient(options.cdp, options);
  const breaker = getFlowCircuitBreaker(options, cdp);
  try {
    // Fail-closed pre-submission inspection (CAPTCHA, human verification, rate limit, flow-credit-banner)
    await inspectFlowPageForCircuitBreaker(cdp, breaker, options);

    // Bounded random jitter between consecutive prompt submissions
    await pacePromptSubmission(cdp, options);

    const inputRes = await cdp.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror');
      if (!pm) return { error: 'Không tìm thấy ô nhập prompt .ProseMirror' };
      pm.focus();

      const chips = pm.querySelectorAll('.mention-chip');
      if (chips && chips.length > 0) {
        const lastChip = chips[chips.length - 1];
        const range = document.createRange();
        range.setStartAfter(lastChip);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, ' ' + ${JSON.stringify(promptText)});
      } else {
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
        document.execCommand('insertText', false, ${JSON.stringify(promptText)});
      }

      pm.dispatchEvent(new Event('input', { bubbles: true }));
      pm.dispatchEvent(new Event('change', { bubbles: true }));
      pm.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

      const genBtn = document.querySelector('button.generate-icon-button, button[aria-label="Start generation"], button[aria-label="Bắt đầu tạo"], button[aria-label="Tạo"]');
      return {
        ok: true,
        textEntered: pm.innerText.trim().slice(0, 60) + '...',
        chipsCount: pm.querySelectorAll('.mention-chip').length,
        readyToSubmit: genBtn ? !genBtn.disabled : false
      };
    })()`);

    await sleep(1000);
    await cdp.send('Page.bringToFront').catch(() => {});

    const btnInfo = await cdp.evaluate(`(() => {
      const genBtn = document.querySelector('button.generate-icon-button, button[aria-label="Start generation"], button[aria-label="Bắt đầu tạo"], button[aria-label="Tạo"]');
      if (!genBtn || genBtn.disabled) return { ready: false, reason: 'Generate button not ready or disabled' };
      const r = genBtn.getBoundingClientRect();
      return {
        ready: true,
        x: Math.round(r.x + r.width / 2),
        y: Math.round(r.y + r.height / 2),
        w: r.width,
        h: r.height
      };
    })()`);

    let clickRes = { submitted: false, reason: (btnInfo && btnInfo.reason) || 'Generate button not ready or disabled' };
    if (btnInfo && btnInfo.ready) {
      if (btnInfo.w > 0 && btnInfo.h > 0 && typeof cdp.clickMouse === 'function') {
        await cdp.clickMouse(btnInfo.x, btnInfo.y);
        clickRes = { submitted: true };
      } else {
        clickRes = await cdp.evaluate(`(() => {
          const genBtn = document.querySelector('button.generate-icon-button, button[aria-label="Start generation"], button[aria-label="Bắt đầu tạo"], button[aria-label="Tạo"]');
          if (genBtn && !genBtn.disabled) {
            genBtn.click();
            return { submitted: true };
          }
          return { submitted: false, reason: 'Generate button not ready or disabled' };
        })()`);
      }
    }

    if (clickRes && clickRes.submitted && cdp && typeof cdp === 'object') {
      cdp._hasSubmittedPrompt = true;
    }

    // Give 3.5s for Google Flow + reCAPTCHA Enterprise to register the generation and insert the pending tile
    const postSubmitWaitMs = options.postSubmitWaitMs !== undefined ? Math.max(0, Number(options.postSubmitWaitMs) || 0) : 3500;
    if (postSubmitWaitMs > 0) {
      await sleep(postSubmitWaitMs);
    }

    return { ...inputRes, ...clickRes };
  } finally {
    cdp.close();
  }
}

// Helper: Classify Google Flow prompt refusal or policy violation using TypeSafe Jev
function classifyPromptRefusal(text) {
  if (!text || text.trim().length === 0) return { choice: 'neutral', confidence: 1.0 };
  const lower = text.toLowerCase();
  // Upscaling progress toasts or informational notifications are never prompt refusals
  if (lower.includes('đang tăng') || lower.includes('độ phân giải') || lower.includes('upscaling') || lower.includes('quá trình này có thể mất')) {
    return { choice: 'neutral', confidence: 1.0 };
  }
  const res = jev.classify(text, {
    refusal: "prompt was refused, blocked or violates safety policy or community guidelines",
    error: "system error, capacity limit or generation failure occurred",
    neutral: "normal generation or progress status"
  });
  if (res.choice) return res;
  if (lower.includes('không thành công') || lower.includes('vi phạm') || lower.includes('policy') || lower.includes('violate') || lower.includes('blocked') || lower.includes('failed')) {
    return { choice: 'refusal', confidence: 0.9 };
  }
  return { choice: 'neutral', confidence: 0.8 };
}

// 5. Wait for render to complete (pending tile appears then disappears)
async function waitForRender(timeoutSec = 240, options = {}) {
  const cdp = await getFlowClient(options.cdp, options);
  const breaker = getFlowCircuitBreaker(options, cdp);
  const pollIntervalMs = options.pollIntervalMs !== undefined ? Math.max(10, Number(options.pollIntervalMs) || 10) : 3000;
  try {
    breaker.assertOpen();
    let hasSeenPending = false;
    const start = Date.now();
    process.stdout.write('[-] Đang render trên Google Flow: ');

    while ((Date.now() - start) < timeoutSec * 1000) {
      await sleep(pollIntervalMs);
      // Fail-closed check for CAPTCHA, human verification, rate limit, or flow-credit-banner
      await inspectFlowPageForCircuitBreaker(cdp, breaker, options);

      const state = await cdp.evaluate(`(() => {
        const tiles = Array.from(document.querySelectorAll('flow-video-tile'));
        const tile0 = tiles[0];
        if (!tile0) return { hasPending: false, isReady: false };

        const text = tile0.innerText || '';
        const m = text.match(/\\b(\\d{1,3})%/);
        const pctNum = m ? parseInt(m[1], 10) : null;
        const realVideo = Array.from(tile0.querySelectorAll('video')).find(v => !v.closest('flow-pending-tile') && v.src && (v.src.includes('flow-content.google') || v.src.startsWith('http')));
        const hasVideo = !!realVideo;
        const hasThumb = !!tile0.querySelector('img.thumbnail, img');
        const tile0Pending = tile0.querySelectorAll('flow-pending-tile').length > 0;

        const isActivelyPending = (tile0Pending || (pctNum !== null && pctNum < 100)) && !(hasVideo && pctNum === 100);
        const isReady = (hasVideo || hasThumb) && !isActivelyPending;

        const err = tile0.querySelector('.error-message, [role="alert"]');
        const refusal = tile0.innerText && (tile0.innerText.includes('Không thành công') || tile0.innerText.includes('vi phạm chính sách') || tile0.innerText.includes('policy') || tile0.innerText.includes('violate'))
          ? tile0.innerText
          : null;

        return {
          hasPending: isActivelyPending,
          isReady: isReady,
          pct: m ? m[0] : null,
          error: err ? err.innerText.trim().replace(/[\\r\\n]+/g, ' ') : null,
          refusal: refusal ? refusal.trim().replace(/[\\r\\n]+/g, ' ') : null
        };
      })()`);

      const refusalCandidate = state.refusal || state.error;
      if (refusalCandidate) {
        // Inspect immediately for CAPTCHA / human verification / rate limit / credit banner / policy refusal
        const inspection = breaker.inspect({ text: refusalCandidate });
        if (inspection.triggered && inspection.signal && inspection.signal.reason === 'policy_refusal') {
          process.stdout.write('\n');
          const refErr = new Error(`Google Flow từ chối câu lệnh chính sách [Policy Refusal ${breaker.consecutivePolicyRefusals}/${breaker.threshold}]: ${refusalCandidate}`);
          refErr.isPolicyRefusal = true;
          throw refErr;
        }
        const jRef = classifyPromptRefusal(refusalCandidate);
        if (jRef.choice === 'refusal') {
          breaker.recordPolicyRefusal(refusalCandidate);
          process.stdout.write('\n');
          const refErr = new Error(`Google Flow từ chối câu lệnh chính sách [TypeSafe Jev: ${jRef.choice}]: ${refusalCandidate}`);
          refErr.isPolicyRefusal = true;
          throw refErr;
        }
        if (jRef.choice === 'error') {
          process.stdout.write('\n');
          const sysErr = new Error(`Google Flow lỗi tạo video [TypeSafe Jev: ${jRef.choice}]: ${refusalCandidate}`);
          sysErr.rawFlowError = refusalCandidate;
          sysErr.circuitBreakerInspected = true;
          throw sysErr;
        }
      }

      if (state.hasPending) {
        hasSeenPending = true;
        process.stdout.write(state.pct ? `[${state.pct}]` : '*');
      } else if (hasSeenPending && state.isReady) {
        breaker.recordSuccess();
        process.stdout.write(' ✓ XONG!\n');
        return true;
      } else {
        process.stdout.write('.');
        // Fail fast if pending tile hasn't appeared within 35s of submission
        if (!hasSeenPending && (Date.now() - start) > 35000) {
          process.stdout.write('\n');
          throw new Error('Timeout 35s: Google Flow chưa kích hoạt render (không thấy pending tile)!');
        }
      }
    }

    process.stdout.write('\n');
    throw new Error(`Timeout ${timeoutSec}s khi chờ Google Flow render!`);
  } finally {
    cdp.close();
  }
}

// Helper: get candidate download directories to monitor for Chrome downloads
function getCandidateDownloadDirs(customDirs = null) {
  if (Array.isArray(customDirs) && customDirs.length > 0) return customDirs;
  if (typeof config.resolveDownloadDirs === 'function') {
    return config.resolveDownloadDirs();
  }
  return [config.WIN_DOWNLOADS_DIR].filter(Boolean);
}

// Helper: scan all candidate download directories for the newest completed .mp4
function findLatestMp4InDirs(dirs = null) {
  const candidates = getCandidateDownloadDirs(dirs);
  const allFiles = [];
  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir);
      for (const f of entries) {
        if (!f.endsWith('.mp4') || f.endsWith('.crdownload') || f.includes('why_videogen')) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) {
            allFiles.push({ file: full, dir, name: f, mtime: st.mtimeMs, size: st.size });
          }
        } catch {}
      }
    } catch {}
  }
  allFiles.sort((a, b) => b.mtime - a.mtime);
  return allFiles.length > 0 ? allFiles[0] : null;
}

// Helper: snapshot all existing .mp4 files across candidate download dirs
function snapshotMp4sInDirs(dirs = null) {
  const candidates = getCandidateDownloadDirs(dirs);
  const snap = new Map();
  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.mp4') || f.endsWith('.crdownload')) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) snap.set(full, `${st.mtimeMs}:${st.size}`);
        } catch {}
      }
    } catch {}
  }
  return snap;
}

function listNewMp4sSinceSnapshot(beforeSnap, dirs = null, minBytes = 100000) {
  const candidates = getCandidateDownloadDirs(dirs);
  const fresh = [];
  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.mp4') || f.endsWith('.crdownload') || f.includes('why_videogen')) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (!st.isFile() || st.size < minBytes) continue;
          const sig = `${st.mtimeMs}:${st.size}`;
          if (!beforeSnap.has(full) || beforeSnap.get(full) !== sig) {
            fresh.push({ file: full, dir, name: f, mtime: st.mtimeMs, size: st.size });
          }
        } catch {}
      }
    } catch {}
  }
  fresh.sort((a, b) => b.mtime - a.mtime);
  return fresh;
}

function findNewMp4SinceSnapshot(beforeSnap, dirs = null, minBytes = 100000) {
  return listNewMp4sSinceSnapshot(beforeSnap, dirs, minBytes)[0] || null;
}

// Pure helper: true only for a readable video whose short side is at least 1080 pixels
function isFullHdProbe(probe) {
  return Boolean(probe && probe.valid && Math.min(probe.width || 0, probe.height || 0) >= 1080);
}

// Helper: newest fresh download that really is 1080p; lower-resolution originals are never accepted
function findNewFullHdMp4(beforeSnap, dirs = null) {
  return listNewMp4sSinceSnapshot(beforeSnap, dirs).find(f => isFullHdProbe(verifyVideoFileWithFfprobe(f.file))) || null;
}

// Helper: check if any Chrome download is currently in progress across candidate directories
function hasActiveCrdownload(dirs = null) {
  const candidates = getCandidateDownloadDirs(dirs);
  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      if (fs.readdirSync(dir).some(f => f.endsWith('.crdownload'))) return true;
    } catch {}
  }
  return false;
}

// Chrome silently drops a page's second automatic download until it sees user input, while Flow
// still reports success. A bare Shift press is input with no effect on the UI.
async function grantDownloadGesture(cdp) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }).catch(() => {});
  }
}

function promoteDownloadedVideoAtomically(srcFile, targetFile) {
  lifecycle.assertSafeWriteTarget(targetFile);
  const tmpFile = `${targetFile}.tmp.${process.pid}`;
  try {
    fs.copyFileSync(srcFile, tmpFile);
    const probe = verifyVideoFileWithFfprobe(tmpFile);
    if (!probe.valid) {
      throw new Error(`File đích không vượt qua kiểm định ffprobe sau khi sao chép (${probe.reason}): ${targetFile}`);
    }
    fs.renameSync(tmpFile, targetFile);
    return probe;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {}
  }
}

// 6a. Direct 720p download (prefers Flow native menu more_vert -> Tải xuống -> 720p + ffprobe validation)
async function downloadLatestDirect(targetFile, options = {}) {
  const dir = path.dirname(targetFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const cdp = await getFlowClient(options.cdp, options);
  const downloadDirs = getCandidateDownloadDirs(options.downloadDirs);
  const beforeSnap = snapshotMp4sInDirs(downloadDirs);

  try {
    await grantDownloadGesture(cdp);
    // 1. Prefer Flow's native menu download (more_vert / Tuỳ chọn khác -> hover/click Tải xuống -> click 720p)
    const openMenuRes = await cdp.evaluate(`(async () => {
      const tile = document.querySelector('flow-video-tile');
      if (!tile) return { error: 'Không tìm thấy thẻ video Flow' };
      tile.scrollIntoView({ block: 'center' });
      const moreBtn = Array.from(tile.querySelectorAll('button')).find(b =>
        b.getAttribute('aria-label') === 'Tuỳ chọn khác' ||
        b.getAttribute('aria-label') === 'Tùy chọn khác' ||
        b.getAttribute('aria-label') === 'More options' ||
        (b.innerText || '').includes('more_vert')
      );
      if (!moreBtn) return { error: 'Không tìm thấy nút more_vert trên thẻ video' };
      moreBtn.click();
      await new Promise(r => setTimeout(r, 600));

      const menuItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]'));
      const dlBtn = menuItems.find(i => {
        const t = (i.innerText || '').trim();
        return t.includes('Tải xuống') || t.includes('Download');
      });
      if (!dlBtn) return { error: 'Không tìm thấy nút Tải xuống trong menu' };
      const r = dlBtn.getBoundingClientRect();
      dlBtn.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      dlBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      dlBtn.click();
      return { ok: true, dlPt: (r.width > 0 && r.height > 0) ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null };
    })()`);

    let triggeredNative720 = false;
    if (openMenuRes && openMenuRes.ok) {
      if (openMenuRes.dlPt && typeof cdp.send === 'function') {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: openMenuRes.dlPt.x, y: openMenuRes.dlPt.y }).catch(() => {});
      }
      await sleep(650);
      const click720Res = await cdp.evaluate(`(() => {
        const subItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, .cdk-overlay-pane [role="menuitem"]'));
        const b720 = subItems.find(b => (b.innerText || '').includes('720p'));
        if (!b720) return { error: 'Không tìm thấy mục 720p trong menu tải xuống' };
        b720.click();
        return { ok: true, text: b720.innerText };
      })()`);
      if (click720Res && click720Res.ok) {
        triggeredNative720 = true;
      }
    }

    if (triggeredNative720) {
      console.log(`    [-] Đã kích hoạt tải 720p từ menu Google Flow (đang theo dõi ${downloadDirs.join(', ')})...`);
      const pollStart = Date.now();
      const timeoutMs = 60000;
      while ((Date.now() - pollStart) < timeoutMs) {
        await sleep(600);
        if (hasActiveCrdownload(downloadDirs)) continue;
        const current = findNewMp4SinceSnapshot(beforeSnap, downloadDirs, 100000);
        if (current) {
          // Wait briefly for filesystem flush
          await sleep(500);
          if (hasActiveCrdownload(downloadDirs)) continue;
          const probe = verifyVideoFileWithFfprobe(current.file);
          if (!probe.valid) {
            console.warn(`    [!] File tải xuống chưa đạt ffprobe (${probe.reason}), tiếp tục chờ...`);
            continue;
          }
          const targetProbe = promoteDownloadedVideoAtomically(current.file, targetFile);
          try { fs.unlinkSync(current.file); } catch {}
          console.log(`    [✓] Đã lưu & kiểm định video 720p thành công: ${targetFile} (${(targetProbe.size / 1024 / 1024).toFixed(2)} MB, ${targetProbe.width}x${targetProbe.height}, ${targetProbe.duration.toFixed(2)}s)`);
          return targetFile;
        }
      }
      console.warn('    [!] Timeout chờ file 720p trong Downloads, fallback qua video src URL...');
    }

    // Dismiss any open menu overlay before fallback hover
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    await sleep(300);

    let videoSrc = null;
    for (let i = 0; i < 12; i++) {
      const tileRect = await cdp.evaluate(`(() => {
        const tiles = Array.from(document.querySelectorAll('flow-video-tile'));
        const tile = tiles[0];
        if (!tile || tile.querySelector('flow-pending-tile')) return null;
        tile.scrollIntoView({ block: 'center' });
        const r = tile.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`);
      if (tileRect) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(10, tileRect.x - 15), y: Math.max(10, tileRect.y - 15) });
        await sleep(100);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tileRect.x, y: tileRect.y });
        await sleep(500);
      }

      videoSrc = await cdp.evaluate(`(() => {
        const tiles = Array.from(document.querySelectorAll('flow-video-tile'));
        const tile = tiles[0];
        if (!tile || tile.querySelector('flow-pending-tile')) return null;
        tile.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        tile.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        const container = tile.querySelector('.container');
        if (container) container.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        const v = Array.from(tile.querySelectorAll('video')).find(el => !el.closest('flow-pending-tile') && el.src && (el.src.includes('flow-content.google') || el.src.startsWith('http')));
        return v ? v.src : null;
      })()`);

      if (videoSrc) break;
      await sleep(700);
    }

    if (!videoSrc) {
      throw new Error('Không lấy được Direct Signed CDN URL từ thẻ video Flow!');
    }

    // Validate target URL origin (A04)
    let parsedUrl;
    try {
      parsedUrl = new URL(videoSrc);
    } catch {
      throw new Error(`Đường dẫn video không hợp lệ: ${videoSrc}`);
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error(`Giao thức không an toàn: ${parsedUrl.protocol}`);
    }
    const isGoogleFlow = parsedUrl.hostname === 'flow-content.google' ||
                         parsedUrl.hostname === 'flow.google.com' ||
                         parsedUrl.hostname.endsWith('.google.com') ||
                         parsedUrl.hostname.endsWith('.googleusercontent.com');
    if (!isGoogleFlow) {
      throw new Error(`Origin video không được tin cậy (chỉ chấp nhận domain Google Flow): ${parsedUrl.hostname}`);
    }

    console.log(`    [-] Tải nhanh qua Direct CDN (720p): ${videoSrc.slice(0, 60)}...`);

    let cookieArgs = [];
    if (parsedUrl.hostname === 'flow.google.com') {
      try {
        const cookieRes = await cdp.send('Network.getCookies', { urls: ['https://flow.google.com'] });
        if (cookieRes && cookieRes.cookies && cookieRes.cookies.length > 0) {
          const cookieStr = cookieRes.cookies.map(c => `${c.name}=${c.value}`).join('; ');
          cookieArgs = [
            '-H', `Cookie: ${cookieStr}`,
            '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          ];
        }
      } catch {}
    }

    lifecycle.assertSafeWriteTarget(targetFile);
    const tmpFile = `${targetFile}.tmp.${process.pid}`;
    const curlTimeoutMs = Math.max(130000, lifecycle.getHttpTimeoutMs());

    try {
      try {
        lifecycle.runExecFileSync('curl', ['-s', '-f', '-L', '--max-time', '120', ...cookieArgs, videoSrc, '-o', tmpFile], {
          timeout: curlTimeoutMs
        });
      } catch (curlErr) {
        if (cookieArgs.length > 0) {
          lifecycle.runExecFileSync('curl', ['-s', '-f', '-L', '--max-time', '120', videoSrc, '-o', tmpFile], {
            timeout: curlTimeoutMs
          });
        } else {
          throw curlErr;
        }
      }

      const probe = verifyVideoFileWithFfprobe(tmpFile);
      if (!probe.valid) {
        throw new Error(`Downloaded video failed ffprobe validation (${probe.reason}): ${targetFile}`);
      }
      fs.renameSync(tmpFile, targetFile);
      console.log(`    [✓] Saved & verified 720p video atomically: ${targetFile} (${(probe.size / 1024 / 1024).toFixed(2)} MB, ${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);
      return targetFile;
    } finally {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {}
    }
  } finally {
    cdp.close();
  }
}

// Helper: Classify Google Flow toast/message using TypeSafe Jev System One
function classifyUpscaleToast(text) {
  if (typeof text !== 'string') {
    if (text && typeof text === 'object') {
      text = text.value || text.text || text.message || JSON.stringify(text);
    } else {
      return { choice: 'neutral', confidence: 1.0 };
    }
  }
  if (!text || text.trim().length === 0) return { choice: 'neutral', confidence: 1.0 };
  const res = jev.classify(text, {
    in_progress: "video resolution is currently being upscaled or processed in background",
    error: "an error, quota limit, concurrency warning, refusal or failure occurred",
    neutral: "normal page state or confirmation message"
  });
  if (res.choice) return res;
  const lower = text.toLowerCase();
  if (lower.includes('đang tăng') || lower.includes('tăng độ phân giải') || lower.includes('upscaling') || lower.includes('processing')) {
    return { choice: 'in_progress', confidence: 0.9 };
  }
  if (lower.includes('lỗi') || lower.includes('thất bại') || lower.includes('error') || lower.includes('failed') || lower.includes('quá nhiều yêu cầu')) {
    return { choice: 'error', confidence: 0.9 };
  }
  return { choice: 'neutral', confidence: 0.8 };
}

// Opens the first video tile's more_vert menu and picks Download -> 1080p. The tile also has its own
// one-click Download button, which saves the 720p original, so it is deliberately not used.
const CLICK_1080P_DOWNLOAD_JS = `(async () => {
  const tile = document.querySelector('flow-video-tile');
  if (!tile) return { error: 'Không tìm thấy thẻ video Flow' };
  const moreBtn = Array.from(tile.querySelectorAll('button')).find(b => ['Tuỳ chọn khác', 'Tùy chọn khác', 'More options'].includes(b.getAttribute('aria-label')) || (b.innerText || '').includes('more_vert'));
  if (!moreBtn) return { error: 'Không tìm thấy nút more_vert trên thẻ video' };
  moreBtn.click();
  await new Promise(r => setTimeout(r, 600));

  const menuItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, [role="menuitem"]'));
  const dlBtn = menuItems.find(i => (i.innerText || '').includes('Tải xuống') || (i.innerText || '').includes('Download'));
  if (!dlBtn) return { error: 'Không tìm thấy nút Tải xuống trong menu' };
  dlBtn.click();
  await new Promise(r => setTimeout(r, 600));

  const subItems = Array.from(document.querySelectorAll('.cdk-overlay-pane button, [role="menuitem"]'));
  const b1080 = subItems.find(b => (b.innerText || '').includes('1080p'));
  if (!b1080) return { error: 'Không tìm thấy mục 1080p trong menu tải xuống' };

  b1080.click();
  return { ok: true, text: b1080.innerText };
})()`;

// 6b. Cloud AI Super-Resolution (1080p Full HD upscale & download)
async function downloadCloud1080p(targetFile, timeoutSec = 240, options = {}) {
  const dir = path.dirname(targetFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const downloadDirs = getCandidateDownloadDirs(options.downloadDirs);
  const beforeSnap = snapshotMp4sInDirs(downloadDirs);
  const retriggerMs = options.retriggerMs !== undefined ? options.retriggerMs : 60000;
  const pollIntervalMs = options.pollIntervalMs !== undefined ? options.pollIntervalMs : 10000;

  console.log('    [-] Kích hoạt Cloud 1080p Super-Resolution trên Google Flow...');
  const cdp = await getFlowClient(options.cdp, options);

  try {
    // 2. Click Tải xuống -> 1080p
    const click1080p = async () => {
      await grantDownloadGesture(cdp);
      return await cdp.evaluate(CLICK_1080P_DOWNLOAD_JS);
    };
    const triggerRes = await click1080p();
    let lastTrigger = Date.now();

    if (triggerRes && triggerRes.error) {
      throw new Error(triggerRes.error);
    }

    await sleep(800);
    const toastRes = await cdp.evaluate(`(() => {
      const snack = document.querySelector('snack-bar-container, .mat-mdc-snack-bar-container');
      return snack ? snack.innerText : null;
    })()`);

    if (toastRes) {
      const jClass = classifyUpscaleToast(toastRes);
      if (jClass.choice === 'error') {
        throw new Error(`Google Flow Cloud Upscale báo lỗi: "${toastRes}"`);
      }
      if (jClass.choice === 'in_progress') {
        console.log(`    [-] [TypeSafe Jev: ${jClass.choice}] Google Flow đang xử lý tăng độ phân giải trên Cloud...`);
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, unmodifiedText: '', text: '' });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, unmodifiedText: '', text: '' });
      }
    }

    // 3. Poll for upscale completion & download trigger
    const startWait = Date.now();
    let downloadedFile = null;
    process.stdout.write('    [-] Đang chờ Google Cloud hoàn thành 1080p: ');

    while ((Date.now() - startWait) < timeoutSec * 1000) {
      await sleep(pollIntervalMs);

      const current = findNewFullHdMp4(beforeSnap, downloadDirs);
      if (current && !hasActiveCrdownload(downloadDirs)) {
        downloadedFile = current;
        process.stdout.write(' ✓ XONG!\n');
        break;
      }

      // The first click downloads by itself once upscaling ends; re-clicking early only duplicates it
      if (Date.now() - lastTrigger >= retriggerMs) {
        await click1080p();
        lastTrigger = Date.now();
      }

      await sleep(500);
      const pollToast = await cdp.evaluate(`(() => {
        const snack = document.querySelector('snack-bar-container, .mat-mdc-snack-bar-container');
        return snack ? snack.innerText : null;
      })()`);

      if (pollToast) {
        const jPoll = classifyUpscaleToast(pollToast);
        if (jPoll.choice === 'error') {
          process.stdout.write('\n');
          throw new Error(`Google Flow Cloud Upscale báo lỗi khi thăm dò: "${pollToast}"`);
        }
        if (jPoll.choice === 'in_progress') {
          process.stdout.write('*');
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, unmodifiedText: '', text: '' });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, unmodifiedText: '', text: '' });
        }
      } else {
        process.stdout.write('.');
      }

      await sleep(2000);
      const afterPoll = findNewFullHdMp4(beforeSnap, downloadDirs);
      if (afterPoll && !hasActiveCrdownload(downloadDirs)) {
        downloadedFile = afterPoll;
        process.stdout.write(' ✓ XONG!\n');
        break;
      }
    }

    if (!downloadedFile) {
      process.stdout.write('\n');
      throw new Error(`Timeout ${timeoutSec}s khi chờ Google Cloud upscale 1080p`);
    }

    while (hasActiveCrdownload(downloadDirs)) {
      await sleep(1000);
    }

    const probe = promoteDownloadedVideoAtomically(downloadedFile.file, targetFile);
    const sizeMb = (probe.size / 1024 / 1024).toFixed(2);
    console.log(`    [✓] Đã lưu & kiểm định video 1080p thành công: ${targetFile} (${sizeMb} MB, ${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);
    return targetFile;
  } finally {
    cdp.close();
  }
}

// Pure helper: resolve Google Flow video settings from storyboard + CLI options
function resolveFlowVideoConfig(sb = {}, options = {}) {
  const project = (sb && sb.project) || {};
  const geometry = (sb && sb.geometry) || {};
  const flowProjectUrl = options.flowProjectUrl || sb.flow_project_url || project.flow_project_url || null;
  const rawMode = options.flowMode || sb.flow_mode || project.flow_mode || null;
  const flowMode = rawMode ? String(rawMode).toLowerCase() : null;
  const isShorts = (sb.ratio === '9:16') || (sb.aspect_ratio === '9:16') || (geometry.aspect_ratio === '9:16') || (sb.format === 'shorts_40s') || (project.aspect_ratio === '9:16');
  const ratio = options.ratio || sb.ratio || sb.aspect_ratio || geometry.aspect_ratio || project.aspect_ratio || (isShorts ? '9:16' : '16:9');
  const resolution = options.resolution || sb.resolution || project.resolution || geometry.resolution || '1080p';
  const clipDurationNum = Number(options.clipDuration || sb.clip_duration || sb.duration_per_shot_sec || project.clip_duration || 10);
  const clipDuration = Number.isFinite(clipDurationNum) && clipDurationNum > 0 ? clipDurationNum : 10;
  const durationLabel = `${clipDuration} giây`;

  const resolvedVideo = catalog.resolveGenerationTarget(
    {},
    sb,
    {
      provider: 'google-flow',
      model: options.model || undefined,
      videoModel: options.videoModel || undefined,
      modality: 'video'
    },
    options.env || process.env
  );
  const model = resolvedVideo.model || catalog.resolveModelSpec(catalog.DEFAULT_VIDEO_MODEL_ID).displayName;

  return {
    flowProjectUrl,
    flowMode,
    ratio,
    resolution,
    clipDuration,
    durationLabel,
    model,
    modelId: resolvedVideo.modelId,
    modelSpec: resolvedVideo.spec
  };
}

// Pure helper: derive Google Flow /character route from project URL or current tab URL
function buildCharacterRouteUrl(flowProjectUrl, currentUrl = '') {
  const source = String(flowProjectUrl || currentUrl || '').trim();
  const match = source.match(/^(https?:\/\/flow\.google\.com\/project\/[^/?#]+)/i);
  if (match) {
    return `${match[1]}/character`;
  }
  return null;
}

// Helper: navigate Flow tab to a specific project URL if set (reuse without reloading when already there)
async function openFlowProject(projectUrl, options = {}) {
  if (!projectUrl) return false;
  const targetBase = String(projectUrl).replace(/\/+$/, '');
  const cdp = await getFlowClient(options.cdp, options);
  const breaker = getFlowCircuitBreaker(options, cdp);
  try {
    breaker.assertOpen();
    const currentUrl = await cdp.evaluate('location.href').catch(() => '');
    const currentNorm = String(currentUrl || '').split('?')[0].replace(/\/+$/, '');
    if (currentNorm !== targetBase) {
      if (currentNorm.length > 0 || options.paceTabSwitch) {
        await paceTabSwitch(options, 'Google Flow project switch');
      }
      console.log(`    [-] Mở dự án Google Flow chỉ định: ${targetBase}`);
      cdp._verifiedFlowSettings = null;
      await cdp.send('Page.navigate', { url: targetBase });
      const start = Date.now();
      while (Date.now() - start < 25000) {
        await sleep(800);
        await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
        const ready = await cdp.evaluate(`(() => {
          ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
          const loc = typeof location !== 'undefined' && location ? location : null;
          const locPath = loc ? (loc.pathname || loc.href || '') : '';
          if (locPath && !locPath.includes('/project/')) return false;
          return Boolean(findVisibleSettingsTrigger() || document.querySelector('.ProseMirror, flow-project-nav-list'));
        })()`).catch(() => false);
        if (ready) break;
      }
      await sleep(1000);
    } else {
      await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
    }
    return true;
  } finally {
    cdp.close();
  }
}

// Helper: list existing exact character names in the current Flow project
async function listExistingProjectCharacters(options = {}) {
  const cdp = await getFlowClient(options.cdp, options);
  try {
    const names = await cdp.evaluate(`(async () => {
      const addBtn = document.querySelector(
        'button[aria-label="Thêm thành phần vào ô nhập câu lệnh"], button[aria-label="Add ingredient to prompt"], button[aria-label="Add ingredients to prompt"], button.add-menu-trigger'
      );
      if (!addBtn) return [];
      if (!String(addBtn.className || '').includes('add-menu-trigger-active')) addBtn.click();
      await new Promise(r => setTimeout(r, 700));

      const opts = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="option"]'));
      const found = [];
      for (const el of opts) {
        const raw = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        const m = raw.match(/^(.+?)\\s+(?:Nhân vật|Character)$/i);
        if (m && m[1]) found.push(m[1].trim());
      }
      return found;
    })()`);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    await sleep(300);
    return Array.isArray(names) ? names : [];
  } finally {
    cdp.close();
  }
}

/**
 * Generic Google Flow DOM model selector backed by `engine/providers/catalog.js`.
 * Checks the active model label on the trigger button first; opens the dropdown when a switch
 * is needed; fails fast listing all discovered DOM options if the requested model is absent.
 */
async function selectFlowModel(cdp, targetModel, options = {}) {
  const modality = options.modality || null;
  const scope = options.scope || 'overlay'; // 'overlay' inside settings popover | 'page' on /character
  const modelSpec = (targetModel && typeof targetModel === 'object' && targetModel.domLabels)
    ? targetModel
    : catalog.resolveModelSpec(
      targetModel || (modality === 'image' ? catalog.DEFAULT_IMAGE_MODEL_ID : catalog.DEFAULT_VIDEO_MODEL_ID),
      { modality, provider: 'google-flow' }
    );
  if (!modelSpec) {
    throw new Error(`[Flow Preflight Error] Model "${targetModel}" không tương thích với chế độ ${modality || 'Flow'}.`);
  }

  const triggerSelector = scope === 'overlay'
    ? '.cdk-overlay-pane button[aria-label="Chọn nhóm mô hình"], .cdk-overlay-pane button[aria-label*="model" i], .cdk-overlay-pane .model-select-trigger-content, button[aria-label="Chọn nhóm mô hình"], button[aria-label*="model" i]'
    : 'button[aria-label="Chọn nhóm mô hình"], button[aria-label*="model" i], .model-select-trigger-content';

  const triggerInfo = await cdp.evaluate(`((sel) => {
    const raw = document.querySelector(sel);
    if (!raw) return null;
    const btn = raw.closest('button') || raw;
    return {
      text: (btn.innerText || btn.textContent || '').replace(/\\s+/g, ' ').trim(),
      ariaLabel: btn.getAttribute('aria-label') || ''
    };
  })(${JSON.stringify(triggerSelector)})`);

  if (!triggerInfo) {
    throw new Error(`[Flow Preflight Error] Không tìm thấy nút chọn mô hình trên giao diện Google Flow khi chọn "${modelSpec.displayName}".`);
  }

  if (catalog.scoreDomModelMatch(triggerInfo.text, modelSpec) >= 2) {
    return {
      ok: true,
      alreadySelected: true,
      selectedLabel: triggerInfo.text,
      discoveredOptions: []
    };
  }

  // Open model dropdown menu
  await cdp.evaluate(`((sel) => {
    const raw = document.querySelector(sel);
    const btn = raw ? (raw.closest('button') || raw) : null;
    if (btn) btn.click();
  })(${JSON.stringify(triggerSelector)})`);
  await sleep(options.dropdownWaitMs !== undefined ? options.dropdownWaitMs : 550);

  const discoveredOptions = await cdp.evaluate(`(() => {
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'))
      .filter(p => !String(p.className || '').includes('mat-mdc-tooltip-panel'));
    const targetPane = [...panes].reverse().find(p => p.querySelector('button[role="menuitem"], [role="menuitem"], [role="option"], mat-option'))
      || panes[panes.length - 1];
    if (!targetPane) return [];
    const items = Array.from(targetPane.querySelectorAll('button[role="menuitem"], [role="menuitem"], [role="option"], mat-option'));
    return items.map((el, index) => ({
      index,
      text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(),
      rawText: (el.innerText || el.textContent || '').trim(),
      ariaLabel: el.getAttribute('aria-label') || '',
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true')
    }));
  })()`);

  const safeOptions = Array.isArray(discoveredOptions) ? discoveredOptions : [];
  const matchIdx = catalog.findMatchingDomModelIndex(safeOptions, modelSpec);

  if (matchIdx < 0) {
    // Close the dropdown cleanly before throwing fail-fast error
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    const optionListStr = safeOptions.map(o => catalog.cleanDomModelLabel(o.rawText || o.text) || o.text).filter(Boolean).join(', ');
    throw new Error(
      `[Flow Preflight Error] Không tìm thấy model "${modelSpec.displayName}" (id: "${modelSpec.id}") trong dropdown Google Flow. ` +
      `Các model hiện có trên DOM: [${optionListStr || 'không đọc được option nào'}].`
    );
  }

  await cdp.evaluate(`((idx) => {
    const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'))
      .filter(p => !String(p.className || '').includes('mat-mdc-tooltip-panel'));
    const targetPane = [...panes].reverse().find(p => p.querySelector('button[role="menuitem"], [role="menuitem"], [role="option"], mat-option'))
      || panes[panes.length - 1];
    if (!targetPane) return false;
    const items = Array.from(targetPane.querySelectorAll('button[role="menuitem"], [role="menuitem"], [role="option"], mat-option'));
    const hit = items[idx];
    if (!hit) return false;
    hit.click();
    return true;
  })(${matchIdx})`);
  await sleep(options.selectWaitMs !== undefined ? options.selectWaitMs : 500);

  const afterTrigger = await cdp.evaluate(`((sel) => {
    const raw = document.querySelector(sel);
    if (!raw) return '';
    const btn = raw.closest('button') || raw;
    return (btn.innerText || btn.textContent || '').replace(/\\s+/g, ' ').trim();
  })(${JSON.stringify(triggerSelector)})`);

  const verifiedAfter = Boolean(afterTrigger) && catalog.scoreDomModelMatch(afterTrigger, modelSpec) >= 1;
  if (!verifiedAfter) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
  }
  return {
    ok: verifiedAfter,
    alreadySelected: false,
    selectedLabel: afterTrigger || '(empty trigger)',
    discoveredOptions: safeOptions
  };
}

// Helper: select image model inside /character model selector (default: Nano Banana 3; backward-compatible with Nano Banana Pro)
async function selectCharacterImageModel(cdp, imageModel = null) {
  const effectiveModel = imageModel || catalog.DEFAULT_IMAGE_MODEL_ID;
  const res = await selectFlowModel(cdp, effectiveModel, { modality: 'image', scope: 'page' });
  if (!res || !res.ok) {
    const label = typeof effectiveModel === 'object' ? effectiveModel.displayName : effectiveModel;
    throw new Error(`[Flow Preflight Error] Không xác nhận được model "${label}" trên /character (giao diện hiển thị: "${(res && res.selectedLabel) || 'trống'}").`);
  }
  return res;
}

async function getCharacterGenerationSnapshot(cdp) {
  return await cdp.evaluate(`(() => {
    const busyEl = document.querySelector('[aria-busy="true"]');
    const dlBtns = Array.from(document.querySelectorAll('button, a')).filter(el => {
      const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
      return t.includes('Tải hình ảnh xuống') || t.includes('Download image');
    });
    const imgSrcs = Array.from(document.querySelectorAll('img[src]'))
      .map(img => img.src || '')
      .filter(src => src.startsWith('http') || src.startsWith('blob:') || src.startsWith('data:'));
    const logContainers = Array.from(document.querySelectorAll('[aria-label*="Nhật ký"], [aria-label*="History"], aside, section, flow-pending-tile'));
    let hasPercent = false;
    for (const c of logContainers) {
      const txt = c.innerText || '';
      if ((txt.includes('Nhật ký') || txt.includes('History') || c.tagName === 'FLOW-PENDING-TILE') && /\\b\\d{1,2}%/.test(txt)) {
        hasPercent = true;
        break;
      }
    }
    const pendingTile = !!document.querySelector('flow-pending-tile, mat-progress-spinner');
    return {
      isBusy: Boolean(busyEl) || pendingTile,
      downloadBtnCount: dlBtns.length,
      imageSrcs: Array.from(new Set(imgSrcs)),
      hasPercent
    };
  })()`);
}

// Helper: wait for /character portrait or body generation completion
// Completion criteria: !aria-busy, "Tải hình ảnh xuống" present, and no "%" progress in "Nhật ký"
async function waitForCharacterGeneration(cdp, timeoutSec = 120, options = {}) {
  const baseline = options.baseline || { downloadBtnCount: 0, imageSrcs: [] };
  const baselineSrcSet = new Set(Array.isArray(baseline.imageSrcs) ? baseline.imageSrcs : []);
  const breaker = getFlowCircuitBreaker(options, cdp);
  const pollIntervalMs = options.pollIntervalMs !== undefined ? Math.max(10, Number(options.pollIntervalMs) || 10) : 2000;
  breaker.assertOpen();
  let sawBusy = false;
  const start = Date.now();
  while ((Date.now() - start) < timeoutSec * 1000) {
    await sleep(pollIntervalMs);
    await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
    const state = await getCharacterGenerationSnapshot(cdp);
    if (!state) continue;

    if (state.isBusy || state.hasPercent) {
      sawBusy = true;
    }
    const hasMoreDownloadBtns = state.downloadBtnCount > (baseline.downloadBtnCount || 0);
    const hasNewImageSrc = Array.isArray(state.imageSrcs) && state.imageSrcs.some(src => !baselineSrcSet.has(src));

    if (!state.isBusy && !state.hasPercent && state.downloadBtnCount > 0 && (sawBusy || hasMoreDownloadBtns || hasNewImageSrc)) {
      breaker.recordSuccess();
      return true;
    }
  }
  throw new Error(`Timeout ${timeoutSec}s khi chờ Google Flow tạo ảnh nhân vật trên /character!`);
}

// 1b. Automate Google Flow /character route to create character assets from storyboard.characters
async function createCharacterAssets(sb, options = {}) {
  const characters = Array.isArray(sb && sb.characters) ? sb.characters : [];
  if (characters.length === 0) {
    console.log('[i] Storyboard không khai báo mảng "characters", bỏ qua bước tạo nhân vật.');
    return { created: [], skipped: [] };
  }

  const force = Boolean(options.force);
  const flowProjectUrl = options.flowProjectUrl || sb.flow_project_url || (sb.project && sb.project.flow_project_url) || null;
  const charImageTarget = catalog.resolveGenerationTarget(
    {},
    sb,
    {
      provider: 'google-flow',
      model: options.model || undefined,
      imageModel: options.imageModel || undefined,
      modality: 'image'
    },
    options.env || process.env
  );
  const charModelSpec = options.modelSpec || charImageTarget.spec || catalog.resolveModelSpec(catalog.DEFAULT_IMAGE_MODEL_ID, { modality: 'image', provider: 'google-flow' });
  const cdp = await getFlowClient(options.cdp, options);
  const breaker = getFlowCircuitBreaker(options, cdp);
  const created = [];
  const skipped = [];

  try {
    breaker.assertOpen();
    if (flowProjectUrl) {
      await openFlowProject(flowProjectUrl, { ...options, cdp, circuitBreaker: breaker });
    } else {
      await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
    }
    await disableNewAgentExperience(cdp);

    const currentUrl = await cdp.evaluate('location.href').catch(() => '');
    const charRouteUrl = buildCharacterRouteUrl(flowProjectUrl, currentUrl);
    if (!charRouteUrl) {
      await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
      throw new Error('Không xác định được URL dự án Google Flow (cần mở một dự án hoặc đặt flow_project_url).');
    }

    const existingNames = await listExistingProjectCharacters({ ...options, cdp });
    const existingNormSet = new Set(existingNames.map(normalizeIngredientLabel));

    for (let i = 0; i < characters.length; i++) {
      const ch = characters[i];
      if (!ch || !ch.name || !ch.portrait_prompt) {
        console.warn(`[!] Bỏ qua mục characters[${i}] thiếu name hoặc portrait_prompt.`);
        continue;
      }

      const normName = normalizeIngredientLabel(ch.name);
      if (!force && existingNormSet.has(normName)) {
        console.log(`[✓] [${i + 1}/${characters.length}] Nhân vật "${ch.name}" đã tồn tại chính xác trong dự án Flow, bỏ qua (dùng --force để tạo lại).`);
        skipped.push(ch.name);
        continue;
      }

      console.log(`\n>>> [${i + 1}/${characters.length}] Tạo tài sản nhân vật trên Flow /character: "${ch.name}"`);
      if (i > 0) {
        await paceTabSwitch(options, 'Google Flow /character tab switch');
      }
      cdp._verifiedFlowSettings = null;
      await cdp.send('Page.navigate', { url: charRouteUrl });
      const navStart = Date.now();
      while (Date.now() - navStart < 20000) {
        await sleep(700);
        await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
        const ready = await cdp.evaluate(`Boolean(document.querySelector('.ProseMirror, textarea, button[aria-label="Chọn nhóm mô hình"]'))`).catch(() => false);
        if (ready) break;
      }
      await sleep(800);

      // Optional face reference character attachment
      if (ch.reference_character) {
        console.log(`    [-] Đính kèm nhân vật tham chiếu khuôn mặt: "${ch.reference_character}"`);
        await addIngredient(ch.reference_character, { ...options, cdp });
      }

      // Explicitly select target image model (default Nano Banana 3) before portrait generation
      await selectCharacterImageModel(cdp, charModelSpec);

      // Submit portrait prompt
      console.log(`    [-] Gửi portrait_prompt (${charModelSpec.displayName})...`);
      const portraitBaseline = await getCharacterGenerationSnapshot(cdp);
      const portraitSubmit = await submitPrompt(ch.portrait_prompt, { ...options, cdp, circuitBreaker: breaker });
      if (!portraitSubmit || portraitSubmit.error || !portraitSubmit.submitted) {
        throw new Error(`Không thể gửi portrait_prompt cho "${ch.name}": ${(portraitSubmit && (portraitSubmit.error || portraitSubmit.reason)) || 'submit failed'}`);
      }
      await waitForCharacterGeneration(cdp, 120, { ...options, baseline: portraitBaseline, circuitBreaker: breaker });

      // Fill Tên nhân vật & Tính cách của nhân vật
      await cdp.evaluate(`((nameVal, descVal) => {
        const setField = (el, val) => {
          if (!el) return false;
          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        };
        const fields = Array.from(document.querySelectorAll('input, textarea'));
        const findField = (keywords) => fields.find(el => {
          const hay = [
            el.getAttribute('aria-label') || '',
            el.getAttribute('placeholder') || '',
            el.getAttribute('name') || '',
            (el.closest('mat-form-field, label, div')?.innerText || '')
          ].join(' ').toLowerCase();
          return keywords.some(k => hay.includes(k));
        });
        const nameEl = findField(['tên nhân vật', 'character name']);
        const descEl = findField(['tính cách của nhân vật', 'character personality', 'character description', 'tính cách']);
        setField(nameEl, nameVal);
        if (descVal) setField(descEl, descVal);
        return { nameFilled: Boolean(nameEl), descFilled: Boolean(descEl) };
      })(${JSON.stringify(ch.name)}, ${JSON.stringify(ch.description || '')})`);
      await sleep(500);

      // Optional body generation step
      if (ch.body_prompt) {
        console.log(`    [-] Kích hoạt "Tạo cơ thể" và chọn lại ${charModelSpec.displayName}...`);
        const clickedBody = await cdp.evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('button')).find(b => {
            const t = (b.innerText || b.getAttribute('aria-label') || '').trim();
            return t.includes('Tạo cơ thể') || t.includes('Generate body');
          });
          if (btn) { btn.click(); return true; }
          return false;
        })()`);
        if (!clickedBody) {
          throw new Error(`Không tìm thấy nút "Tạo cơ thể" cho nhân vật "${ch.name}"`);
        }
        await sleep(900);

        // Flow may reset model after portrait creation — explicitly re-select target image model
        await selectCharacterImageModel(cdp, charModelSpec);
        await clearCharacters({ ...options, cdp });
        const bodyBaseline = await getCharacterGenerationSnapshot(cdp);
        const bodySubmit = await submitPrompt(ch.body_prompt, { ...options, cdp, circuitBreaker: breaker });
        if (!bodySubmit || bodySubmit.error || !bodySubmit.submitted) {
          throw new Error(`Không thể gửi body_prompt cho "${ch.name}": ${(bodySubmit && (bodySubmit.error || bodySubmit.reason)) || 'submit failed'}`);
        }
        await waitForCharacterGeneration(cdp, 120, { ...options, baseline: bodyBaseline, circuitBreaker: breaker });
      }

      // Click Xong / Done to save character asset
      const clickedDone = await cdp.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => {
          const t = (b.innerText || '').trim().toLowerCase();
          return t === 'xong' || t === 'done';
        });
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      if (!clickedDone) {
        throw new Error(`Không tìm thấy nút "Xong" để lưu nhân vật "${ch.name}"`);
      }
      await sleep(1800);
      existingNormSet.add(normName);
      created.push(ch.name);
      console.log(`    [✓] Đã lưu thành công nhân vật "${ch.name}" vào dự án Google Flow.`);
    }

    // Return to main project URL after character creation
    if (flowProjectUrl) {
      await openFlowProject(flowProjectUrl, { ...options, cdp, circuitBreaker: breaker });
    }
    return { created, skipped };
  } finally {
    cdp.close();
  }
}

// 6. Download latest rendered video (Default: 1080p Cloud with safe 720p fallback)
async function downloadLatest(targetFile, options = {}) {
  const resolution = options.resolution || process.env.VIDEOGEN_RESOLUTION || '1080p';
  const timeoutSec = options.timeoutSec || 240;

  if (resolution === '1080p') {
    try {
      return await downloadCloud1080p(targetFile, timeoutSec, options);
    } catch (err) {
      console.warn(`    [!] Cảnh báo khi tải 1080p Cloud: ${err.message}`);
      console.warn('    [-] Tự động chuyển sang tải bản 720p gốc làm fallback an toàn...');
      return await downloadLatestDirect(targetFile, options);
    }
  }

  return await downloadLatestDirect(targetFile, options);
}

async function dismissCdkDialog(cdp, dialogSelector, pauseMs = 200) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, text: '' }).catch(() => {});
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, text: '' }).catch(() => {});
  await sleep(pauseMs);
  const stillOpen = await cdp.evaluate(`((sel) => {
    const dialog = document.querySelector(sel);
    if (!dialog) return false;
    const closeBtn = dialog.querySelector('button.close-btn, button[aria-label*="Đóng"], button[aria-label*="Close"], button.close-button')
      || document.querySelector('.cdk-overlay-backdrop');
    if (closeBtn) closeBtn.click();
    return true;
  })(${JSON.stringify(dialogSelector)})`).catch(() => false);
  if (stillOpen) {
    await sleep(pauseMs);
  }
  return stillOpen;
}

/**
 * Read current Google Flow credit balance, daily refresh label, and account badge
 * by opening `<flow-account-panel>` from the header user button, parsing values,
 * and closing the panel with `Escape` (falling back to the close button/backdrop).
 * Strictly read-only (0 credits).
 */
async function getFlowCredits(cdpOrOptions = null) {
  const existingCdp = (cdpOrOptions && typeof cdpOrOptions.evaluate === 'function')
    ? cdpOrOptions
    : (cdpOrOptions && cdpOrOptions.cdp ? cdpOrOptions.cdp : null);
  const clientOpts = (cdpOrOptions && typeof cdpOrOptions.evaluate !== 'function') ? cdpOrOptions : {};
  const cdp = await getFlowClient(existingCdp, clientOpts);
  let openedPanel = false;
  try {
    const alreadyOpen = await cdp.evaluate(`Boolean(document.querySelector('flow-account-panel .credits-count, flow-account-panel'))`);
    if (!alreadyOpen) {
      const clicked = await cdp.evaluate(`(() => {
        const btn = document.querySelector(
          'flow-header-user-icon .header-user-button[aria-label="Thông tin về tài khoản"], ' +
          'flow-header-user-icon .header-user-button[aria-label="Account info"], ' +
          'flow-header-user-icon .header-user-button[aria-label="Account information"], ' +
          'flow-header-user-icon .header-user-button[aria-label="Google Account"], ' +
          'flow-header-user-icon .header-user-button, ' +
          'button.header-user-button'
        );
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) {
        return parseFlowCredits({});
      }
      openedPanel = true;
      for (let i = 0; i < 10; i++) {
        await sleep(150);
        const hasPanel = await cdp.evaluate(`Boolean(document.querySelector('flow-account-panel .credits-count'))`).catch(() => false);
        if (hasPanel) break;
      }
    }

    const raw = await cdp.evaluate(`(() => {
      const panel = document.querySelector('flow-account-panel');
      if (!panel) return { creditsText: '', refreshLabel: '', accountBadge: '' };
      const creditsEl = panel.querySelector('.credits-count');
      const refreshEl = panel.querySelector('.refresh-daily-label');
      const badgeEl = panel.querySelector('.account-badge');
      return {
        creditsText: creditsEl ? (creditsEl.innerText || creditsEl.textContent || '').trim() : '',
        refreshLabel: refreshEl ? (refreshEl.innerText || refreshEl.textContent || '').trim() : '',
        accountBadge: badgeEl ? (badgeEl.innerText || badgeEl.textContent || '').trim() : ''
      };
    })()`);

    return parseFlowCredits(raw || {});
  } finally {
    if (openedPanel) {
      await dismissCdkDialog(cdp, 'flow-account-panel', 200);
    }
    cdp.close();
  }
}

// The "new Flow Agent" experience (full-screen chat) has no duration / sub-mode / resolution
// controls and routes every prompt through a chat model, so automation needs the manual editor.
// Note: the manual editor also has an in-prompt-box <flow-agent-mode-switch> which, when ON,
// mounts <flow-creative-agent-prompt-box> and hides .settings-trigger-button without rendering
// the full-screen agent shell (<flow-agent-centric-nav-rail> / <flow-agent-centric-rail-footer>).
const FULL_SCREEN_AGENT_UI_SELECTOR = 'flow-agent-centric-nav-rail, flow-agent-centric-rail-footer, button.agent-settings-button';
const AGENT_PROMPT_BOX_SELECTOR = 'flow-creative-agent-prompt-box';
const CHECK_AGENT_SWITCH_SETTLED_EXPR = `(() => {
  ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
  if (document.querySelector(${JSON.stringify(FULL_SCREEN_AGENT_UI_SELECTOR)})) return false;
  const host = document.querySelector('flow-agent-mode-switch');
  if (host && host.querySelector('button[aria-pressed="true"]')) return false;
  if (document.querySelector(${JSON.stringify(AGENT_PROMPT_BOX_SELECTOR)})) return false;
  if (document.querySelector(${JSON.stringify(SETTINGS_TRIGGER_SELECTOR)})) {
    return Boolean(findVisibleSettingsTrigger());
  }
  return true;
})()`;

async function detectAgentUiMode(cdp) {
  const state = await cdp.evaluate(`(() => {
    if (document.querySelector(${JSON.stringify(FULL_SCREEN_AGENT_UI_SELECTOR)})) return 'new_agent_ui';
    const hasPromptBox = Boolean(document.querySelector(${JSON.stringify(AGENT_PROMPT_BOX_SELECTOR)}));
    const switchHost = document.querySelector('flow-agent-mode-switch');
    if (switchHost) {
      if (switchHost.querySelector('button[aria-pressed="true"]') || hasPromptBox) {
        return 'agent_mode_switch';
      }
      return 'manual_editor';
    }
    return hasPromptBox ? 'new_agent_ui' : 'manual_editor';
  })()`);
  if (state === 'new_agent_ui' || state === 'agent_mode_switch') return state;
  return 'manual_editor';
}

async function isAgentSwitchSettled(cdp) {
  return (await cdp.evaluate(CHECK_AGENT_SWITCH_SETTLED_EXPR).catch(() => false)) === true;
}

/**
 * Turn off Flow's "Use new Flow Agent" preference (Settings > General) when the full-screen
 * agent UI is showing, or toggle off the manual editor's in-prompt-box <flow-agent-mode-switch>
 * when only that switch is active, so the manual editor with deterministic generation settings
 * comes back. Returns false when the manual editor is already active with agent mode off.
 */
async function disableNewAgentExperience(cdp, { timeoutMs = 15000, stepMs = 500 } = {}) {
  const uiMode = await detectAgentUiMode(cdp);
  if (uiMode === 'manual_editor') return false;

  if (uiMode === 'agent_mode_switch') {
    console.log('    [-] [Flow Preflight] Công tắc "Tác nhân Flow" trong hộp nhập đang bật, tắt để mở trình chỉnh sửa thủ công...');
    const settled = await ensureAgentModeOff(cdp, { timeoutMs: Math.min(timeoutMs, 3000), stepMs });
    if (settled || await isAgentSwitchSettled(cdp)) {
      cdp._verifiedFlowSettings = null;
      return true;
    }
    const postMode = await detectAgentUiMode(cdp);
    if (postMode !== 'new_agent_ui') {
      throw new Error('[Flow Preflight Error] Không tắt được công tắc "Tác nhân Flow" (flow-agent-mode-switch) trong trình chỉnh sửa Google Flow.');
    }
  }

  console.log('    [-] [Flow Preflight] Giao diện "Flow Agent mới" đang bật, chuyển về trình chỉnh sửa thủ công...');

  const deadline = Date.now() + timeoutMs;
  let step = '';
  while (Date.now() < deadline && step !== 'toggled_off') {
    step = await cdp.evaluate(`(() => {
      const skipTour = Array.from(document.querySelectorAll('button.walkthrough-action-button'))
        .find((b) => /^(bỏ qua|skip)$/i.test((b.innerText || '').trim()));
      if (skipTour) {
        skipTour.click();
        return 'skipped_walkthrough';
      }
      const dialog = document.querySelector('flow-settings-dialog');
      if (!dialog) {
        const footer = document.querySelector('flow-agent-centric-rail-footer');
        const openBtn = footer && Array.from(footer.querySelectorAll('button')).find((b) => {
          const aria = b.getAttribute('aria-label') || '';
          return aria === 'Cài đặt' || aria === 'Settings' || (b.innerText || '').includes('settings_2');
        });
        if (!openBtn) return 'no_settings_button';
        openBtn.click();
        return 'opened_settings';
      }
      const toggle = dialog.querySelector('button[role="switch"][name="new-agent-experience"]');
      if (!toggle) {
        const generalTab = dialog.querySelector('.settings-nav-item');
        if (generalTab) generalTab.click();
        return 'opened_general_tab';
      }
      if (toggle.getAttribute('aria-checked') === 'true') toggle.click();
      return 'toggled_off';
    })()`);
    await sleep(stepMs);
  }

  await dismissCdkDialog(cdp, 'flow-settings-dialog', Math.min(stepMs, 200));

  while (step === 'toggled_off') {
    const surface = await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      if (document.querySelector(${JSON.stringify(FULL_SCREEN_AGENT_UI_SELECTOR)})) return false;
      if (document.querySelector('flow-settings-dialog')) return false;
      const hasPromptBox = Boolean(document.querySelector(${JSON.stringify(AGENT_PROMPT_BOX_SELECTOR)}));
      const switchHost = document.querySelector('flow-agent-mode-switch');
      const hasInEditorSwitchOn = Boolean(switchHost && switchHost.querySelector('button[aria-pressed="true"]'));
      if (switchHost && (hasInEditorSwitchOn || hasPromptBox)) return 'agent_mode_switch';
      if (hasPromptBox) return false;
      return (
        findVisibleSettingsTrigger()
        || document.querySelector('.ProseMirror, button.add-menu-trigger, flow-home-page, button.projects-grid-new-project-button')
      ) ? 'ready' : false;
    })()`).catch(() => false);
    if (surface === 'agent_mode_switch') {
      const remainingMs = Math.max(stepMs, deadline - Date.now());
      const settled = await ensureAgentModeOff(cdp, { timeoutMs: Math.min(remainingMs, 3000), stepMs });
      if (settled || await isAgentSwitchSettled(cdp)) {
        cdp._verifiedFlowSettings = null;
        return true;
      }
      throw new Error('[Flow Preflight Error] Không tắt được công tắc "Tác nhân Flow" (flow-agent-mode-switch) trong trình chỉnh sửa Google Flow.');
    }
    if (surface === 'ready') {
      cdp._verifiedFlowSettings = null;
      return true;
    }
    if (Date.now() >= deadline) break;
    await sleep(stepMs);
  }
  throw new Error('[Flow Preflight Error] Không tắt được giao diện "Flow Agent mới". Hãy tắt "Use new Flow Agent" / "Sử dụng Tác nhân Flow mới" trong Settings > General của Google Flow rồi chạy lại.');
}

// The manual editor still has an in-prompt-box agent switch; agent mode must stay off.
// Returns true when the switch was toggled off or waited through unmount and settled cleanly.
async function ensureAgentModeOff(cdp, { timeoutMs = 3000, stepMs = 200 } = {}) {
  const state = await cdp.evaluate(`(() => {
    ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
    const host = document.querySelector('flow-agent-mode-switch');
    if (!host) return 'off';
    const toggle = host.querySelector('button[aria-pressed="true"]');
    if (toggle) {
      toggle.click();
      return 'turned_off';
    }
    if (document.querySelector(${JSON.stringify(AGENT_PROMPT_BOX_SELECTOR)})) {
      return 'settling';
    }
    if (!document.querySelector('flow-home-page')
      && document.querySelector(${JSON.stringify(SETTINGS_TRIGGER_SELECTOR)})
      && !findVisibleSettingsTrigger()) {
      return 'settling';
    }
    return 'off';
  })()`);
  if (state !== 'turned_off' && state !== 'settling') return false;

  cdp._verifiedFlowSettings = null;
  const pollStepMs = Math.max(1, Math.min(stepMs, 250));
  const deadline = Date.now() + Math.max(pollStepMs, timeoutMs);
  while (true) {
    const settled = await isAgentSwitchSettled(cdp);
    if (settled) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollStepMs);
  }
}

/**
 * Ensure Google Flow is inside an open project editor with a visible settings trigger button.
 * On the new Flow home page (`/`), `<flow-home-page>` renders a hidden `.settings-trigger-button`;
 * this verifies visibility and route before treating the editor as open, and clicks
 * `button.projects-grid-new-project-button` (or bilingual fallback) when on the home page.
 * New projects may open in the manual editor with `<flow-agent-mode-switch>` defaulting to ON
 * (which mounts `<flow-creative-agent-prompt-box>` and hides `.settings-trigger-button`) or in
 * the full-screen agent UI; both are switched back to the manual editor.
 */
async function ensureFlowProjectEditorReady(cdp, options = {}) {
  const { pollTimeoutMs = 10000, pollIntervalMs = 500 } = options;
  const disableAgentOpts = {
    timeoutMs: options.pollTimeoutMs !== undefined ? pollTimeoutMs : 15000,
    stepMs: Math.max(1, Math.min(pollIntervalMs, 200))
  };
  await disableNewAgentExperience(cdp, disableAgentOpts);
  const triggerState = await cdp.evaluate(`(() => {
    ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
    const loc = typeof location !== 'undefined' && location ? location : null;
    const locPath = loc ? (loc.pathname || loc.href || '') : '';
    const isProjectRoute = !locPath || locPath.includes('/project/');
    const trigger = findVisibleSettingsTrigger();
    if (trigger && isProjectRoute) return 'ready';
    const createBtn = document.querySelector('button.projects-grid-new-project-button')
      || Array.from(document.querySelectorAll('button, a')).find((b) => {
        const tl = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        return tl.includes('start creating') || tl.includes('dự án mới') || tl.includes('new project');
      });
    return createBtn ? 'needs_create' : false;
  })()`);

  if (triggerState === 'ready') {
    return true;
  }

  const breaker = getFlowCircuitBreaker(options, cdp);
  await inspectFlowPageForCircuitBreaker(cdp, breaker, options);

  if (triggerState === 'needs_create' || triggerState === 'clicked_create') {
    if (triggerState === 'needs_create') {
      await cdp.evaluate(`(() => {
        const createBtn = document.querySelector('button.projects-grid-new-project-button')
          || Array.from(document.querySelectorAll('button, a')).find((b) => {
            const tl = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            return tl.includes('start creating') || tl.includes('dự án mới') || tl.includes('new project');
          });
        if (createBtn) {
          createBtn.click();
          return true;
        }
        return false;
      })()`);
    }
    cdp._verifiedFlowSettings = null;
    const stepMs = Math.max(50, Math.min(pollIntervalMs, 500));
    let deadline = Date.now() + Math.max(stepMs, pollTimeoutMs);
    while (Date.now() < deadline) {
      await sleep(stepMs);
      await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
      if (await disableNewAgentExperience(cdp, disableAgentOpts)) {
        deadline = Date.now() + Math.max(stepMs, pollTimeoutMs);
      }
      const ready = await cdp.evaluate(`(() => {
        ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
        const loc = typeof location !== 'undefined' && location ? location : null;
        const locPath = loc ? (loc.pathname || loc.href || '') : '';
        const isProjectRoute = !locPath || locPath.includes('/project/');
        return Boolean(findVisibleSettingsTrigger() && isProjectRoute);
      })()`).catch(() => false);
      if (ready) {
        await sleep(300);
        await disableNewAgentExperience(cdp, disableAgentOpts);
        return true;
      }
    }
    throw new Error('[Flow Preflight Error] Đã bấm "Dự án mới" nhưng settings trigger button chưa hiển thị trên giao diện Flow.');
  }
  throw new Error('[Flow Preflight Error] Không tìm thấy settings trigger button trên giao diện Flow (DOM rỗng hoặc chưa tải xong).');
}

// Pure helper: Material icon token the settings trigger shows for an aspect ratio. Only tokens that
// identify one ratio are mapped: several ratios share crop_portrait / crop_landscape, so those keep
// the literal token, never match, and are always re-selected.
function ratioTriggerToken(ratio) {
  const value = String(ratio || '16:9');
  return value === '1:1' ? 'crop_square' : `crop_${value.replace(':', '_')}`;
}

// 7. Ensure Flow Settings (Generic data-driven Image & Video preflight using catalog.js)
async function ensureFlowSettings(options = {}) {
  const {
    mode = 'image',
    flowMode = null,
    ingredients = [],
    ratio = '16:9',
    resolution = null,
    clipDuration = null,
    duration = null,
    model = null,
    modelSpec = null,
    cdp: existingCdp = null
  } = options;
  const explicitFlowMode = typeof flowMode === 'string' ? flowMode.trim().toLowerCase() : '';
  const effectiveMode = (mode === 'video' || explicitFlowMode === 'ingredients' || explicitFlowMode === 'thành phần' || explicitFlowMode === 'frames' || explicitFlowMode === 'khung hình') ? 'video' : 'image';
  if (effectiveMode === 'video') {
    const effectiveFlowMode = resolveEffectiveFlowMode(flowMode, ingredients);
    const durLabel = duration || (clipDuration ? `${clipDuration} giây` : '10 giây');
    return await ensureVideoSettings({
      ...options,
      flowMode: effectiveFlowMode,
      ingredients,
      ratio: ratio || '16:9',
      resolution: resolution || '720p',
      duration: durLabel,
      clipDuration: clipDuration || 10,
      model: model || catalog.DEFAULT_VIDEO_MODEL_ID,
      modelSpec,
      cdp: existingCdp
    });
  }

  const effectiveSpec = (modelSpec && typeof modelSpec === 'object' && modelSpec.domLabels)
    ? modelSpec
    : catalog.resolveModelSpec(model || catalog.DEFAULT_IMAGE_MODEL_ID, { modality: 'image', provider: 'google-flow' });
  if (!effectiveSpec) {
    throw new Error(`[Flow Preflight Error] Model "${model}" không tương thích với chế độ tạo ảnh (image) của Google Flow.`);
  }
  const effectiveModel = effectiveSpec.displayName;
  const cdp = await getFlowClient(existingCdp, options);
  const settingsKey = `image:${ratio}:${effectiveSpec.id}`;
  const ratioToken = ratioTriggerToken(ratio);
  try {
    await ensureFlowProjectEditorReady(cdp, options);

    const curSettings = await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      const b = findVisibleSettingsTrigger();
      return b ? b.innerText.replace(/\\s+/g, ' ').trim() : '';
    })()`);

    const hasExactModel = catalog.matchesTriggerModelText(curSettings, effectiveSpec);
    const hasRatio = curSettings.includes(ratioToken) || curSettings.includes(ratio);
    const hasX1 = curSettings.includes('x1');

    if (hasExactModel && hasRatio && hasX1) {
      cdp._verifiedFlowSettings = settingsKey;
      return true;
    }

    console.log(`    [-] [Flow Preflight] Tự động cấu hình chuẩn giao diện Flow: ${effectiveModel} | ${ratio} | x1...`);

    // Ensure no stale overlay blocks opening settings popover
    await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      const open = document.querySelector('.cdk-overlay-pane button[aria-label="Chọn nhóm mô hình"], .cdk-overlay-pane button[role="radio"]');
      if (open) return true;
      const b = findVisibleSettingsTrigger();
      if (b) b.click();
      return true;
    })()`);
    await sleep(600);

    // 1. Switch to Image mode radio (prefer inner button[role="radio"])
    await cdp.evaluate(`(() => {
      const radios = Array.from(document.querySelectorAll('.cdk-overlay-pane button[role="radio"]'));
      const imgBtn = radios.find(b => (b.innerText || '').includes('Hình ảnh') || (b.innerText || '').includes('Image'))
        || Array.from(document.querySelectorAll('.cdk-overlay-pane mat-button-toggle, .cdk-overlay-pane button')).find(b => (b.innerText || '').includes('Hình ảnh') || (b.innerText || '').includes('Image'));
      if (imgBtn && imgBtn.getAttribute('aria-checked') !== 'true') imgBtn.click();
    })()`);
    await sleep(550);

    // 2. Select Aspect Ratio (supports both new ratio dropdown menu and legacy ratio radio buttons)
    const ratioHandled = await cdp.evaluate(`((targetRatio) => {
      const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'))
        .filter(p => !String(p.className || '').includes('mat-mdc-tooltip-panel'));
      if (!panes.length) return { mode: 'none' };
      const allButtons = panes.flatMap(p => Array.from(p.querySelectorAll('button')));
      const ratioMenuBtn = allButtons.find(b => {
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        return aria.includes('tỷ lệ khung hình') || aria.includes('aspect ratio');
      });
      if (ratioMenuBtn) {
        if ((ratioMenuBtn.innerText || '').includes(targetRatio)) return { mode: 'dropdown_already' };
        ratioMenuBtn.click();
        return { mode: 'dropdown_opened' };
      }
      const radios = panes.flatMap(p => Array.from(p.querySelectorAll('button[role="radio"], mat-button-toggle, button')));
      const ratioBtn = radios.find(b => (b.innerText || '').includes(targetRatio));
      if (ratioBtn) {
        if (ratioBtn.getAttribute('aria-checked') !== 'true') ratioBtn.click();
        return { mode: 'radio_clicked' };
      }
      return { mode: 'none' };
    })(${JSON.stringify(ratio)})`);

    if (ratioHandled && ratioHandled.mode === 'dropdown_opened') {
      await sleep(450);
      await cdp.evaluate(`((targetRatio) => {
        const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane'))
          .filter(p => !String(p.className || '').includes('mat-mdc-tooltip-panel'));
        const menuPane = [...panes].reverse().find(p => p.querySelector('button[role="menuitemradio"], button[role="menuitem"], [role="option"]'))
          || (panes.length >= 2 ? panes[panes.length - 1] : null);
        if (!menuPane) return false;
        const items = Array.from(menuPane.querySelectorAll('button[role="menuitemradio"], button[role="menuitem"], [role="option"], button'));
        const hit = items.find(el => {
          const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
          return txt.startsWith(targetRatio + ' ') || txt === targetRatio || txt.includes(targetRatio);
        });
        if (hit) {
          hit.click();
          return true;
        }
        return false;
      })(${JSON.stringify(ratio)})`);
      await sleep(450);
    } else {
      await sleep(450);
    }

    // 3. Select exact target image model generically via catalog (fail-fast if absent)
    const modelSel = await selectFlowModel(cdp, effectiveSpec, { modality: 'image', scope: 'overlay' });
    if (!modelSel.ok) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' }).catch(() => {});
      throw new Error(
        `[Flow Preflight Error] Đã chọn "${effectiveModel}" nhưng giao diện Flow giữ nguyên model "${modelSel.selectedLabel}".`
      );
    }

    // 4. Select output count x1 so image models (e.g. Nano Banana 3) do not default to x2
    const clickedX1 = await cdp.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll('.cdk-overlay-pane button[role="radio"], .cdk-overlay-pane button'));
      const target = btns.find(b => b.getAttribute('role') === 'radio' && (b.innerText || '').trim() === 'x1')
        || btns.find(b => (b.innerText || '').trim() === 'x1');
      if (!target || target.getAttribute('aria-checked') === 'true') return false;
      target.click();
      return true;
    })()`);
    if (clickedX1) {
      await sleep(350);
    }

    // 5. Close popover & verify trigger text reflects target model
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' });
    await sleep(500);

    const verified = await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      const b = findVisibleSettingsTrigger();
      return b ? b.innerText.replace(/\\s+/g, ' ').trim() : '';
    })()`);

    if (!verified || !catalog.matchesTriggerModelText(verified, effectiveSpec)) {
      throw new Error(`[Flow Preflight Error] Cài đặt hình ảnh chưa xác nhận model "${effectiveModel}" trên giao diện: "${verified || 'DOM trống'}"`);
    }

    cdp._verifiedFlowSettings = settingsKey;
    console.log(`    [✓] [Flow Preflight] Đã kích hoạt cấu hình Flow chuẩn: "${verified}"`);
    return true;
  } finally {
    cdp.close();
  }
}

// 7b. Ensure Flow Video Settings (Video, Ingredients/Thành phần, Ratio, Resolution, Duration, x1, Generic Model)
async function ensureVideoSettings(options = {}) {
  const {
    flowMode = null,
    ingredients = [],
    ratio = '9:16',
    resolution = null,
    duration = null,
    clipDuration = null,
    model = null,
    modelSpec = null,
    cdp: existingCdp = null
  } = options;
  const cdp = await getFlowClient(existingCdp, options);
  const effectiveSpec = (modelSpec && typeof modelSpec === 'object' && modelSpec.domLabels)
    ? modelSpec
    : catalog.resolveModelSpec(model || catalog.DEFAULT_VIDEO_MODEL_ID, { modality: 'video', provider: 'google-flow' });
  if (!effectiveSpec) {
    cdp.close();
    throw new Error(`[Flow Preflight Error] Model "${model}" không tương thích với chế độ tạo video (video) của Google Flow.`);
  }
  const effectiveModel = effectiveSpec.displayName;
  const effectiveDuration = duration || (clipDuration ? `${clipDuration} giây` : '10 giây');
  const durationDigits = String(effectiveDuration).match(/\d+/)?.[0] || '10';
  const durationSecNum = parseInt(durationDigits, 10) || 10;
  const targetResLabel = resolution === '360p' ? '360p' : (resolution === '720p' ? '720p' : null);
  const effectiveFlowMode = resolveEffectiveFlowMode(flowMode, ingredients);
  const wantsIngredients = effectiveFlowMode === 'ingredients' || effectiveFlowMode === 'thành phần';
  const wantsFrames = effectiveFlowMode === 'frames' || effectiveFlowMode === 'khung hình';
  const settingsKey = `video:${effectiveFlowMode || 'default'}:${ratio}:${targetResLabel || 'any'}:${effectiveDuration}:${effectiveSpec.id}`;
  try {
    await ensureFlowProjectEditorReady(cdp, options);

    // Ensure media library view ('Thư viện' / 'Library' / legacy 'Tất cả nội dung' / 'All media') is selected so flow-video-tile elements render in viewport
    const clickedLibrary = await cdp.evaluate(`(() => {
      const libraryNav = document.querySelector('a.library-nav-item')
        || Array.from(document.querySelectorAll('flow-project-nav-list a, flow-project-nav-list mat-list-item, .mdc-list-item')).find(i => {
          const txt = (i.innerText || i.textContent || '').replace(/\\s+/g, ' ').trim();
          return txt.includes('Thư viện') || txt.includes('Library') || txt.includes('Tất cả nội dung') || txt.includes('All media');
        });
      let clicked = false;
      if (libraryNav) {
        const isActive = libraryNav.classList.contains('mdc-list-item--activated')
          || libraryNav.classList.contains('active')
          || libraryNav.getAttribute('aria-current') === 'page';
        if (!isActive) {
          libraryNav.click();
          clicked = true;
        }
      }
      const vp = document.querySelector('cdk-virtual-scroll-viewport');
      if (vp) vp.scrollTop = 0;
      return clicked;
    })()`);
    if (clickedLibrary) {
      await sleep(300);
    }

    const curSettings = await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      const b = findVisibleSettingsTrigger();
      return b ? b.innerText.replace(/\\s+/g, ' ').trim() : '';
    })()`);

    const hasVideo = curSettings.includes('Video') || curSettings.includes('videocam');
    const hasDuration = curSettings.includes(effectiveDuration) || curSettings.includes(durationDigits);
    const hasRatio = ratio === '9:16' ? (curSettings.includes('crop_9_16') || curSettings.includes('9:16')) : (curSettings.includes('crop_16_9') || curSettings.includes('16:9'));
    const hasRes = !targetResLabel || curSettings.includes(targetResLabel);
    const hasX1 = curSettings.includes('x1');

    // Video trigger text omits the active model name — only skip popover when this session has ALREADY verified exact settingsKey (including modelSpec.id)
    const alreadyVerifiedExact = cdp._verifiedFlowSettings === settingsKey;
    if (alreadyVerifiedExact && hasVideo && hasDuration && hasRatio && hasRes && hasX1) {
      return true;
    }

    console.log(`    [-] [Flow Preflight] Tự động cấu hình chuẩn video Flow: ${wantsIngredients ? 'Thành phần | ' : ''}${ratio} | ${targetResLabel || 'auto'} | ${effectiveDuration} | x1 (${effectiveModel})...`);

    const openOk = await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      if (document.querySelector('.cdk-overlay-pane button[aria-label="Chọn nhóm mô hình"], .cdk-overlay-pane button[role="radio"]')) return { opened: true };
      const b = findVisibleSettingsTrigger();
      if (!b) return null;
      b.click();
      const r = b.getBoundingClientRect();
      return { opened: false, x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) };
    })()`);
    await sleep(600);
    const hasPane = await cdp.evaluate(`Boolean(document.querySelector('.cdk-overlay-pane button[aria-label="Chọn nhóm mô hình"], .cdk-overlay-pane button[role="radio"]'))`);
    if (!hasPane && openOk && openOk.x !== undefined && typeof cdp.clickMouse === 'function') {
      await cdp.clickMouse(openOk.x, openOk.y);
      await sleep(600);
    }

    const clickRadioIfUnchecked = async (matchFnSrc, argVal = null) => {
      const pt = await cdp.evaluate(`((arg) => {
        const btns = Array.from(document.querySelectorAll('.cdk-overlay-pane button[role="radio"], .cdk-overlay-pane button'));
        const matcher = ${matchFnSrc};
        const target = btns.find(b => b.getAttribute('role') === 'radio' && matcher(b, arg))
          || btns.find(b => matcher(b, arg));
        if (!target) return null;
        if (target.getAttribute('aria-checked') === 'true') return { alreadyChecked: true };
        target.click();
        return { clicked: true };
      })(${JSON.stringify(argVal)})`);
      if (!pt || pt.alreadyChecked) return false;
      await sleep(450);
      return true;
    };

    // 1. Video mode
    await clickRadioIfUnchecked(`(b) => (b.innerText || '').includes('Video') || (b.innerText || '').includes('videocam')`);

    // 2. Sub-mode: Ingredients (Thành phần) or Frames (Khung hình)
    if (wantsIngredients) {
      await clickRadioIfUnchecked(`(b) => (b.innerText || '').includes('Thành phần') || (b.innerText || '').includes('Ingredients')`);
    } else if (wantsFrames) {
      await clickRadioIfUnchecked(`(b) => (b.innerText || '').includes('Khung hình') || (b.innerText || '').includes('Frames')`);
    }

    // 3. Aspect Ratio (16:9 or 9:16)
    await clickRadioIfUnchecked(`(b, r) => (b.innerText || '').includes(r)`, ratio);

    // 4. Generic model selector via catalog (fail-fast if model not found in dropdown)
    let modelSel = await selectFlowModel(cdp, effectiveSpec, { modality: 'video', scope: 'overlay' });
    if (!modelSel.ok && !wantsFrames) {
      // Some Flow models (e.g. Omni 1.2 Flash) require Thành phần / Ingredients sub-mode to activate
      const switchedToIng = await clickRadioIfUnchecked(`(b) => (b.innerText || '').includes('Thành phần') || (b.innerText || '').includes('Ingredients')`);
      if (switchedToIng) {
        modelSel = await selectFlowModel(cdp, effectiveSpec, { modality: 'video', scope: 'overlay' });
      }
    }
    if (!modelSel.ok) {
      throw new Error(
        `[Flow Preflight Error] Đã chọn "${effectiveModel}" nhưng giao diện Flow giữ nguyên model "${modelSel.selectedLabel}".`
      );
    }

    // 5. Resolution toggle (720p / 360p)
    if (targetResLabel) {
      await clickRadioIfUnchecked(`(b, res) => (b.innerText || '').trim().startsWith(res)`, targetResLabel);
    }

    // 6. Clip Duration (supports both radio toggles e.g. Veo 4s/6s/8s and Omni 1.2 range slider 3s..15s)
    const clickedDurationRadio = await clickRadioIfUnchecked(
      `(b, d) => (b.innerText || '').includes(d.label) || (b.innerText || '').trim() === (d.digits + 's')`,
      { label: effectiveDuration, digits: durationDigits }
    );
    if (!clickedDurationRadio) {
      await cdp.evaluate(`((secNum) => {
        const slider = document.querySelector('.cdk-overlay-pane input[type="range"]');
        if (!slider) return false;
        const min = Number(slider.min || 0);
        const max = Number(slider.max || 12);
        // Live Flow Omni 1.2 slider maps index 0..12 -> 3..15 seconds (value=7 -> 10 giây)
        const desiredVal = Math.max(min, Math.min(max, secNum - 3));
        if (String(slider.value) === String(desiredVal)) return true;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(slider, String(desiredVal));
        else slider.value = String(desiredVal);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })(${durationSecNum})`);
      await sleep(350);
    }

    // 7. Output Count x1
    await clickRadioIfUnchecked(`(b) => (b.innerText || '').trim() === 'x1'`);

    // Close overlay
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, text: '' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, text: '' });
    await sleep(500);

    const verified = await cdp.evaluate(`(() => {
      ${FIND_VISIBLE_SETTINGS_TRIGGER_FN}
      const b = findVisibleSettingsTrigger();
      return b ? b.innerText.replace(/\\s+/g, ' ').trim() : '';
    })()`);

    if (!verified || (!verified.includes('Video') && !verified.includes('videocam') && !verified.includes('crop') && !verified.includes(durationDigits))) {
      throw new Error(`[Flow Preflight Error] Cài đặt Video chưa được xác nhận trên giao diện: "${verified || 'DOM trống'}"`);
    }

    cdp._verifiedFlowSettings = settingsKey;
    console.log(`    [✓] [Flow Preflight] Đã kích hoạt cấu hình Video Flow chuẩn (${effectiveModel}): "${verified.replace(/\\n/g, ' ')}"`);
    return true;
  } finally {
    cdp.close();
  }
}

/**
 * Pure helper: Flow tiles render a resized preview (`/asb/<id>=s1600-rw`, WebP). Ask the same
 * asset for its original size with `=s0`; any other URL is returned unchanged.
 */
function toOriginalFlowImageUrl(src) {
  const url = String(src || '');
  if (!/^https:\/\/flow\.google\.com\/asb\/[^?#]+=[^=/?#]*$/i.test(url)) return url;
  return `${url.slice(0, url.lastIndexOf('='))}=s0`;
}

// 8. Generate image via Google Flow (default: Nano Banana 3) with in-browser Base64 fetch & Zero-Dupe Guard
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
    cdp: existingCdp = null
  } = options;
  const effectiveSpec = (modelSpec && typeof modelSpec === 'object' && modelSpec.domLabels)
    ? modelSpec
    : catalog.resolveModelSpec(model || catalog.DEFAULT_IMAGE_MODEL_ID, { modality: 'image', provider: 'google-flow' });
  if (!effectiveSpec) {
    throw new Error(`[Flow Preflight Error] Model "${model}" không tương thích với chế độ tạo ảnh (image) của Google Flow.`);
  }
  const effectiveModel = effectiveSpec.displayName;
  const cdp = await getFlowClient(existingCdp, options);
  const breaker = getFlowCircuitBreaker(options, cdp);
  const pollIntervalMs = options.pollIntervalMs !== undefined ? Math.max(10, Number(options.pollIntervalMs) || 10) : 1500;
  try {
    breaker.assertOpen();
    await ensureFlowSettings({ ...options, mode: 'image', ratio, model: effectiveModel, modelSpec: effectiveSpec, cdp, circuitBreaker: breaker });
    for (let attempt = 1; attempt <= retries; attempt++) {
      // Fail-closed inspection before each submission (CAPTCHA, human verification, rate limit, flow-credit-banner)
      await inspectFlowPageForCircuitBreaker(cdp, breaker, options);

      // Bounded random jitter between consecutive prompt submissions
      await pacePromptSubmission(cdp, options);

      // Wait for any pre-existing pending tile from previous shot to complete
      for (let w0 = 0; w0 < 45; w0++) {
        const stillPending = await cdp.evaluate('!!document.querySelector("flow-pending-tile")');
        if (!stillPending) break;
        await sleep(1000);
        await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
      }

      const initialUrls = await cdp.evaluate(`(() => Array.from(document.querySelectorAll('flow-image-tile img, flow-media-tile img')).slice(0, 12).map(i => i.src).filter(Boolean))()`);
      const initialSet = new Set(initialUrls || []);
      const initialErrors = await cdp.evaluate(COLLECT_VISIBLE_ERROR_CARDS_EXPR).catch(() => []);
      const initialErrorCounts = buildErrorTextCountMap(initialErrors);

      // Focus and clear ProseMirror
      const pmRect = await cdp.evaluate(`(() => {
        const pm = document.querySelector('.ProseMirror');
        if (!pm) return null;
        const r = pm.getBoundingClientRect();
        return { x: Math.round(r.x + 20), y: Math.round(r.y + 20) };
      })()`);
      if (pmRect) await cdp.clickMouse(pmRect.x, pmRect.y);
      await sleep(80);

      await cdp.evaluate(`(() => {
        const pm = document.querySelector('.ProseMirror');
        pm.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      })()`);
      await sleep(100);

      // Insert prompt
      await cdp.send('Input.insertText', { text: prompt });
      await cdp.evaluate(`(() => {
        const pm = document.querySelector('.ProseMirror');
        if (pm) {
          pm.dispatchEvent(new Event('input', { bubbles: true }));
          pm.dispatchEvent(new Event('change', { bubbles: true }));
          pm.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
        }
      })()`);
      await sleep(350);

      // Wait for Angular to enable the generate button, settle layout, then click via trusted CDP mouse event
      await cdp.send('Page.bringToFront').catch(() => {});
      let btnReady = false;
      for (let w = 0; w < 20; w++) {
        await sleep(150);
        btnReady = await cdp.evaluate(`(() => {
          const b = document.querySelector('button[aria-label="Bắt đầu tạo"], button[aria-label="Start generation"], button.generate-icon-button');
          return Boolean(b && !b.disabled && !b.classList.contains('mat-mdc-button-disabled'));
        })()`);
        if (btnReady) break;
      }

      // Let ProseMirror layout settle before reading coordinates
      await sleep(300);
      const readBtnRect = async () => await cdp.evaluate(`(() => {
        const b = document.querySelector('button[aria-label="Bắt đầu tạo"], button[aria-label="Start generation"], button.generate-icon-button');
        if (!b || b.disabled || b.classList.contains('mat-mdc-button-disabled')) return null;
        const r = b.getBoundingClientRect();
        return (r.width > 0 && r.height > 0) ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null;
      })()`);

      let btnRect = await readBtnRect();
      if (btnRect && typeof cdp.clickMouse === 'function') {
        await cdp.clickMouse(btnRect.x, btnRect.y);
      } else {
        // Fallback: send Enter key
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 13, text: '\r' });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, text: '\r' });
      }
      if (cdp && typeof cdp === 'object') {
        cdp._hasSubmittedPrompt = true;
      }

      // Wait up to 4.5s for pending tile (or fast-completing fresh image) to appear.
      // Check flow-pending-tile FIRST before any circuit-breaker evaluation so fast tiles
      // never miss the pending state and trigger a duplicate Submit click.
      let hasPending = false;
      let hasFreshTile = false;
      let earlyErrorDetected = false;
      for (let p = 0; p < 15; p++) {
        await sleep(300);
        hasPending = await cdp.evaluate('!!document.querySelector("flow-pending-tile")');
        if (hasPending) break;
        const earlyTopSrc = await cdp.evaluate(`(() => {
          const topTile = document.querySelector('flow-image-tile, flow-media-tile');
          if (!topTile || topTile.querySelector('flow-pending-tile')) return null;
          const img = topTile.querySelector('img');
          return (img && img.src && (img.src.includes('flow-content.google') || img.src.startsWith('http'))) ? img.src : null;
        })()`);
        if (typeof earlyTopSrc === 'string' && !initialSet.has(earlyTopSrc)) {
          hasFreshTile = true;
          break;
        }
        // Inspect circuit breaker only if generation still hasn't started, avoiding
        // redundant DOM evaluations while still halting quickly on post-submit challenges.
        if (p === 2 || p === 7) {
          await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
        }
      }
      if (!hasPending && !hasFreshTile) {
        await inspectFlowPageForCircuitBreaker(cdp, breaker, options);
        const currentErrors = await cdp.evaluate(COLLECT_VISIBLE_ERROR_CARDS_EXPR).catch(() => []);
        if (findNewErrorCardText(currentErrors, initialErrorCounts)) {
          earlyErrorDetected = true;
        } else {
          btnRect = await readBtnRect();
          if (btnRect && typeof cdp.clickMouse === 'function') {
            await cdp.clickMouse(btnRect.x, btnRect.y);
          }
        }
      }

      // Wait for generation to complete (pending tile disappears)
      const startWait = Date.now();
      let freshUrl = null;
      let seenPending = hasPending;

      while (Date.now() - startWait < timeoutSec * 1000) {
        if (!earlyErrorDetected && !hasFreshTile) {
          await sleep(pollIntervalMs);
        }
        earlyErrorDetected = false;
        hasFreshTile = false;

        // Fail-closed inspection on every poll tick (never wait out or bypass CAPTCHA/human verification/rate limits)
        await inspectFlowPageForCircuitBreaker(cdp, breaker, options);

        // Track pending state
        const curPending = await cdp.evaluate('!!document.querySelector("flow-pending-tile")');
        if (curPending) seenPending = true;

        // Check for newly appeared visible error tile, policy refusal, or rate limit card
        const currentErrors = await cdp.evaluate(COLLECT_VISIBLE_ERROR_CARDS_EXPR).catch(() => []);
        const errText = findNewErrorCardText(currentErrors, initialErrorCounts);

        if (errText) {
          // Circuit breaker inspects first: halts immediately on CAPTCHA/human-verify/rate-limit/credit-banner
          // or consecutive policy refusals >= threshold (NEVER retries or reloads when tripped).
          const inspection = breaker.inspect({ text: errText });
          if (!inspection.triggered && classifyPromptRefusal(errText).choice === 'refusal') {
            breaker.recordPolicyRefusal(errText);
          }

          console.warn(`    └─ [!] Phát hiện cảnh báo Google Flow ("${errText.replace(/\n/g, ' ').slice(0, 60)}..."), tạm dừng và tải lại trang...`);
          if (attempt < retries) {
            await sleep(10000);
            try {
              cdp._verifiedFlowSettings = null;
              await cdp.send('Page.reload');
              await sleep(5000);
              await ensureFlowSettings({ ...options, mode: 'image', ratio, model: effectiveModel, modelSpec: effectiveSpec, cdp, circuitBreaker: breaker });
            } catch (reloadErr) {
              if (isCircuitBreakerError(reloadErr)) {
                throw reloadErr;
              }
            }
          }
          break;
        }

        // Only consider the top tile completed when flow-pending-tile has vanished from the FIRST tile
        const topTileResult = await cdp.evaluate(`(() => {
          const firstTile = document.querySelector('flow-image-tile, flow-media-tile');
          if (!firstTile) return null;
          const pending = firstTile.querySelector('flow-pending-tile');
          if (pending) return { pending: true, src: null };
          const img = firstTile.querySelector('img');
          return {
            pending: false,
            src: (img && img.src && (img.src.includes('flow-content.google') || img.src.startsWith('http'))) ? img.src : null
          };
        })()`);

        if (topTileResult && !topTileResult.pending && topTileResult.src) {
          if (!initialSet.has(topTileResult.src)) {
            freshUrl = topTileResult.src;
            break;
          }
        }
      }

      if (!freshUrl) {
        console.warn(`    └─ [!] Timeout khi chờ ảnh (lần thử ${attempt}/${retries}), đang thử lại...`);
        await sleep(2000);
        continue;
      }

      // Fetch base64 directly inside Chrome session without split() array duplication
      const originalUrl = toOriginalFlowImageUrl(freshUrl);
      const candidateUrls = originalUrl !== freshUrl ? [originalUrl, freshUrl] : [freshUrl];
      let b64 = await cdp.evaluate(`(async (urls) => {
        for (const url of urls) {
          try {
            const resp = await fetch(url);
            if (!resp || !resp.ok) continue;
            const blob = await resp.blob();
            const contentType = (blob && blob.type) || (resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-type') : '') || '';
            if (!/^image\\//i.test(contentType)) continue;
            const data = await new Promise((resolve) => {
              const r = new FileReader();
              r.onloadend = () => {
                const res = typeof r.result === 'string' ? r.result : '';
                const commaIdx = res.indexOf(',');
                r.onloadend = null;
                r.onerror = null;
                resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
              };
              r.onerror = () => {
                r.onloadend = null;
                r.onerror = null;
                resolve(null);
              };
              r.readAsDataURL(blob);
            });
            if (data && data.length >= 5000) return data;
          } catch {}
        }
        return null;
      })(${JSON.stringify(candidateUrls)})`);

      if (!b64 || b64.length < 5000) {
        b64 = null;
        console.warn(`    └─ [!] Dữ liệu base64 ảnh không hợp lệ (lần thử ${attempt}/${retries})...`);
        continue;
      }

      const buf = Buffer.from(b64, 'base64');
      b64 = null; // Free Base64 string reference immediately to prevent heap bloat
      const hash = crypto.createHash('md5').update(buf).digest('hex');

      if (seenHashes && seenHashes.has(hash)) {
        console.warn(`    └─ [!] Phát hiện ảnh trùng lặp (${hash.slice(0, 8)}...), tự động sinh lại...`);
        await sleep(2000);
        continue;
      }

      const outDir = path.dirname(outputPath);
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      lifecycle.writeFileAtomically(outputPath, buf);
      const byteSize = buf.length;
      if (seenHashes) seenHashes.add(hash);
      breaker.recordSuccess();
      await pruneFlowDomMemory(cdp);
      console.log(`    [✓] Đã lưu ảnh (${effectiveModel}): ${outputPath} (${(byteSize / 1024).toFixed(1)} KB, MD5: ${hash.slice(0, 8)})`);
      return { path: outputPath, hash, size: byteSize, model: effectiveModel };
    }
    throw new Error(`Thất bại khi sinh ảnh (${effectiveModel}) sau ${retries} lần thử!`);
  } finally {
    cdp.close();
  }
}

/**
 * Single-shot video generator on Google Flow with settings lock, ingredients, MD5 dedupe,
 * and automatic recovery on unusual-activity / timeout cards. Used by both `renderStoryboard`
 * and `engine/providers/google_flow.js`.
 */
async function generateVideoShot(options = {}) {
  const {
    shotId = 'shot_01',
    prompt,
    outputPath,
    ratio = '16:9',
    resolution = '1080p',
    clipDuration = 10,
    durationLabel = null,
    flowMode = null,
    model = null,
    modelSpec = null,
    ingredients = [],
    seenVideoHashes = null,
    maxAttempts = 3,
    timeoutSec = 240,
    cdp: existingCdp = null
  } = options;
  const effectiveSpec = (modelSpec && typeof modelSpec === 'object' && modelSpec.domLabels)
    ? modelSpec
    : catalog.resolveModelSpec(model || catalog.DEFAULT_VIDEO_MODEL_ID, { modality: 'video', provider: 'google-flow' });
  if (!effectiveSpec) {
    throw new Error(`[Flow Preflight Error] Model "${model}" không tương thích với chế độ tạo video (video) của Google Flow.`);
  }
  const effectiveModel = effectiveSpec.displayName;
  const effectiveDurationLabel = durationLabel || `${clipDuration} giây`;
  const effectiveFlowMode = resolveEffectiveFlowMode(flowMode, ingredients);
  const cdp = await getFlowClient(existingCdp, options);
  const breaker = getFlowCircuitBreaker(options, cdp);

  try {
    breaker.assertOpen();
    let activePrompt = prompt;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await ensureFlowSettings({
          ...options,
          mode: 'video',
          flowMode: effectiveFlowMode,
          ingredients,
          ratio,
          resolution,
          clipDuration,
          duration: effectiveDurationLabel,
          model: effectiveModel,
          modelSpec: effectiveSpec,
          cdp,
          circuitBreaker: breaker
        });
        await clearCharacters({ cdp });
        for (const ing of ingredients || []) {
          const label = ing.path ? `${ing.type}: ${path.basename(ing.path)}` : `${ing.type}: "${ing.name}"`;
          console.log(`    [-] Gắn thành phần chính xác (${label})`);
          await addIngredient(ing, { cdp });
        }
        console.log(`    [-] [${effectiveModel}] Gửi câu lệnh (lần ${attempt}/${maxAttempts}): "${String(activePrompt || '').slice(0, 50)}..."`);
        const submitRes = await submitPrompt(activePrompt, {
          ...options,
          cdp,
          circuitBreaker: breaker
        });
        if (!submitRes || submitRes.error || !submitRes.submitted) {
          throw new Error(`Không thể gửi câu lệnh cho ${shotId}: ${(submitRes && (submitRes.error || submitRes.reason)) || 'submit failed'}`);
        }
        await waitForRender(timeoutSec, {
          ...options,
          cdp,
          circuitBreaker: breaker
        });
        await downloadLatest(outputPath, { resolution, cdp });

        let vHash = null;
        if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 1000) {
          vHash = crypto.createHash('md5').update(fs.readFileSync(outputPath)).digest('hex');
          if (seenVideoHashes && seenVideoHashes.has(vHash) && attempt < maxAttempts) {
            console.warn(`    [!] Phát hiện video trùng MD5 (${vHash.slice(0, 8)}), tự động render lại ${shotId}...`);
            try { fs.unlinkSync(outputPath); } catch {}
            await sleep(3000);
            continue;
          }
          if (seenVideoHashes) seenVideoHashes.add(vHash);
        }

        breaker.recordSuccess();
        await pruneFlowDomMemory(cdp);
        const probe = verifyVideoFileWithFfprobe(outputPath);
        return {
          path: outputPath,
          hash: vHash,
          size: probe.size || (fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0),
          probe,
          model: effectiveModel
        };
      } catch (shotErr) {
        if (isCircuitBreakerError(shotErr)) {
          throw shotErr;
        }
        if (!shotErr.isPolicyRefusal && !shotErr.circuitBreakerInspected) {
          const inspectText = (shotErr && typeof shotErr.rawFlowError === 'string')
            ? shotErr.rawFlowError
            : (shotErr && shotErr.message ? shotErr.message : String(shotErr));
          breaker.inspect({ text: inspectText });
        }

        console.warn(`    [!] Lỗi ở lần thử ${attempt}/${maxAttempts} cho ${shotId}: ${shotErr.message}`);
        await clearCharacters({ cdp }).catch(() => {});

        const errKind = classifyFlowShotError(shotErr.message);
        if (errKind === 'insufficient_credits' || errKind === 'circuit_breaker' || String(shotErr.message || '').includes('[Flow Preflight Error]')) {
          throw shotErr;
        }

        const isUnusual = errKind === 'unusual_activity';
        const isTimeout = errKind === 'timeout';

        if (isUnusual || isTimeout) {
          console.log(`    [-] Phát hiện lỗi Flow (${isUnusual ? 'hoạt động bất thường' : 'Timeout'}). Đang dọn dẹp thẻ lỗi và tải lại trang để làm mới phiên làm việc...`);
          try {
            await cdp.evaluate(`(() => {
              const tiles = Array.from(document.querySelectorAll('flow-video-tile'));
              for (const t of tiles) {
                if ((t.innerText || '').includes('hoạt động bất thường') || (t.innerText || '').includes('Không thành công')) {
                  const delBtn = Array.from(t.querySelectorAll('button')).find(b => (b.innerText || '').includes('delete_forever') || b.getAttribute('aria-label') === 'Xóa' || b.getAttribute('aria-label') === 'Delete');
                  if (delBtn) delBtn.click();
                }
              }
            })()`);
            await sleep(1000);
            await cdp.evaluate(`(() => {
              const confirmBtn = Array.from(document.querySelectorAll('.cdk-overlay-pane button, [role="dialog"] button, [role="alertdialog"] button')).find(b => (b.innerText || '').includes('Xóa') || (b.innerText || '').includes('Delete'));
              if (confirmBtn) confirmBtn.click();
            })()`).catch(() => {});
          } catch {}

          console.log('    [-] Đang reload lại tab Google Flow (Page.reload) và chờ 18s...');
          try {
            cdp._verifiedFlowSettings = null;
            await cdp.send('Page.reload');
          } catch {}
          await sleep(18000);
        }

        if (attempt < maxAttempts) {
          activePrompt = sanitizePromptForPolicyRetry(activePrompt);
          await sleep(4000);
        } else {
          throw shotErr;
        }
      }
    }
    throw new Error(`Thất bại khi render video cho ${shotId} (${effectiveModel}) sau ${maxAttempts} lần thử!`);
  } finally {
    cdp.close();
  }
}

/**
 * Backward-compatible wrapper delegating storyboard rendering to the Unified Provider Registry.
 */
async function renderStoryboard(sb, options = {}) {
  const providers = require('./providers');
  return await providers.renderStoryboard(sb, {
    ...options,
    provider: options.provider || 'google-flow'
  });
}

// Pure helper: decide whether Flow UI signals (warning button aria-label / credit banner text) mean out of credits
function detectInsufficientCredits(state = {}) {
  const warnLabel = String((state && state.warnLabel) || '');
  const bannerText = String((state && state.bannerText) || '');
  const warnLower = warnLabel.toLowerCase();
  const bannerLower = bannerText.toLowerCase();
  const warnHit = warnLower.includes('tín dụng') || warnLower.includes('credit');
  const bannerHit = bannerLower.includes('hết tín dụng') || bannerLower.includes('out of credits') ||
    bannerLower.includes('not enough credits') || bannerLower.includes('insufficient credits') ||
    bannerLower.includes('không đủ tín dụng');
  if (warnHit || bannerHit) {
    return { outOfCredits: true, msg: (warnHit ? warnLabel : bannerText).replace(/[\r\n]+/g, ' ').trim() };
  }
  return { outOfCredits: false, msg: '' };
}

// Pure helper: generic policy-safe prompt softening for retry attempts
function sanitizePromptForPolicyRetry(prompt) {
  return String(prompt || '')
    .replace(/\b(explosions?|exploding|detonations?)\b/gi, 'dramatic flash of light')
    .replace(/\b(blood|bloody|gore|gory)\b/gi, 'dramatic shadow')
    .replace(/\b(weapons?|gunfire|shooting)\b/gi, 'tense standoff')
    .replace(/\b(violent|violently|brutal|brutally)\b/gi, 'intense')
    .replace(/\b(destroyed|destruction|ruined)\b/gi, 'weathered');
}

// Pure helper: classify a shot render error to decide between abort, session recovery, or plain retry
function classifyFlowShotError(message) {
  const msg = String(message || '');
  const lower = msg.toLowerCase();
  if (lower.includes('[flow circuit breaker]') || lower.includes('flow_circuit_breaker_tripped')) return 'circuit_breaker';
  if (lower.includes('insufficient credits') || lower.includes('tín dụng')) return 'insufficient_credits';
  if (lower.includes('hoạt động bất thường') || lower.includes('unusual activity') || lower.includes('tiện ích trình duyệt')) {
    return 'unusual_activity';
  }
  if (lower.includes('timeout')) return 'timeout';
  return 'other';
}

module.exports = {
  FlowCircuitBreakerError,
  FlowCircuitBreaker,
  isCircuitBreakerError,
  getFlowCircuitBreaker,
  inspectFlowPageForCircuitBreaker,
  detectInsufficientCredits,
  classifyFlowShotError,
  sanitizePromptForPolicyRetry,
  disableNewAgentExperience,
  ensureAgentModeOff,
  ensureFlowProjectEditorReady,
  ratioTriggerToken,
  toOriginalFlowImageUrl,
  isFullHdProbe,
  normalizeIngredientLabel,
  stripMaterialIconPrefix,
  resolveEffectiveFlowMode,
  parseFlowCredits,
  normalizeIngredientSpec,
  resolveShotIngredients,
  computeIngredientFingerprint,
  computeShotContentHash,
  shouldSkipCachedVideo,
  isFatalProviderError,
  matchIngredientTabLabel,
  switchIngredientTab,
  matchExactIngredientOption,
  findUploadButtonIndex,
  verifyVideoFileWithFfprobe,
  getCandidateDownloadDirs,
  findLatestMp4InDirs,
  resolveFlowVideoConfig,
  buildCharacterRouteUrl,
  openFlowProject,
  listExistingProjectCharacters,
  createCharacterAssets,
  getFlowClient,
  getFlowCredits,
  pruneFlowDomMemory,
  getStatus,
  clearCharacters,
  uploadMediaIngredient,
  addIngredient,
  addCharacter,
  submitPrompt,
  waitForRender,
  waitForCharacterGeneration,
  downloadLatest,
  downloadCloud1080p,
  downloadLatestDirect,
  selectFlowModel,
  selectCharacterImageModel,
  generateImage,
  generateVideoShot,
  ensureFlowSettings,
  ensureVideoSettings,
  renderStoryboard
};

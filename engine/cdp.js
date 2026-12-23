const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const config = require('./config');
const lifecycle = require('./lifecycle');

const clientPool = new Map();
const inFlightPageClients = new Map();
const DEFAULT_IDLE_TTL_MS = 1500;
const EVAL_OBJECT_GROUP = 'videogen-eval';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Validate target URL against requested pattern ensuring exact origin match (A04)
 * Prevents tab-spoofing via URL query parameters (e.g. untrusted.invalid/?next=flow.google.com)
 */
function matchesPageUrl(pageUrl, pattern) {
  if (!pageUrl || typeof pageUrl !== 'string') return false;
  if (pattern instanceof RegExp) return pattern.test(pageUrl);
  if (typeof pattern !== 'string') return false;

  try {
    const parsed = new URL(pageUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;

    // Disallowed helper/auth pages
    if (pageUrl.includes('RotateCookiesPage') || pageUrl.includes('accounts.google.com') || pageUrl.includes('stripe') || pageUrl.includes('inner.html')) {
      return false;
    }

    const patternClean = pattern.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const [patternHost, ...patternPathParts] = patternClean.split('/');
    const patternPath = patternPathParts.length > 0 ? '/' + patternPathParts.join('/') : '';

    // Verify host match: exact match or legitimate subdomain
    const hostMatches = parsed.hostname === patternHost || parsed.hostname.endsWith('.' + patternHost);
    if (!hostMatches) return false;

    if (patternPath) {
      return parsed.pathname.startsWith(patternPath);
    }
    return true;
  } catch {
    return false;
  }
}

class CDPClient extends EventEmitter {
  constructor(wsUrl, options = {}) {
    super();
    this.wsUrl = wsUrl;
    this.ws = new WebSocket(wsUrl);
    this.msgId = 1;
    this.pending = new Map();
    this._closed = false;
    this._pooled = Boolean(options.pooled);
    this._poolKeys = new Set();
    this._refCount = 0;
    this._idleTimer = null;
    this._idleTtlMs = typeof options.idleTtlMs === 'number' ? options.idleTtlMs : DEFAULT_IDLE_TTL_MS;
    this._dialogEnabled = false;
    this._evalCount = 0;
    this._readyResolved = false;
    this._readyResolve = null;
    this._readyReject = null;

    const connectTimeoutMs = typeof options.connectTimeoutMs === 'number'
      ? options.connectTimeoutMs
      : lifecycle.getHttpTimeoutMs();
    let connectTimer = null;

    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = () => {
        if (!this._readyResolved) {
          this._readyResolved = true;
          if (connectTimer) clearTimeout(connectTimer);
          resolve();
        }
      };
      this._readyReject = (err) => {
        if (!this._readyResolved) {
          this._readyResolved = true;
          if (connectTimer) clearTimeout(connectTimer);
          reject(err);
        }
      };

      if (connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          if (!this._readyResolved) {
            const timeoutErr = new Error(`CDPClient connection timed out after ${connectTimeoutMs}ms`);
            this.forceClose();
            this._readyReject(timeoutErr);
          }
        }, connectTimeoutMs);
      }

      this.ws.onopen = async () => {
        const dialogTimeoutMs = connectTimeoutMs > 0
          ? Math.min(3000, Math.max(250, Math.floor(connectTimeoutMs / 3)))
          : 3000;
        let dialogTimer = null;
        try {
          await Promise.race([
            this.enableDialogHandling(dialogTimeoutMs).catch(() => {}),
            new Promise((res) => {
              dialogTimer = setTimeout(res, dialogTimeoutMs);
            })
          ]);
        } catch {} finally {
          if (dialogTimer) clearTimeout(dialogTimer);
        }
        this._readyResolve();
      };
      this.ws.onerror = (err) => {
        this._cleanupPoolEntry();
        const errObj = err instanceof Error ? err : new Error(`WebSocket error: ${err.message || err}`);
        for (const [, p] of this.pending.entries()) {
          p.reject(errObj);
        }
        this.pending.clear();
        this._readyReject(errObj);
      };
      this.ws.onclose = () => {
        this._cleanupPoolEntry();
        const closeErr = new Error('WebSocket closed');
        for (const [, p] of this.pending.entries()) {
          p.reject(closeErr);
        }
        this.pending.clear();
        this._readyReject(closeErr);
      };
    });
    this.ready.catch(() => {});

    this.ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data.id && this.pending.has(data.id)) {
          const { resolve, reject } = this.pending.get(data.id);
          this.pending.delete(data.id);
          if (data.error) {
            reject(new Error(`CDP Error (${data.error.code}): ${data.error.message}`));
          } else {
            resolve(data.result);
          }
        } else if (data.method) {
          this.emit(data.method, data.params);
          if (data.method === 'Page.javascriptDialogOpening') {
            console.log(`[CDP] Auto-accepting JavaScript dialog: "${data.params?.message || ''}"`);
            this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
          }
        }
      } catch (err) {
        console.error('[CDP Parse Error]', err);
      }
    };
  }

  _cleanupPoolEntry() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    this._closed = true;
    this._refCount = 0;
    for (const k of this._poolKeys) {
      if (clientPool.get(k) === this) {
        clientPool.delete(k);
      }
    }
    this._poolKeys.clear();
  }

  isOpen() {
    return Boolean(!this._closed && this.ws && this.ws.readyState === 1);
  }

  retain() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    this._refCount++;
    return this;
  }

  release(force = false) {
    if (force || !this._pooled || this._closed) {
      this.forceClose();
      return;
    }
    this._refCount = Math.max(0, this._refCount - 1);
    if (this._refCount === 0) {
      if (this._idleTimer) clearTimeout(this._idleTimer);
      this._idleTimer = setTimeout(() => {
        this._idleTimer = null;
        if (this._refCount === 0) {
          this.forceClose();
        }
      }, this._idleTtlMs);
      if (this._idleTimer && typeof this._idleTimer.unref === 'function') {
        this._idleTimer.unref();
      }
    }
  }

  forceClose() {
    this._cleanupPoolEntry();
    if (this._readyReject) {
      this._readyReject(new Error('CDPClient closed manually'));
    }
    try {
      this.ws.close();
    } catch {}
    for (const [, p] of this.pending.entries()) {
      p.reject(new Error('CDPClient closed manually'));
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = this.msgId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.pending.has(id)) {
            this.pending.delete(id);
            reject(new Error(`CDP method '${method}' timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        }
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evaluate(expr, returnByValue = true) {
    const res = await this.send('Runtime.evaluate', {
      expression: expr,
      objectGroup: EVAL_OBJECT_GROUP,
      returnByValue,
      awaitPromise: true
    });
    this._evalCount++;
    if (!returnByValue && res?.result?.objectId) {
      this.send('Runtime.releaseObject', { objectId: res.result.objectId }, 3000).catch(() => {});
    } else if (this._evalCount % 25 === 0) {
      this.releaseMemory().catch(() => {});
    }
    if (res && res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || 'Runtime.evaluate exception');
    }
    return res && res.result ? res.result.value : null;
  }

  async eval(expr, returnByValue = true) {
    return this.evaluate(expr, returnByValue);
  }

  async releaseMemory() {
    if (!this.isOpen()) return;
    try {
      await this.send('Runtime.releaseObjectGroup', { objectGroup: EVAL_OBJECT_GROUP }, 5000).catch(() => {});
      await this.send('Runtime.discardConsoleEntries', {}, 5000).catch(() => {});
    } catch {}
  }

  async enableDialogHandling(timeoutMs = 5000) {
    if (this._dialogEnabled) return;
    const effectiveTimeout = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
      ? timeoutMs
      : 5000;
    try {
      await this.send('Page.enable', {}, effectiveTimeout);
      await this.send('Runtime.evaluate', {
        expression: 'window.onbeforeunload = null;',
        objectGroup: EVAL_OBJECT_GROUP,
        returnByValue: true
      }, effectiveTimeout);
      this._dialogEnabled = true;
    } catch {}
  }

  async captureScreenshot(filePath = null) {
    try {
      if (!this._dialogEnabled) {
        await this.send('Page.enable').catch(() => {});
      }
      const res = await this.send('Page.captureScreenshot', { format: 'png' });
      if (res && res.data) {
        const buf = Buffer.from(res.data, 'base64');
        res.data = null;
        if (filePath) {
          const dir = path.dirname(filePath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(filePath, buf);
          console.log(`[CDP Screenshot] Đã chụp ảnh màn hình lưu tại: ${filePath}`);
        }
        return buf;
      }
    } catch (e) {
      console.warn('[CDP Screenshot Error]', e.message);
    }
    return null;
  }

  async captureDiagnosticScreenshot(filename = null, dir = null) {
    return await captureDiagnosticScreenshot(filename, dir, this);
  }

  async dismissModals() {
    try {
      return await this.evaluate(`(() => {
        const clicked = [];
        const leaveKeywords = ['Leave', 'Rời khỏi', 'Discard', 'Hủy', 'Xác nhận', 'Thoát', 'Got it', 'Đã hiểu', 'Allow', 'Cho phép', 'Close', 'Đóng', 'Not now', 'Để sau'];
        const btns = Array.from(document.querySelectorAll('button, div[role="button"], [aria-label]'));
        for (const b of btns) {
          const text = (b.innerText || b.getAttribute('aria-label') || '').trim();
          if (leaveKeywords.some(kw => text === kw || text.startsWith(kw))) {
            const isModal = b.closest('[role="dialog"], [role="alertdialog"], .modal, .TUXModal, ytcp-dialog, tp-yt-paper-dialog');
            if (isModal) {
              b.click();
              clicked.push(text);
            }
          }
        }
        return clicked;
      })()`);
    } catch {
      return [];
    }
  }

  async clickMouse(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1
    });
    await sleep(60);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1
    });
    await sleep(60);
  }

  close(force = false) {
    this.release(force);
  }
}

function closeAllClients() {
  for (const client of new Set(clientPool.values())) {
    try {
      client.forceClose();
    } catch {}
  }
  clientPool.clear();
}

function getPoolStats() {
  const unique = new Set(clientPool.values());
  return {
    keys: clientPool.size,
    activeClients: Array.from(unique).filter(c => c.isOpen()).length
  };
}

process.once('exit', () => {
  closeAllClients();
});

const PUBLISH_ROUTE_RULES = Object.freeze([
  {
    platform: 'youtube',
    label: 'YouTube Studio',
    match: (u) => u.hostname === 'studio.youtube.com'
  },
  {
    platform: 'facebook',
    label: 'Meta Business Suite / Facebook Creator',
    match: (u) => (
      u.hostname === 'business.facebook.com' ||
      u.hostname === 'creatorstudio.facebook.com' ||
      (
        (u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com')) &&
        /^\/(?:reels\/create|creator_studio|publishing_tools|composer)(?:\/|$)/i.test(u.pathname)
      )
    )
  },
  {
    platform: 'tiktok',
    label: 'TikTok Studio / Creator Upload',
    match: (u) => (
      u.hostname === 'studio.tiktok.com' ||
      (
        (u.hostname === 'tiktok.com' || u.hostname.endsWith('.tiktok.com')) &&
        /^\/(?:tiktokstudio|creator-center|upload)(?:\/|$)/i.test(u.pathname)
      )
    )
  }
]);

function isPublishRouteUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { matched: false, platform: null, label: null, url: rawUrl || '' };
  }
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { matched: false, platform: null, label: null, url: rawUrl };
    }
    for (const rule of PUBLISH_ROUTE_RULES) {
      if (rule.match(parsed)) {
        return { matched: true, platform: rule.platform, label: rule.label, url: rawUrl };
      }
    }
  } catch {}
  return { matched: false, platform: null, label: null, url: rawUrl };
}

function findPublishRoutesInPages(pages = []) {
  if (!Array.isArray(pages)) return [];
  const matches = [];
  for (const p of pages) {
    if (!p || typeof p !== 'object') continue;
    if (p.type && p.type !== 'page') continue;
    if (!p.url) continue;
    const hit = isPublishRouteUrl(p.url);
    if (hit.matched) {
      matches.push({
        platform: hit.platform,
        label: hit.label,
        url: p.url,
        title: p.title || '',
        id: p.id || ''
      });
    }
  }
  return matches;
}

function normalizeCdpHost(host) {
  const s = (host === undefined || host === null) ? '' : String(host).trim();
  if (!s) return '127.0.0.1';
  const lower = s.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]') {
    return '127.0.0.1';
  }
  return lower;
}

function resolveEffectiveContextConfig(context = 'render', options = {}) {
  const norm = String(context || 'render').trim().toLowerCase();
  if (norm === 'publish') {
    const base = options.publishConfig ? { ...options.publishConfig } : config.getCdpPublishConfig(options);
    if (!options.env && !options.publishConfig && config.CDP_PUBLISH_URL && config.CDP_PUBLISH_URL !== config._INITIAL_CDP_PUBLISH_URL) {
      try {
        const parsed = new URL(config.CDP_PUBLISH_URL);
        base.url = config.CDP_PUBLISH_URL.replace(/\/+$/, '');
        base.host = parsed.hostname;
        if (parsed.port) base.port = parseInt(parsed.port, 10);
      } catch {}
    }
    return base;
  }
  if (norm !== 'render') {
    throw new Error(`Unsupported CDP context "${context}". Expected "render" or "publish".`);
  }
  const base = options.renderConfig ? { ...options.renderConfig } : config.getCdpRenderConfig(options);
  if (!options.env && !options.renderConfig) {
    const overrideUrl = (config.CDP_RENDER_URL && config.CDP_RENDER_URL !== config._INITIAL_CDP_RENDER_URL)
      ? config.CDP_RENDER_URL
      : ((config.CDP_URL && config.CDP_URL !== config._INITIAL_CDP_URL) ? config.CDP_URL : null);
    if (overrideUrl) {
      try {
        const parsed = new URL(overrideUrl);
        base.url = overrideUrl.replace(/\/+$/, '');
        base.host = parsed.hostname;
        if (parsed.port) base.port = parseInt(parsed.port, 10);
      } catch {}
    }
  }
  return base;
}

function resolveCdpUrl(options = {}) {
  if (options && options.cdpUrl) {
    return String(options.cdpUrl).replace(/\/+$/, '');
  }
  const context = (options && options.context) ? options.context : 'render';
  return resolveEffectiveContextConfig(context, options).url;
}

function buildIsolationRemediationHint() {
  return (
    'Configure separate render and publish Chrome CDP contexts in .env (and launch two isolated Chrome instances):\n' +
    '  CDP_RENDER_PORT=9223\n' +
    '  CDP_RENDER_PROFILE=RenderProfile\n' +
    '  CDP_RENDER_USER_DATA_DIR=/path/to/chrome-render-user-data\n' +
    '  CDP_PUBLISH_PORT=9224\n' +
    '  CDP_PUBLISH_PROFILE=PublishProfile\n' +
    '  CDP_PUBLISH_USER_DATA_DIR=/path/to/chrome-publish-user-data'
  );
}

/**
 * Validate static render vs. publish CDP isolation configuration (fail-closed).
 */
function validateCdpIsolationConfig(options = {}) {
  const staticRender = options.renderConfig ? { ...options.renderConfig } : config.getCdpRenderConfig(options);
  const staticPublish = options.publishConfig ? { ...options.publishConfig } : config.getCdpPublishConfig(options);
  const render = resolveEffectiveContextConfig('render', options);
  const publish = resolveEffectiveContextConfig('publish', options);
  const violations = [];

  const staticRenderPortValid = Number.isInteger(staticRender.port) && staticRender.port >= 1 && staticRender.port <= 65535;
  const effectiveRenderPortValid = Number.isInteger(render.port) && render.port >= 1 && render.port <= 65535;
  if (!staticRenderPortValid || !effectiveRenderPortValid) {
    const badPort = !staticRenderPortValid ? staticRender.port : render.port;
    violations.push({
      code: 'CDP_INVALID_RENDER_PORT',
      message: `Invalid render CDP port (${badPort}). Set CDP_RENDER_PORT (or legacy CDP_PORT) to a valid TCP port (1-65535).`
    });
  }

  const staticPublishPortValid = Number.isInteger(staticPublish.port) && staticPublish.port >= 1 && staticPublish.port <= 65535;
  const effectivePublishPortValid = Number.isInteger(publish.port) && publish.port >= 1 && publish.port <= 65535;
  if (!staticPublishPortValid || !effectivePublishPortValid) {
    const badPort = !staticPublishPortValid ? staticPublish.port : publish.port;
    violations.push({
      code: 'CDP_INVALID_PUBLISH_PORT',
      message: `Invalid publish CDP port (${badPort}). Set CDP_PUBLISH_PORT to a valid TCP port (1-65535) distinct from CDP_RENDER_PORT.`
    });
  }

  if (staticRenderPortValid && staticPublishPortValid && staticRender.port === staticPublish.port) {
    violations.push({
      code: 'CDP_SHARED_PORT',
      message: `Render CDP port (${staticRender.port}) and Publish CDP port (${staticPublish.port}) are identical. Publish must use a dedicated CDP port distinct from render.`
    });
  } else if (effectiveRenderPortValid && effectivePublishPortValid && render.port === publish.port) {
    violations.push({
      code: 'CDP_SHARED_PORT',
      message: `Render CDP port (${render.port}) and Publish CDP port (${publish.port}) are identical. Publish must use a dedicated CDP port distinct from render.`
    });
  }

  const normRenderDir = config.normalizeCdpPath(render.userDataDir, options);
  const normPublishDir = config.normalizeCdpPath(publish.userDataDir, options);
  if (normRenderDir && normPublishDir && normRenderDir === normPublishDir) {
    violations.push({
      code: 'CDP_SHARED_USER_DATA_DIR',
      message: `Render and Publish CDP contexts share the same userDataDir ("${render.userDataDir}" vs "${publish.userDataDir}").`
    });
  }

  const normRenderProfile = config.normalizeCdpProfile(render.profile);
  const normPublishProfile = config.normalizeCdpProfile(publish.profile);
  if (normRenderProfile && normPublishProfile && normRenderProfile === normPublishProfile) {
    violations.push({
      code: 'CDP_SHARED_PROFILE',
      message: `Render and Publish CDP contexts share the same profile ("${render.profile}" vs "${publish.profile}").`
    });
  }

  return {
    ok: violations.length === 0,
    render,
    publish,
    staticRender,
    staticPublish,
    violations
  };
}

/**
 * Full render vs. publish CDP isolation preflight:
 * 1. Validates port, normalized profile, and normalized userDataDir isolation.
 * 2. Inspects the live render CDP endpoint target list (when reachable) and fails closed
 *    if any publish route (YouTube Studio, Meta Business Suite / Facebook Creator, TikTok Studio)
 *    is hosted on the render browser.
 */
async function verifyCdpIsolation(options = {}) {
  const staticCheck = validateCdpIsolationConfig(options);
  const violations = [...staticCheck.violations];
  const { render, publish, staticPublish } = staticCheck;
  const probeTimeoutMs = (typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)
    ? options.timeoutMs
    : Math.min(2000, lifecycle.getHttpTimeoutMs());

  let renderEndpointReachable = false;
  let renderPublishRoutes = [];
  let probedRenderUrl = render.url;

  if (options.checkRenderTargets !== false) {
    let pages = null;
    if (typeof options.listRenderPages === 'function') {
      try {
        pages = await options.listRenderPages(render);
        renderEndpointReachable = Array.isArray(pages);
      } catch {
        renderEndpointReachable = false;
      }
    } else {
      const candidateUrls = [];
      if (Number.isInteger(render.port) && render.port >= 1 && render.port <= 65535) {
        candidateUrls.push(render.url);
      }
      if (
        render.portSource === 'default' &&
        normalizeCdpHost(render.host) === '127.0.0.1' &&
        publish.port !== 9222 &&
        staticPublish.port !== 9222
      ) {
        const nativeFallbackUrl = 'http://127.0.0.1:9222';
        if (!candidateUrls.includes(nativeFallbackUrl)) {
          candidateUrls.push(nativeFallbackUrl);
        }
      }

      for (const candidateUrl of candidateUrls) {
        try {
          const candidatePages = await listPages({
            context: 'render',
            cdpUrl: candidateUrl,
            timeoutMs: probeTimeoutMs,
            fetchFn: options.fetchFn
          });
          if (Array.isArray(candidatePages)) {
            pages = candidatePages;
            probedRenderUrl = candidateUrl;
            renderEndpointReachable = true;
            break;
          }
        } catch {}
      }
    }

    if (renderEndpointReachable && Array.isArray(pages)) {
      renderPublishRoutes = findPublishRoutesInPages(pages);
      if (renderPublishRoutes.length > 0) {
        const summary = renderPublishRoutes
          .map(r => `${r.label} (${r.url})`)
          .join('; ');
        violations.push({
          code: 'CDP_RENDER_HOSTS_PUBLISH_ROUTES',
          routes: renderPublishRoutes,
          message: `Render CDP endpoint (${probedRenderUrl}) is hosting publish route(s): ${summary}. Close publish tabs in the render Chrome profile and open them in the isolated publish CDP browser (${publish.url}).`
        });
      }
    }
  }

  const ok = violations.length === 0;
  const message = ok
    ? `CDP isolation verified (render=${render.url}, publish=${publish.url}).`
    : `CDP render/publish isolation preflight failed:\n` +
      violations.map(v => `  - [${v.code}] ${v.message}`).join('\n') +
      `\n\n${buildIsolationRemediationHint()}`;

  return {
    ok,
    render,
    publish,
    violations,
    renderEndpointReachable,
    renderPublishRoutes,
    message
  };
}

/**
 * Assert render vs. publish CDP isolation and throw an actionable fail-closed error on violation.
 */
async function assertCdpPublishIsolation(options = {}) {
  const result = await verifyCdpIsolation(options);
  if (!result.ok) {
    const err = new Error(result.message);
    err.code = 'CDP_ISOLATION_VIOLATION';
    err.violations = result.violations;
    err.isolationResult = result;
    throw err;
  }
  return result;
}

async function listPages(options = {}) {
  const baseUrl = resolveCdpUrl(options);
  const jsonUrl = `${baseUrl}/json/list`;
  const timeoutMs = (typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)
    ? options.timeoutMs
    : lifecycle.getHttpTimeoutMs();
  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : fetch;
  const res = await fetchFn(jsonUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`Failed to list CDP pages from ${baseUrl}: ${res.statusText}`);
  }
  return await res.json();
}

async function getClientForPage(urlPattern, options = {}) {
  const reuse = options.reuse !== false;
  const baseUrl = resolveCdpUrl(options);
  const rawPatternKey = typeof urlPattern === 'string' ? `pattern:${urlPattern}` : `regex:${String(urlPattern)}`;
  const patternKey = `${baseUrl}|${rawPatternKey}`;

  if (reuse && clientPool.has(patternKey)) {
    const cached = clientPool.get(patternKey);
    if (cached && cached.isOpen()) {
      cached.retain();
      return cached;
    }
    clientPool.delete(patternKey);
  }

  // Concurrency guard: deduplicate simultaneous in-flight connection acquisitions (A12)
  if (reuse && inFlightPageClients.has(patternKey)) {
    const inFlightClient = await inFlightPageClients.get(patternKey);
    if (inFlightClient && inFlightClient.isOpen()) {
      inFlightClient.retain();
      return inFlightClient;
    }
  }

  const acquirePromise = (async () => {
    const pages = await listPages({
      context: options.context,
      cdpUrl: baseUrl,
      timeoutMs: options.timeoutMs,
      env: options.env,
      fetchFn: options.fetchFn
    });
    const page = pages.find(p => p.type === 'page' && p.url && matchesPageUrl(p.url, urlPattern));
    if (!page) {
      throw new Error(`No open page found matching pattern: ${urlPattern} (CDP endpoint: ${baseUrl})`);
    }
    if (!page.webSocketDebuggerUrl) {
      throw new Error(`Page found but missing webSocketDebuggerUrl: ${page.url}`);
    }

    const wsKey = `${baseUrl}|ws:${page.webSocketDebuggerUrl}`;
    if (reuse && clientPool.has(wsKey)) {
      const cachedByWs = clientPool.get(wsKey);
      if (cachedByWs && cachedByWs.isOpen()) {
        cachedByWs._poolKeys.add(patternKey);
        clientPool.set(patternKey, cachedByWs);
        cachedByWs.retain();
        return cachedByWs;
      }
      clientPool.delete(wsKey);
    }

    const client = new CDPClient(page.webSocketDebuggerUrl, {
      pooled: reuse,
      idleTtlMs: options.idleTtlMs
    });
    await client.ready;

    if (reuse) {
      client._poolKeys.add(patternKey);
      client._poolKeys.add(wsKey);
      clientPool.set(patternKey, client);
      clientPool.set(wsKey, client);
      client.retain();
    }
    return client;
  })();

  if (reuse) {
    inFlightPageClients.set(patternKey, acquirePromise);
  }

  try {
    return await acquirePromise;
  } finally {
    if (reuse) {
      inFlightPageClients.delete(patternKey);
    }
  }
}

/**
 * Capture visual diagnostic evidence of unexpected modals, errors, or page state.
 * 1. Attempts direct screenshot using active CDPClient instance if available.
 * 2. Falls back to `chrome-devtools-axi screenshot <path>` CLI if CDPClient is offline/busy.
 * Supports CHROME_DEVTOOLS_AXI_SESSION environment variable for isolated sessions.
 *
 * @param {string} [filename] - Custom output filename (default: diagnostic_<timestamp>.png)
 * @param {string} [dir] - Output directory (default: renders/diagnostics)
 * @param {CDPClient} [clientInstance] - Optional active CDPClient
 * @returns {Promise<string|null>} - Absolute path of saved screenshot, or null on failure
 */
async function captureDiagnosticScreenshot(filename = null, dir = null, clientInstance = null) {
  const targetDir = path.resolve(dir || path.join(config.RENDERS_DIR, 'diagnostics'));
  const name = filename || `diagnostic_${Date.now()}.png`;
  const targetFile = path.resolve(targetDir, name);
  if (!config.isPathContained(targetDir, targetFile)) {
    throw new Error(`Unsafe diagnostic screenshot path outside targetDir: ${targetFile}`);
  }
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  // Bounded screenshot retention (SEC-05): limit diagnostic & uploader error screenshots to max 50 files
  const RETENTION_PATTERN = /^(?:diagnostic_.*|.*_error_.*)\.png$/i;
  try {
    const existing = fs.readdirSync(targetDir)
      .filter(f => RETENTION_PATTERN.test(f))
      .map(f => {
        const full = path.join(targetDir, f);
        return { path: full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    if (existing.length >= 50) {
      for (const old of existing.slice(49)) {
        try { fs.unlinkSync(old.path); } catch {}
      }
    }
  } catch {}

  // 1. Direct CDP client capture
  if (clientInstance && typeof clientInstance.send === 'function') {
    try {
      await clientInstance.send('Page.enable').catch(() => {});
      const res = await clientInstance.send('Page.captureScreenshot', { format: 'png' });
      if (res && res.data) {
        const buf = Buffer.from(res.data, 'base64');
        res.data = null;
        fs.writeFileSync(targetFile, buf);
        console.log(`[CDP Diagnostic] Đã lưu ảnh chẩn đoán: ${targetFile}`);
        return targetFile;
      }
    } catch (e) {
      console.warn(`[CDP Diagnostic] Direct CDP captureScreenshot thất bại: ${e.message}. Đang thử chrome-devtools-axi...`);
    }
  }

  // 2. Fallback to chrome-devtools-axi screenshot
  try {
    const session = process.env.CHROME_DEVTOOLS_AXI_SESSION || config.CHROME_DEVTOOLS_AXI_SESSION || null;
    const env = { ...process.env };
    if (session) {
      env.CHROME_DEVTOOLS_AXI_SESSION = session;
    }
    spawnSync('chrome-devtools-axi', ['screenshot', targetFile], {
      encoding: 'utf8',
      env,
      timeout: 12000
    });
    if (fs.existsSync(targetFile) && fs.statSync(targetFile).size > 100) {
      console.log(`[CDP Diagnostic] Đã lưu ảnh chẩn đoán qua chrome-devtools-axi${session ? ` [Session: ${session}]` : ''}: ${targetFile}`);
      return targetFile;
    }
  } catch (err) {
    console.warn(`[CDP Diagnostic] chrome-devtools-axi screenshot thất bại: ${err.message}`);
  }

  return null;
}

module.exports = {
  CDPClient,
  PUBLISH_ROUTE_RULES,
  isPublishRouteUrl,
  findPublishRoutesInPages,
  resolveCdpUrl,
  validateCdpIsolationConfig,
  verifyCdpIsolation,
  assertCdpPublishIsolation,
  listPages,
  getClientForPage,
  closeAllClients,
  getPoolStats,
  captureDiagnosticScreenshot,
  sleep
};

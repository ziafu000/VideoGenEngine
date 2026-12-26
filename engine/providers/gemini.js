'use strict';

/**
 * engine/providers/gemini.js: Official Zero-Dependency Headless Gemini API Adapter
 * (Node.js 20+ native fetch — Interactions API + resumable Files API).
 *
 * Supported modalities & current models (PR4):
 *   - Video: `gemini-omni-1.2-flash` via Interactions API (`v1`, `background: true`, `store: true`)
 *            + Files API (T2V, first-frame, first+last-frame, R2V image/video refs, prompt-based
 *            extension up to 30s, video editing, FFmpeg `strip_audio` pre-process, natural-language
 *            media binding, fail-closed regional empty-output detection).
 *   - Image: `gemini-nano-banana-3` (default), `gemini-nano-banana-2.1`, `gemini-3.1-flash-lite-image`
 *            (`v1` default; automatic `v1beta` opt-in for `background`, `image/png`, `8K`,
 *            `image_config.task`, and hard-mask `annotations`; omits `max_output_tokens`).
 *   - LLM:   `gemini-helium` (default), `gemini-4-neon`, `gemini-4-carbon` (`v1`, text + multimodal vision).
 *
 * Security & Headless invariants:
 *   - `requiresBridge: false`, `bridgeTabs: []` — NEVER imports or calls Chrome CDP / `bridge.js`.
 *   - Sends `GEMINI_API_KEY` ONLY via `x-goog-api-key` HTTP header (never in URL query params, logs, or errors).
 *   - Locks default base URL to `https://generativelanguage.googleapis.com`; loopback override allowed
 *     ONLY via explicit injected `options.baseUrl` (never untrusted storyboard URLs) to prevent API-key SSRF.
 *   - Enforces symlink-safe path containment & byte limits on local media and atomic writes (`lifecycle.writeFileAtomically`).
 *   - Non-idempotent paid video-generation POST creation forces `maxRetries: 0` (keeping read-only GET poll/download retries intact).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
const DEFAULT_API_REVISION = '2026-05-20';
const DEFAULT_VIDEO_MODEL = 'gemini-omni-1.2-flash';
const DEFAULT_IMAGE_MODEL = 'gemini-nano-banana-3';
const DEFAULT_LLM_MODEL = 'gemini-helium';

const DEFAULT_TIMEOUT_MS = 600000; // 10 minutes
const MAX_TIMEOUT_MS = 1200000; // 20 minutes
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_POLL_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_FILE_POLL_INTERVAL_MS = 2000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 10000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_MEDIA_BYTES = 250 * 1024 * 1024; // 250 MB
const DEFAULT_MAX_VISION_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB
const MAX_REDIRECT_HOPS = 5;

const ALLOWED_VIDEO_ASPECT_RATIOS = new Set(['16:9', '9:16']);
const ALLOWED_VIDEO_RESOLUTIONS = new Set(['360p', '720p', '1080p', '4k']);
const ALLOWED_VIDEO_TASKS = new Set(['text_to_video', 'image_to_video', 'reference_to_video', 'edit', 'extend']);
const ALLOWED_NB3_THINKING_LEVELS = new Set(['minimal', 'medium', 'high']);
const MAX_REFERENCE_IMAGES = 6;
const MAX_REFERENCE_VIDEOS_STANDARD = 3;
const MAX_REFERENCE_VIDEOS_EXTENDED = 1;
const MAX_LOCAL_SOURCE_VIDEO_SEC = 10.1; // 10s source cap with small container/AAC rounding tolerance

const IMAGE_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
});

const VIDEO_MIME_BY_EXT = Object.freeze({
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
});

const MEDIA_MIME_BY_EXT = Object.freeze({
  ...IMAGE_MIME_BY_EXT,
  ...VIDEO_MIME_BY_EXT
});

function normalizeHost(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function stripIpv6Zone(host) {
  const s = String(host || '');
  return s.includes(':') ? s.split('%')[0] : s;
}

function isLoopbackHost(hostname) {
  const h = stripIpv6Zone(normalizeHost(hostname));
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIP(h) === 4) return h.startsWith('127.');
  if (net.isIP(h) === 6) {
    return h === '::1' || h === '0:0:0:0:0:0:0:1' || /^::ffff:127\./i.test(h);
  }
  return false;
}

function isTrustedGoogleDownloadHost(hostname) {
  const h = normalizeHost(hostname);
  return h === 'generativelanguage.googleapis.com'
    || h.endsWith('.googleapis.com')
    || h.endsWith('.googleusercontent.com');
}

/**
 * Validate Gemini base URL.
 * Default is strictly `https://generativelanguage.googleapis.com`.
 * Loopback overrides (`127.0.0.1`, `localhost`, `::1`) are allowed ONLY when explicitly
 * injected via `options.baseUrl` (for offline/loopback tests) to prevent API-key SSRF.
 */
function validateBaseUrl(rawBaseUrl = null) {
  if (rawBaseUrl === null || rawBaseUrl === undefined || String(rawBaseUrl).trim() === '') {
    return DEFAULT_BASE_URL;
  }

  let parsed;
  try {
    parsed = new URL(String(rawBaseUrl).trim());
  } catch {
    throw helpers.createProviderError(`Invalid Gemini baseUrl: "${rawBaseUrl}"`, {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  if (parsed.username || parsed.password) {
    throw helpers.createProviderError('Gemini baseUrl must not contain embedded credentials.', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  const proto = parsed.protocol.toLowerCase();
  const host = normalizeHost(parsed.hostname);

  if (proto === 'https:' && host === 'generativelanguage.googleapis.com') {
    return parsed.toString().replace(/\/+$/, '');
  }

  if ((proto === 'http:' || proto === 'https:') && isLoopbackHost(host)) {
    return parsed.toString().replace(/\/+$/, '');
  }

  throw helpers.createProviderError(
    `Refusing non-default Gemini baseUrl "${parsed.origin}" (SSRF guard: only ${DEFAULT_BASE_URL} or explicit loopback test endpoints are permitted).`,
    {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    }
  );
}

/**
 * Validate an outbound media/upload URL against the active Gemini base URL origin or trusted Google hosts.
 */
function validateOutboundUrl(rawUrl, baseUrl, { sameOriginOnly = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw helpers.createProviderError(`Invalid Gemini URL: "${rawUrl}"`, {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  if (parsed.username || parsed.password) {
    throw helpers.createProviderError('Gemini URL must not contain embedded credentials.', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  const baseParsed = new URL(baseUrl);
  const sameOrigin = parsed.origin === baseParsed.origin;
  const proto = parsed.protocol.toLowerCase();
  const host = normalizeHost(parsed.hostname);

  if (sameOrigin) {
    return parsed.toString();
  }

  if (sameOriginOnly) {
    throw helpers.createProviderError(
      `Refusing cross-origin Gemini upload URL "${parsed.origin}" (expected "${baseParsed.origin}").`,
      {
        code: 'PROVIDER_SSRF_BLOCKED',
        provider: 'gemini',
        fatal: true,
        retryable: false
      }
    );
  }

  if (proto === 'https:' && isTrustedGoogleDownloadHost(host)) {
    return parsed.toString();
  }

  throw helpers.createProviderError(
    `Refusing untrusted Gemini download URL "${parsed.origin}" (SSRF guard).`,
    {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    }
  );
}

function getGeminiConfig(options = {}) {
  const env = options.env || process.env;
  const rawKey = pickDefined(options.apiKey, env.GEMINI_API_KEY, '');
  const apiKey = String(rawKey || '').trim();
  const baseUrl = validateBaseUrl(options.baseUrl);

  const rawTimeout = pickDefined(options.timeoutMs, env.GEMINI_API_TIMEOUT_MS);
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== undefined && String(rawTimeout).trim() !== '') {
    const parsed = Number(rawTimeout);
    if (Number.isFinite(parsed) && parsed > 0) {
      timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.floor(parsed));
    }
  }

  const rawPollInterval = pickDefined(options.pollIntervalMs, env.GEMINI_API_POLL_INTERVAL_MS);
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  if (rawPollInterval !== undefined && String(rawPollInterval).trim() !== '') {
    const parsed = Number(rawPollInterval);
    if (Number.isFinite(parsed) && parsed >= 1) {
      pollIntervalMs = Math.floor(parsed);
    }
  }

  const rawFilePoll = pickDefined(options.filePollIntervalMs, env.GEMINI_FILE_POLL_INTERVAL_MS);
  const filePollIntervalMs = (rawFilePoll !== undefined && String(rawFilePoll).trim() !== '' && Number.isFinite(Number(rawFilePoll)) && Number(rawFilePoll) >= 1)
    ? Math.floor(Number(rawFilePoll))
    : Math.min(DEFAULT_FILE_POLL_INTERVAL_MS, pollIntervalMs);

  const rawRetries = pickDefined(options.maxRetries, env.GEMINI_API_MAX_RETRIES);
  const maxRetries = (rawRetries !== undefined && String(rawRetries).trim() !== '' && Number.isFinite(Number(rawRetries)) && Number(rawRetries) >= 0)
    ? Math.floor(Number(rawRetries))
    : DEFAULT_MAX_RETRIES;

  const rawMaxMedia = pickDefined(options.maxMediaBytes, env.GEMINI_API_MAX_MEDIA_BYTES);
  const maxMediaBytes = (rawMaxMedia !== undefined && String(rawMaxMedia).trim() !== '' && Number.isFinite(Number(rawMaxMedia)) && Number(rawMaxMedia) > 0)
    ? Math.floor(Number(rawMaxMedia))
    : DEFAULT_MAX_MEDIA_BYTES;

  const rawMaxVision = pickDefined(options.maxVisionImageBytes, env.GEMINI_API_MAX_VISION_BYTES);
  const maxVisionImageBytes = (rawMaxVision !== undefined && String(rawMaxVision).trim() !== '' && Number.isFinite(Number(rawMaxVision)) && Number(rawMaxVision) > 0)
    ? Math.floor(Number(rawMaxVision))
    : DEFAULT_MAX_VISION_IMAGE_BYTES;

  return {
    apiKey,
    baseUrl,
    timeoutMs,
    pollIntervalMs,
    filePollIntervalMs,
    maxRetries,
    maxMediaBytes,
    maxVisionImageBytes
  };
}

function assertApiKey(cfg) {
  if (!cfg || !cfg.apiKey) {
    throw helpers.createProviderError(
      'GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in .env to use the headless gemini provider.',
      {
        code: 'PROVIDER_AUTH_ERROR',
        provider: 'gemini',
        fatal: true,
        retryable: false
      }
    );
  }
  return cfg.apiKey;
}

function buildGeminiHeaders(apiKey, extra = {}) {
  return {
    'Accept': 'application/json',
    'Api-Revision': DEFAULT_API_REVISION,
    'x-goog-api-key': apiKey,
    ...extra
  };
}

function resolveHttpErrorCode(status) {
  if (status === 401 || status === 403) return 'PROVIDER_AUTH_ERROR';
  if (status === 429) return 'PROVIDER_RATE_LIMITED';
  return 'PROVIDER_HTTP_ERROR';
}

function pickDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function isGeminiFileUri(value, baseUrl = DEFAULT_BASE_URL) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(?:(?:v1beta|v1)\/)?files\/[a-zA-Z0-9_-]+$/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    if (!/^\/(?:(?:v1beta|v1)\/)?files\/[a-zA-Z0-9_-]+(?::download)?$/i.test(parsed.pathname)) return false;
    const host = normalizeHost(parsed.hostname);
    if (parsed.protocol === 'https:' && host === 'generativelanguage.googleapis.com') {
      return true;
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHost(host) && baseUrl) {
      try {
        return parsed.origin === new URL(baseUrl).origin;
      } catch {
        return false;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeGeminiFileUri(rawUri, baseUrl = DEFAULT_BASE_URL) {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) return null;
  const bareMatch = trimmed.match(/^(?:(v1beta|v1)\/)?files\/([a-zA-Z0-9_-]+)$/i);
  if (bareMatch) {
    const ver = (bareMatch[1] || 'v1beta').toLowerCase();
    return `${baseUrl}/${ver}/files/${bareMatch[2]}`;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw helpers.createProviderError(`Invalid Gemini File URI: "${trimmed}"`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }
  if (parsed.username || parsed.password) {
    throw helpers.createProviderError('Gemini File URI must not contain embedded credentials.', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }
  parsed.pathname = parsed.pathname.replace(/:download$/i, '');
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function normalizeGeminiFileName(rawName) {
  const trimmed = String(rawName || '').trim().replace(/^\/+/, '');
  if (!trimmed) return null;
  const filesMatch = trimmed.match(/^(?:(?:v1beta|v1)\/)?files\/([a-zA-Z0-9_-]+)(?::download)?$/i);
  if (filesMatch) {
    return `files/${filesMatch[1]}`;
  }
  if (/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    return `files/${trimmed}`;
  }
  return null;
}

function detectMimeType(filePath, expectedKind = null) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (expectedKind === 'image') return IMAGE_MIME_BY_EXT[ext] || null;
  if (expectedKind === 'video') return VIDEO_MIME_BY_EXT[ext] || null;
  return MEDIA_MIME_BY_EXT[ext] || null;
}

/**
 * Resolve and validate a local media file with symlink-safe path containment and extension/size guards.
 */
function resolveSafeLocalMediaFile(rawPath, options = {}) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw helpers.createProviderError('Invalid local media file path.', {
      code: 'PROVIDER_PATH_REJECTED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  const expectedKind = options.kind || null; // 'image' | 'video' | null
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isWinDrive && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw helpers.createProviderError(
      `Refusing untrusted remote ${expectedKind || 'media'} URL for Gemini input ("${trimmed.split('?')[0]}"). Provide a local file path or trusted Gemini File URI.`,
      {
        code: 'PROVIDER_SSRF_BLOCKED',
        provider: 'gemini',
        fatal: true,
        retryable: false
      }
    );
  }

  const maxBytes = (typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0)
    ? options.maxBytes
    : DEFAULT_MAX_MEDIA_BYTES;

  const sbDir = options.sbDir || (options.sbPath ? path.dirname(path.resolve(options.sbPath)) : null);
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : config.PROJECT_DIR;
  const rawRoots = Array.isArray(options.allowedRoots) && options.allowedRoots.length > 0
    ? options.allowedRoots
    : [config.PROJECT_DIR, os.tmpdir(), ...(sbDir ? [sbDir] : [])];

  const resolvedRoots = Array.from(new Set(
    rawRoots.filter(r => typeof r === 'string' && r.trim()).map(r => path.resolve(r))
  ));
  const realRoots = resolvedRoots.map(r => {
    try {
      return fs.existsSync(r) ? fs.realpathSync(r) : r;
    } catch {
      return r;
    }
  });

  let absPath;
  if (path.isAbsolute(trimmed)) {
    absPath = path.resolve(trimmed);
  } else {
    const fromSb = sbDir ? path.resolve(sbDir, trimmed) : null;
    const fromBase = path.resolve(baseDir, trimmed);
    if (fromSb && fs.existsSync(fromSb)) {
      absPath = fromSb;
    } else {
      absPath = fromBase;
    }
  }

  const logicalAllowed = resolvedRoots.some(root => config.isPathContained(root, absPath))
    || realRoots.some(root => config.isPathContained(root, absPath));
  if (!logicalAllowed) {
    throw helpers.createProviderError(`Refusing local media file outside allowed directories: "${trimmed}"`, {
      code: 'PROVIDER_PATH_REJECTED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  let realPath;
  try {
    realPath = fs.realpathSync(absPath);
  } catch (err) {
    throw helpers.createProviderError(`Local media file not found or inaccessible: "${trimmed}"`, {
      code: 'PROVIDER_FILE_NOT_FOUND',
      provider: 'gemini',
      fatal: false,
      retryable: false,
      cause: err
    });
  }

  const realAllowed = realRoots.some(root => config.isPathContained(root, realPath));
  if (!realAllowed) {
    throw helpers.createProviderError(`Refusing symlink escaping allowed directories: "${trimmed}"`, {
      code: 'PROVIDER_PATH_REJECTED',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw helpers.createProviderError(`Media path is not a regular file: "${trimmed}"`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  if (stat.size <= 0) {
    throw helpers.createProviderError(`Local media file is empty: "${path.basename(realPath)}"`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'gemini',
      fatal: true,
      retryable: false
    });
  }

  if (stat.size > maxBytes) {
    throw helpers.createProviderError(
      `Local media file exceeds size limit (${stat.size} > ${maxBytes} bytes): "${path.basename(realPath)}"`,
      {
        code: 'PROVIDER_MEDIA_TOO_LARGE',
        provider: 'gemini',
        fatal: false,
        retryable: false
      }
    );
  }

  const mimeType = detectMimeType(realPath, expectedKind);
  if (!mimeType) {
    const ext = path.extname(realPath).toLowerCase() || 'none';
    throw helpers.createProviderError(
      `Unsupported ${expectedKind || 'media'} file extension ("${ext}"): "${path.basename(realPath)}"`,
      {
        code: 'PROVIDER_INVALID_INPUT',
        provider: 'gemini',
        fatal: true,
        retryable: false
      }
    );
  }

  return {
    absPath,
    realPath,
    size: stat.size,
    mimeType,
    displayName: path.basename(realPath)
  };
}

function isApiKeyAllowedOrigin(targetUrl, baseUrl) {
  try {
    const targetOrigin = new URL(targetUrl).origin;
    const baseOrigin = new URL(baseUrl).origin;
    return targetOrigin === baseOrigin || targetOrigin === DEFAULT_BASE_URL;
  } catch {
    return false;
  }
}

async function fetchWithValidatedRedirects(initialUrl, {
  method = 'GET',
  headers = {},
  body = undefined,
  signal = undefined,
  baseUrl,
  sameOriginOnly = false,
  maxRedirects = MAX_REDIRECT_HOPS,
  fetchFn = globalThis.fetch
} = {}) {
  let currentUrl = validateOutboundUrl(initialUrl, baseUrl, { sameOriginOnly });
  let currentMethod = method;
  let currentBody = body;
  const currentHeaders = { ...headers };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const reqHeaders = { ...currentHeaders };
    if (!isApiKeyAllowedOrigin(currentUrl, baseUrl)) {
      for (const k of Object.keys(reqHeaders)) {
        if (k.toLowerCase() === 'x-goog-api-key' || k.toLowerCase() === 'authorization') {
          delete reqHeaders[k];
        }
      }
    }

    const res = await fetchFn(currentUrl, {
      method: currentMethod,
      headers: reqHeaders,
      body: currentBody,
      redirect: 'manual',
      signal
    });

    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return res;
    }

    const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    if (!location) return res;

    if (hop === maxRedirects) {
      throw helpers.createProviderError(`Too many redirects (> ${maxRedirects}) from Gemini endpoint.`, {
        code: 'PROVIDER_TOO_MANY_REDIRECTS',
        provider: 'gemini',
        fatal: false,
        retryable: false
      });
    }

    const nextUrl = new URL(location, currentUrl).toString();
    currentUrl = validateOutboundUrl(nextUrl, baseUrl, { sameOriginOnly });

    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      for (const k of Object.keys(currentHeaders)) {
        if (k.toLowerCase() === 'content-type') delete currentHeaders[k];
      }
    }
  }

  throw helpers.createProviderError(`Too many redirects (> ${maxRedirects}) from Gemini endpoint.`, {
    code: 'PROVIDER_TOO_MANY_REDIRECTS',
    provider: 'gemini',
    fatal: false,
    retryable: false
  });
}

function createGeminiAbortError(message, { cause = undefined, apiKey = '' } = {}) {
  const err = helpers.createProviderError(message, {
    code: 'ABORT_ERR',
    provider: 'gemini',
    retryable: false,
    fatal: false,
    cause,
    apiKey
  });
  err.name = 'AbortError';
  return err;
}

function createDeadlineAbortContext(deadline, callerSignal, timeoutMsg, abortMsg, apiKey) {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw helpers.createProviderError(timeoutMsg, {
      code: 'PROVIDER_TIMEOUT',
      provider: 'gemini',
      retryable: false,
      fatal: false,
      apiKey
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  let onCallerAbort = null;
  if (callerSignal) {
    if (callerSignal.aborted) {
      throw createGeminiAbortError(abortMsg, { cause: callerSignal.reason, apiKey });
    }
    onCallerAbort = () => controller.abort(callerSignal.reason);
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, remainingMs));

  return {
    signal: controller.signal,
    isTimedOut() {
      return timedOut;
    },
    cleanup() {
      clearTimeout(timer);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  };
}

async function geminiJsonRequest(url, {
  method = 'GET',
  headers = {},
  body = undefined,
  cfg,
  deadline,
  perRequestTimeoutMs = null,
  maxRetries = undefined,
  sameOriginOnly = true,
  options = {}
} = {}) {
  const effectiveDeadline = Number.isFinite(deadline) ? deadline : (Date.now() + cfg.timeoutMs);
  const effectiveMaxRetries = (typeof maxRetries === 'number' && Number.isFinite(maxRetries) && maxRetries >= 0)
    ? Math.floor(maxRetries)
    : cfg.maxRetries;
  const timeoutMsg = `Gemini request timeout after ${cfg.timeoutMs}ms`;
  const deadlineCtx = createDeadlineAbortContext(
    effectiveDeadline,
    options.signal,
    timeoutMsg,
    'Gemini request aborted by caller',
    cfg.apiKey
  );

  let requestBody;
  if (body !== undefined) {
    if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
      requestBody = body;
    } else {
      requestBody = JSON.stringify(body);
    }
  }

  try {
    const res = await helpers.fetchWithRetry(
      url,
      {
        method,
        headers,
        body: requestBody,
        signal: deadlineCtx.signal
      },
      {
        maxRetries: effectiveMaxRetries,
        timeoutMs: cfg.timeoutMs,
        deadline: effectiveDeadline,
        perRequestTimeoutMs: perRequestTimeoutMs || Math.min(cfg.timeoutMs, 120000),
        baseDelayMs: options.retryBaseDelayMs,
        provider: 'gemini',
        apiKey: cfg.apiKey,
        sleepFn: options.sleepFn,
        rng: options.rng,
        fetchFn: (targetUrl, reqInit) => fetchWithValidatedRedirects(targetUrl, {
          method: reqInit.method,
          headers: reqInit.headers,
          body: reqInit.body,
          signal: reqInit.signal,
          baseUrl: cfg.baseUrl,
          sameOriginOnly,
          fetchFn: options.fetchFn || globalThis.fetch
        })
      }
    );

    const rawText = await res.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {}
    }

    if (!res.ok) {
      const errDetail = (parsed && (parsed.error?.message || parsed.error || parsed.message)) || rawText.slice(0, 300) || res.statusText;
      const detailStr = typeof errDetail === 'string' ? errDetail : JSON.stringify(errDetail);
      const isAuthErr = res.status === 401 || res.status === 403;
      throw helpers.createProviderError(`Gemini HTTP ${res.status}: ${detailStr}`, {
        code: resolveHttpErrorCode(res.status),
        status: res.status,
        provider: 'gemini',
        fatal: isAuthErr,
        retryable: helpers.isRetryableHttpStatus(res.status),
        apiKey: cfg.apiKey
      });
    }

    if (parsed === null && rawText.trim().length > 0) {
      throw helpers.createProviderError(`Gemini returned invalid JSON from ${url.split('?')[0]}`, {
        code: 'PROVIDER_INVALID_JSON',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        apiKey: cfg.apiKey
      });
    }

    return { data: parsed || {}, headers: res.headers, status: res.status };
  } catch (err) {
    if (options.signal && options.signal.aborted) {
      throw createGeminiAbortError(
        err && err.message ? err.message : 'Gemini request aborted by caller',
        { cause: err, apiKey: cfg.apiKey }
      );
    }
    if (deadlineCtx.isTimedOut() || (err && (err.code === 'PROVIDER_TIMEOUT' || err.name === 'AbortError'))) {
      throw helpers.createProviderError(timeoutMsg, {
        code: 'PROVIDER_TIMEOUT',
        provider: 'gemini',
        retryable: false,
        fatal: false,
        cause: err,
        apiKey: cfg.apiKey
      });
    }
    throw err;
  } finally {
    deadlineCtx.cleanup();
  }
}

/**
 * Strip audio stream from a local source video into a temporary file using FFmpeg (`-c:v copy -an`).
 * Caller MUST clean up `tempDir` in a `finally` block.
 */
function stripAudioToTempFile(localFilePath) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gemini-strip-'));
  lifecycle.registerTempDir(tempDir);
  const ext = path.extname(localFilePath) || '.mp4';
  const strippedPath = path.join(tempDir, `stripped${ext}`);
  try {
    lifecycle.runExecFileSync(
      'ffmpeg',
      ['-nostdin', '-y', '-i', config.toWinPath(localFilePath), '-c:v', 'copy', '-an', config.toWinPath(strippedPath)],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutKind: 'ffmpeg'
      }
    );
    if (!fs.existsSync(strippedPath) || fs.statSync(strippedPath).size === 0) {
      throw new Error('FFmpeg produced an empty stripped video file.');
    }
    return { tempDir, strippedPath };
  } catch (err) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    lifecycle.unregisterTempDir(tempDir);
    const stderr = err && err.stderr ? String(err.stderr).slice(-300) : '';
    throw helpers.createProviderError(
      `FFmpeg failed to strip audio from "${path.basename(localFilePath)}": ${err && err.message ? err.message : String(err)}${stderr ? ` (${stderr})` : ''}`,
      {
        code: 'GEMINI_STRIP_AUDIO_FAILED',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        cause: err
      }
    );
  }
}

/**
 * Upload a local file to Gemini Files API via resumable upload and poll until `ACTIVE`.
 */
async function uploadGeminiFile(filePath, options = {}) {
  const cfg = getGeminiConfig(options);
  assertApiKey(cfg);
  const deadline = Number.isFinite(options.deadline) ? options.deadline : (Date.now() + cfg.timeoutMs);

  const localInfo = resolveSafeLocalMediaFile(filePath, {
    kind: options.kind || null,
    maxBytes: cfg.maxMediaBytes,
    sbPath: options.sbPath,
    sbDir: options.sbDir,
    baseDir: options.baseDir,
    allowedRoots: options.allowedRoots
  });

  let uploadPath = localInfo.realPath;
  let uploadSize = localInfo.size;
  let uploadMime = options.mimeType || localInfo.mimeType;
  let tempStripDir = null;

  try {
    if (options.stripAudio) {
      if (!uploadMime.startsWith('video/')) {
        throw helpers.createProviderError('strip_audio can only be applied to video files.', {
          code: 'PROVIDER_INVALID_INPUT',
          provider: 'gemini',
          fatal: true,
          retryable: false
        });
      }
      const stripped = stripAudioToTempFile(localInfo.realPath);
      tempStripDir = stripped.tempDir;
      uploadPath = stripped.strippedPath;
      uploadSize = fs.statSync(uploadPath).size;
    }

    const startUrl = `${cfg.baseUrl}/upload/v1beta/files`;
    const displayName = options.displayName || localInfo.displayName;
    const startTimeoutMsg = `Gemini Files API upload timeout after ${cfg.timeoutMs}ms`;
    const startDeadlineCtx = createDeadlineAbortContext(
      deadline,
      options.signal,
      startTimeoutMsg,
      'Gemini Files API upload aborted by caller',
      cfg.apiKey
    );

    let uploadUrlHeader = null;
    try {
      const startRes = await helpers.fetchWithRetry(
        startUrl,
        {
          method: 'POST',
          headers: buildGeminiHeaders(cfg.apiKey, {
            'Content-Type': 'application/json',
            'X-Goog-Upload-Protocol': 'resumable',
            'X-Goog-Upload-Command': 'start',
            'X-Goog-Upload-Header-Content-Length': String(uploadSize),
            'X-Goog-Upload-Header-Content-Type': uploadMime
          }),
          body: JSON.stringify({ file: { display_name: displayName } }),
          signal: startDeadlineCtx.signal
        },
        {
          maxRetries: cfg.maxRetries,
          timeoutMs: cfg.timeoutMs,
          deadline,
          perRequestTimeoutMs: Math.min(cfg.timeoutMs, 60000),
          baseDelayMs: options.retryBaseDelayMs,
          provider: 'gemini',
          apiKey: cfg.apiKey,
          sleepFn: options.sleepFn,
          rng: options.rng,
          fetchFn: (targetUrl, reqInit) => fetchWithValidatedRedirects(targetUrl, {
            method: reqInit.method,
            headers: reqInit.headers,
            body: reqInit.body,
            signal: reqInit.signal,
            baseUrl: cfg.baseUrl,
            sameOriginOnly: true,
            fetchFn: options.fetchFn || globalThis.fetch
          })
        }
      );

      if (!startRes.ok) {
        let errText = '';
        try {
          errText = await startRes.text();
        } catch (readErr) {
          if ((options.signal && options.signal.aborted) || startDeadlineCtx.isTimedOut()) {
            throw readErr;
          }
        }
        const isAuthErr = startRes.status === 401 || startRes.status === 403;
        throw helpers.createProviderError(
          `Gemini Files API resumable start failed (HTTP ${startRes.status}): ${errText.slice(0, 300)}`,
          {
            code: resolveHttpErrorCode(startRes.status),
            status: startRes.status,
            provider: 'gemini',
            fatal: isAuthErr,
            retryable: helpers.isRetryableHttpStatus(startRes.status),
            apiKey: cfg.apiKey
          }
        );
      }

      uploadUrlHeader = startRes.headers && typeof startRes.headers.get === 'function'
        ? startRes.headers.get('x-goog-upload-url')
        : null;
      if (startRes.body && typeof startRes.body.cancel === 'function') {
        await startRes.body.cancel().catch(() => {});
      }
    } catch (err) {
      if (options.signal && options.signal.aborted) {
        throw createGeminiAbortError(
          err && err.message ? err.message : 'Gemini Files API upload aborted by caller',
          { cause: err, apiKey: cfg.apiKey }
        );
      }
      if (startDeadlineCtx.isTimedOut() || (err && (err.code === 'PROVIDER_TIMEOUT' || err.name === 'AbortError'))) {
        throw helpers.createProviderError(startTimeoutMsg, {
          code: 'PROVIDER_TIMEOUT',
          provider: 'gemini',
          retryable: false,
          fatal: false,
          cause: err,
          apiKey: cfg.apiKey
        });
      }
      throw err;
    } finally {
      startDeadlineCtx.cleanup();
    }
    if (!uploadUrlHeader) {
      throw helpers.createProviderError('Gemini Files API start response missing x-goog-upload-url header.', {
        code: 'PROVIDER_INVALID_RESPONSE',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        apiKey: cfg.apiKey
      });
    }

    const validatedUploadUrl = validateOutboundUrl(uploadUrlHeader, cfg.baseUrl, { sameOriginOnly: true });
    const fileBytes = fs.readFileSync(uploadPath);

    const finalizeRes = await geminiJsonRequest(validatedUploadUrl, {
      method: 'POST',
      headers: buildGeminiHeaders(cfg.apiKey, {
        'Content-Type': uploadMime,
        'Content-Length': String(fileBytes.length),
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize'
      }),
      body: fileBytes,
      cfg,
      deadline,
      perRequestTimeoutMs: Math.min(cfg.timeoutMs, 300000),
      sameOriginOnly: true,
      options
    });

    const meta = (finalizeRes.data && finalizeRes.data.file) ? finalizeRes.data.file : finalizeRes.data;
    if (!meta || !meta.name) {
      throw helpers.createProviderError('Gemini Files API upload response missing file metadata/name.', {
        code: 'PROVIDER_INVALID_RESPONSE',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        apiKey: cfg.apiKey
      });
    }

    const normalizedName = normalizeGeminiFileName(meta.name);
    if (!normalizedName) {
      throw helpers.createProviderError(`Invalid Gemini file resource name: "${meta.name}"`, {
        code: 'PROVIDER_INVALID_RESPONSE',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        apiKey: cfg.apiKey
      });
    }

    let currentMeta = meta;
    let currentState = String(currentMeta.state || 'ACTIVE').toUpperCase();
    if (currentState === 'FAILED') {
      throw helpers.createProviderError(
        `Gemini file processing failed for "${normalizedName}" (state=FAILED).`,
        {
          code: 'GEMINI_FILE_PROCESSING_FAILED',
          provider: 'gemini',
          fatal: false,
          retryable: false,
          apiKey: cfg.apiKey
        }
      );
    }

    if (currentState !== 'ACTIVE') {
      currentMeta = await pollGeminiFileActive(normalizedName, {
        ...options,
        cfg,
        deadline
      });
    }

    const finalUri = normalizeGeminiFileUri(currentMeta.uri || normalizedName, cfg.baseUrl);
    const finalMime = currentMeta.mimeType || currentMeta.mime_type || uploadMime;
    return {
      name: normalizedName,
      uri: finalUri,
      mimeType: finalMime,
      state: 'ACTIVE',
      strippedAudio: Boolean(options.stripAudio)
    };
  } finally {
    if (tempStripDir) {
      try { fs.rmSync(tempStripDir, { recursive: true, force: true }); } catch {}
      lifecycle.unregisterTempDir(tempStripDir);
    }
  }
}

async function pollGeminiFileActive(fileName, options = {}) {
  const cfg = options.cfg || getGeminiConfig(options);
  assertApiKey(cfg);
  const normalizedName = normalizeGeminiFileName(fileName);
  if (!normalizedName) {
    throw helpers.createProviderError(`Invalid Gemini file name: "${fileName}"`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'gemini',
      fatal: true,
      retryable: false,
      apiKey: cfg.apiKey
    });
  }

  const deadline = Number.isFinite(options.deadline) ? options.deadline : (Date.now() + cfg.timeoutMs);
  const pollUrl = `${cfg.baseUrl}/v1beta/${normalizedName}`;
  let intervalMs = cfg.filePollIntervalMs;
  const maxIntervalMs = Math.max(cfg.filePollIntervalMs * 4, 15000);

  while (Date.now() < deadline) {
    const remainingBeforeSleep = deadline - Date.now();
    if (remainingBeforeSleep <= 0) break;
    await helpers.sleepWithAbort(Math.min(intervalMs, remainingBeforeSleep), options.signal, options.sleepFn);

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;

    const perPollTimeout = Math.max(1, Math.min(DEFAULT_POLL_REQUEST_TIMEOUT_MS, remainingMs));
    const { data } = await geminiJsonRequest(pollUrl, {
      method: 'GET',
      headers: buildGeminiHeaders(cfg.apiKey),
      cfg,
      deadline,
      perRequestTimeoutMs: perPollTimeout,
      sameOriginOnly: true,
      options
    });

    const meta = (data && data.file) ? data.file : data;
    const state = String((meta && meta.state) || '').toUpperCase();
    if (state === 'ACTIVE') {
      return meta;
    }
    if (state === 'FAILED') {
      const errDetail = meta && meta.error ? (meta.error.message || JSON.stringify(meta.error)) : 'FAILED';
      throw helpers.createProviderError(
        `Gemini file processing failed for "${normalizedName}": ${errDetail}`,
        {
          code: 'GEMINI_FILE_PROCESSING_FAILED',
          provider: 'gemini',
          fatal: false,
          retryable: false,
          apiKey: cfg.apiKey
        }
      );
    }

    intervalMs = Math.min(maxIntervalMs, Math.round(intervalMs * 1.25));
  }

  throw helpers.createProviderError(
    `Timeout waiting for Gemini file "${normalizedName}" to become ACTIVE.`,
    {
      code: 'PROVIDER_TIMEOUT',
      provider: 'gemini',
      fatal: false,
      retryable: false,
      apiKey: cfg.apiKey
    }
  );
}

/**
 * Best-effort remote file cleanup (`DELETE /v1beta/{file.name}`). Never throws.
 */
async function deleteGeminiFile(fileName, options = {}) {
  const normalizedName = normalizeGeminiFileName(fileName);
  if (!normalizedName) return false;
  let deadlineCtx = null;
  try {
    const cfg = options.cfg || getGeminiConfig(options);
    if (!cfg.apiKey) return false;
    const deleteUrl = `${cfg.baseUrl}/v1beta/${normalizedName}`;
    const deleteDeadline = Date.now() + DEFAULT_CLEANUP_TIMEOUT_MS;
    deadlineCtx = createDeadlineAbortContext(
      deleteDeadline,
      options.signal,
      `Gemini file delete timeout after ${DEFAULT_CLEANUP_TIMEOUT_MS}ms`,
      'Gemini file delete aborted by caller',
      cfg.apiKey
    );
    const res = await helpers.fetchWithRetry(
      deleteUrl,
      {
        method: 'DELETE',
        headers: buildGeminiHeaders(cfg.apiKey),
        signal: deadlineCtx.signal
      },
      {
        maxRetries: 0,
        timeoutMs: DEFAULT_CLEANUP_TIMEOUT_MS,
        deadline: deleteDeadline,
        provider: 'gemini',
        apiKey: cfg.apiKey,
        fetchFn: (targetUrl, reqInit) => fetchWithValidatedRedirects(targetUrl, {
          method: reqInit.method,
          headers: reqInit.headers,
          signal: reqInit.signal,
          baseUrl: cfg.baseUrl,
          sameOriginOnly: true,
          fetchFn: options.fetchFn || globalThis.fetch
        })
      }
    );
    if (res && res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    return Boolean(res && res.ok);
  } catch {
    return false;
  } finally {
    if (deadlineCtx) deadlineCtx.cleanup();
  }
}

function parseDurationSeconds(rawDuration, defaultVal = 10) {
  if (rawDuration === null || rawDuration === undefined || rawDuration === '') {
    return defaultVal;
  }
  let val = rawDuration;
  if (typeof val === 'string') {
    val = val.trim().toLowerCase();
    if (val.endsWith('s')) val = val.slice(0, -1);
    val = Number(val);
  }
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val)) {
    throw helpers.createProviderError(
      `Invalid Gemini video duration "${rawDuration}": must be an integer between 3 and 15 seconds.`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }
  if (val < 3 || val > 15) {
    throw helpers.createProviderError(
      `Gemini Omni 1.2 Flash video duration must be between 3 and 15 seconds (got ${val}s).`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }
  return val;
}

function normalizeVideoResolution(rawResolution, defaultVal = '720p') {
  if (rawResolution === null || rawResolution === undefined || String(rawResolution).trim() === '') {
    return defaultVal;
  }
  const norm = String(rawResolution).trim().toLowerCase();
  if (!ALLOWED_VIDEO_RESOLUTIONS.has(norm)) {
    throw helpers.createProviderError(
      `Unsupported Gemini video resolution "${rawResolution}". Allowed: 360p, 720p, 1080p, 4k.`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }
  return norm;
}

function normalizeVideoAspectRatio(rawRatio, defaultVal = '16:9') {
  const norm = String(rawRatio || defaultVal).trim();
  if (!ALLOWED_VIDEO_ASPECT_RATIOS.has(norm)) {
    throw helpers.createProviderError(
      `Unsupported Gemini Omni 1.2 Flash aspect_ratio "${norm}". Supported: 16:9 or 9:16.`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }
  return norm;
}

function extractRefString(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const t = entry.trim();
    return t || null;
  }
  if (typeof entry === 'object') {
    const val = entry.path || entry.uri || entry.url || '';
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }
  return null;
}

function collectVideoInputs(options = {}) {
  const shot = (options.shot && typeof options.shot === 'object') ? options.shot : {};

  const firstFrame = extractRefString(pickDefined(options.firstFrame, options.first_frame, shot.first_frame));
  const lastFrame = extractRefString(pickDefined(options.lastFrame, options.last_frame, shot.last_frame));
  const extendFrom = extractRefString(pickDefined(options.extendFrom, options.extend_from, shot.extend_from));
  const editVideo = extractRefString(pickDefined(options.sourceVideo, options.video, shot.source_video, shot.video));
  const rawPrevId = pickDefined(options.previousInteractionId, options.previous_interaction_id, shot.previous_interaction_id);
  const previousInteractionId = (typeof rawPrevId === 'string' && rawPrevId.trim()) ? rawPrevId.trim() : null;
  const stripAudio = Boolean(pickDefined(options.stripAudio, options.strip_audio, shot.strip_audio));
  const rawTask = pickDefined(options.task, shot.video_task);
  const explicitTask = (typeof rawTask === 'string' && rawTask.trim()) ? rawTask.trim().toLowerCase() : null;

  const refImages = [];
  const refVideos = [];
  const ingredients = Array.isArray(options.ingredients) ? options.ingredients : [];

  for (const ing of ingredients) {
    if (!ing) continue;
    if (typeof ing === 'string') {
      throw helpers.createProviderError(
        `Gemini provider does not support Google Flow @Character library chips ("${ing}"). Provide local image/video paths or Gemini File URIs.`,
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
    const ingType = String(ing.type || '').trim().toLowerCase();
    const refVal = extractRefString(ing);
    if (ingType === 'character') {
      if (!refVal) {
        throw helpers.createProviderError(
          `Gemini provider does not support Google Flow @Character chip "${ing.name || 'character'}" without a local image path.`,
          { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
        );
      }
      refImages.push(refVal);
    } else if (ingType === 'image') {
      if (!refVal) {
        throw helpers.createProviderError('Gemini image ingredient must specify a local path or File API URI.', {
          code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
        });
      }
      refImages.push(refVal);
    } else if (ingType === 'video') {
      if (!refVal) {
        throw helpers.createProviderError('Gemini video ingredient must specify a local path or File API URI.', {
          code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
        });
      }
      refVideos.push(refVal);
    } else {
      throw helpers.createProviderError(`Unsupported Gemini ingredient type: "${ing.type}"`, {
        code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
      });
    }
  }

  const extraImages = options.referenceImages || options.images || [];
  for (const img of (Array.isArray(extraImages) ? extraImages : [extraImages])) {
    const val = extractRefString(img);
    if (val) refImages.push(val);
  }

  const extraVideos = options.referenceVideos || [];
  for (const vid of (Array.isArray(extraVideos) ? extraVideos : [extraVideos])) {
    const val = extractRefString(vid);
    if (val) refVideos.push(val);
  }

  return {
    firstFrame,
    lastFrame,
    extendFrom,
    editVideo,
    previousInteractionId,
    stripAudio,
    explicitTask,
    refImages,
    refVideos
  };
}

/**
 * Strict fail-fast pre-flight contract validation for Gemini Omni 1.2 Flash video requests.
 * Runs BEFORE uploading files or calling the Interactions API.
 */
function validateVideoContract(options = {}) {
  const shot = (options.shot && typeof options.shot === 'object') ? options.shot : {};
  const ratio = normalizeVideoAspectRatio(options.ratio || shot.aspect_ratio || shot.ratio || '16:9');
  const resolution = normalizeVideoResolution(options.resolution || shot.resolution || '720p');
  const rawDur = pickDefined(
    options.clipDuration,
    options.durationSeconds,
    options.duration,
    shot.duration_seconds,
    shot.duration_sec,
    shot.duration
  );
  const durationSeconds = parseDurationSeconds(rawDur, 10);
  const activeBaseUrl = validateBaseUrl(options.baseUrl);

  const inputs = collectVideoInputs(options);
  const {
    firstFrame,
    lastFrame,
    extendFrom,
    editVideo,
    previousInteractionId,
    stripAudio,
    explicitTask,
    refImages,
    refVideos
  } = inputs;

  if (explicitTask && !ALLOWED_VIDEO_TASKS.has(explicitTask)) {
    throw helpers.createProviderError(
      `Unsupported Gemini video_config.task "${explicitTask}". Allowed: ${Array.from(ALLOWED_VIDEO_TASKS).join(', ')}.`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }

  // 1. last_frame requires first_frame and caps duration to 3-10s
  if (lastFrame && !firstFrame) {
    throw helpers.createProviderError(
      'Gemini Omni 1.2 Flash requires first_frame whenever last_frame is specified.',
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }
  if (firstFrame && lastFrame && durationSeconds > 10) {
    throw helpers.createProviderError(
      `First-and-last-frame keyframe transitions support 3-10 seconds maximum (got ${durationSeconds}s).`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }

  // 2. Extension / previous_interaction_id duration cap (3-10s per turn)
  const isExtension = Boolean(extendFrom || previousInteractionId || explicitTask === 'extend');
  const isEdit = Boolean(editVideo || explicitTask === 'edit');
  if (isExtension && durationSeconds > 10) {
    throw helpers.createProviderError(
      `Gemini Omni 1.2 Flash video extensions support 3-10 seconds per turn (got ${durationSeconds}s).`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }

  if (explicitTask === 'extend' && refImages.length > 0) {
    throw helpers.createProviderError(
      'Do not set video_config.task="extend" when combining video extension with reference images; omit task for prompt-based extension.',
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }

  // 3. Reference image cap (max 6 across generation, editing, and prompt-based extension)
  if (refImages.length > MAX_REFERENCE_IMAGES) {
    throw helpers.createProviderError(
      `Gemini Omni 1.2 Flash supports at most ${MAX_REFERENCE_IMAGES} reference images (got ${refImages.length}).`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }

  // 4. Reference videos allowed ONLY for new video generation; max 3 (3-10s), max 1 (11-15s)
  if (refVideos.length > 0) {
    if (isExtension || isEdit) {
      throw helpers.createProviderError(
        'Reference videos are allowed only for new video generation (not video editing or video extension).',
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
    const maxRefVids = durationSeconds >= 11 ? MAX_REFERENCE_VIDEOS_EXTENDED : MAX_REFERENCE_VIDEOS_STANDARD;
    if (refVideos.length > maxRefVids) {
      throw helpers.createProviderError(
        `Gemini Omni 1.2 Flash supports at most ${maxRefVids} reference video(s) for ${durationSeconds}s clips (got ${refVideos.length}).`,
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
  }

  // 5. strip_audio cannot be used on remote File API URIs
  const sourceVideos = [extendFrom, editVideo].filter(Boolean);
  if (stripAudio) {
    if (sourceVideos.length === 0) {
      throw helpers.createProviderError(
        'strip_audio requires a local source video (extend_from or source_video/video).',
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
    for (const src of sourceVideos) {
      if (isGeminiFileUri(src, activeBaseUrl)) {
        throw helpers.createProviderError(
          'strip_audio cannot be applied to a remote Gemini File API URI; provide a local video file.',
          { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
        );
      }
    }
  }

  // 6. Validate local source video duration <= 10s when extend_from or editVideo is local
  for (const src of sourceVideos) {
    if (isGeminiFileUri(src, activeBaseUrl)) continue;
    const localInfo = resolveSafeLocalMediaFile(src, {
      kind: 'video',
      sbPath: options.sbPath,
      sbDir: options.sbDir,
      baseDir: options.baseDir,
      allowedRoots: options.allowedRoots
    });
    const probe = helpers.verifyVideoFileWithFfprobe(localInfo.realPath, { minBytes: 100 });
    if (!probe.valid) {
      throw helpers.createProviderError(
        `Local source video failed ffprobe validation (${probe.reason || 'invalid'}): "${localInfo.displayName}"`,
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
    if (Number.isFinite(probe.duration) && probe.duration > MAX_LOCAL_SOURCE_VIDEO_SEC) {
      throw helpers.createProviderError(
        `Uploaded source video for editing/extension must be <= 10 seconds (got ${probe.duration.toFixed(2)}s for "${localInfo.displayName}").`,
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
  }

  return {
    ratio,
    resolution,
    durationSeconds,
    ...inputs
  };
}

/**
 * Build natural-language prompt binding instructions for uploaded media without any deprecated tags
 * (`<FIRST_FRAME>`, `<LAST_FRAME>`, `<IMAGE_REF_N>`, `<VIDEO_REF_N>`, `[# Sources ...]`).
 */
function buildNaturalLanguageVideoPrompt(prompt, contract) {
  let text = String(prompt || '').trim();
  const lower = text.toLowerCase();

  if (contract.extendFrom) {
    if (!/\b(?:extend|continue|continuation|keep going)\b/i.test(lower)) {
      text = `Extend this video. ${text}`;
    }
  } else if (contract.firstFrame && contract.lastFrame) {
    if (!/\b(?:starting frame|first frame)\b/i.test(lower)) {
      const sameFrame = contract.isLoopFrame !== undefined
        ? Boolean(contract.isLoopFrame)
        : (contract.firstFrame === contract.lastFrame);
      if (sameFrame) {
        text = `${text} Use this image as both the starting frame and the final frame.`;
      } else {
        text = `${text} Use the first image as the starting frame and the second image as the final frame.`;
      }
    }
  } else if (contract.firstFrame) {
    if (!/\b(?:starting frame|first frame)\b/i.test(lower)) {
      text = `${text} Use this image as the starting frame.`;
    }
  }

  return text;
}

function getOutputTokenCount(interaction) {
  if (!interaction || typeof interaction !== 'object') return null;
  const meta = interaction.usage_metadata || interaction.usageMetadata || interaction.usage || null;
  if (!meta || typeof meta !== 'object') return null;
  const val = pickDefined(
    meta.total_output_tokens,
    meta.totalOutputTokens,
    meta.output_tokens,
    meta.candidatesTokenCount
  );
  return (typeof val === 'number' && Number.isFinite(val)) ? val : null;
}

function extractContentPartsFromInteraction(interaction, wantedType) {
  const parts = [];
  if (!interaction || typeof interaction !== 'object') return parts;

  if (Array.isArray(interaction.steps)) {
    for (const step of interaction.steps) {
      if (!step || typeof step !== 'object') continue;
      if (step.type && step.type !== 'model_output') continue;
      const content = Array.isArray(step.content) ? step.content : [];
      for (const item of content) {
        if (item && typeof item === 'object' && (!wantedType || item.type === wantedType)) {
          parts.push(item);
        }
      }
    }
  }

  if (Array.isArray(interaction.outputs)) {
    for (const item of interaction.outputs) {
      if (item && typeof item === 'object' && (!wantedType || item.type === wantedType)) {
        parts.push(item);
      }
    }
  }

  return parts;
}

function extractVideoOutput(interaction) {
  if (!interaction || typeof interaction !== 'object') return null;

  const direct = interaction.output_video || interaction.outputVideo || null;
  if (direct && typeof direct === 'object' && (direct.uri || direct.url || direct.data)) {
    return {
      uri: direct.uri || direct.url || null,
      data: direct.data || null,
      mimeType: direct.mime_type || direct.mimeType || 'video/mp4'
    };
  }

  const videoParts = extractContentPartsFromInteraction(interaction, 'video');
  for (let i = videoParts.length - 1; i >= 0; i--) {
    const p = videoParts[i];
    if (p.uri || p.url || p.data) {
      return {
        uri: p.uri || p.url || null,
        data: p.data || null,
        mimeType: p.mime_type || p.mimeType || 'video/mp4'
      };
    }
  }
  return null;
}

function extractImageOutput(interaction) {
  if (!interaction || typeof interaction !== 'object') return null;

  const direct = interaction.output_image || interaction.outputImage || null;
  if (direct && typeof direct === 'object' && (direct.data || direct.uri || direct.url)) {
    return {
      data: direct.data || null,
      uri: direct.uri || direct.url || null,
      mimeType: direct.mime_type || direct.mimeType || 'image/png'
    };
  }

  const imageParts = extractContentPartsFromInteraction(interaction, 'image');
  for (let i = imageParts.length - 1; i >= 0; i--) {
    const p = imageParts[i];
    if (p.data || p.uri || p.url) {
      return {
        data: p.data || null,
        uri: p.uri || p.url || null,
        mimeType: p.mime_type || p.mimeType || 'image/png'
      };
    }
  }
  return null;
}

function extractTextOutput(interaction) {
  if (!interaction || typeof interaction !== 'object') return '';
  if (typeof interaction.output_text === 'string') return interaction.output_text;
  if (typeof interaction.outputText === 'string') return interaction.outputText;

  if (Array.isArray(interaction.steps)) {
    const trailingTexts = [];
    for (let i = interaction.steps.length - 1; i >= 0; i--) {
      const step = interaction.steps[i];
      if (!step || step.type !== 'model_output') {
        if (trailingTexts.length > 0) break;
        continue;
      }
      const content = Array.isArray(step.content) ? step.content : [];
      const stepTexts = content
        .filter(p => p && p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text);
      if (stepTexts.length > 0) {
        trailingTexts.unshift(stepTexts.join(''));
      }
    }
    if (trailingTexts.length > 0) return trailingTexts.join('');
  }

  const parts = extractContentPartsFromInteraction(interaction, 'text');
  return parts.map(p => (typeof p.text === 'string' ? p.text : '')).join('');
}

function buildDownloadUrlForGeminiUri(rawUri, baseUrl) {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) {
    throw helpers.createProviderError('Gemini media output URI is empty.', {
      code: 'PROVIDER_INVALID_RESPONSE',
      provider: 'gemini',
      fatal: false,
      retryable: false
    });
  }
  const bareMatch = trimmed.match(/^(?:(v1beta|v1)\/)?files\/([a-zA-Z0-9_-]+)(?::download)?$/i);
  if (bareMatch) {
    const ver = (bareMatch[1] || 'v1beta').toLowerCase();
    return `${baseUrl}/${ver}/files/${bareMatch[2]}:download?alt=media`;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw helpers.createProviderError(`Invalid Gemini media output URI: "${trimmed}"`, {
      code: 'PROVIDER_INVALID_RESPONSE',
      provider: 'gemini',
      fatal: false,
      retryable: false
    });
  }
  const pathMatch = parsed.pathname.match(/^\/(?:((?:download\/)?(?:v1beta|v1))\/)?files\/([a-zA-Z0-9_-]+)(?::download)?$/i);
  if (pathMatch) {
    const prefix = (pathMatch[1] || 'v1beta').toLowerCase();
    parsed.pathname = `/${prefix}/files/${pathMatch[2]}:download`;
    if (!parsed.searchParams.has('alt')) {
      parsed.searchParams.set('alt', 'media');
    }
    return parsed.toString();
  }
  return parsed.toString();
}

async function downloadGeminiMediaBuffer(rawUri, { cfg, deadline, options = {} }) {
  const downloadUrl = buildDownloadUrlForGeminiUri(rawUri, cfg.baseUrl);
  const validatedUrl = validateOutboundUrl(downloadUrl, cfg.baseUrl, { sameOriginOnly: false });
  const effectiveDeadline = Number.isFinite(deadline) ? deadline : (Date.now() + cfg.timeoutMs);
  const timeoutMsg = `Gemini media download timeout after ${cfg.timeoutMs}ms`;
  const deadlineCtx = createDeadlineAbortContext(
    effectiveDeadline,
    options.signal,
    timeoutMsg,
    'Gemini media download aborted by caller',
    cfg.apiKey
  );

  const headers = isApiKeyAllowedOrigin(validatedUrl, cfg.baseUrl)
    ? { 'x-goog-api-key': cfg.apiKey }
    : {};

  try {
    const res = await helpers.fetchWithRetry(
      validatedUrl,
      {
        method: 'GET',
        headers,
        signal: deadlineCtx.signal
      },
      {
        maxRetries: cfg.maxRetries,
        timeoutMs: cfg.timeoutMs,
        deadline: effectiveDeadline,
        perRequestTimeoutMs: Math.min(cfg.timeoutMs, 180000),
        baseDelayMs: options.retryBaseDelayMs,
        provider: 'gemini',
        apiKey: cfg.apiKey,
        sleepFn: options.sleepFn,
        rng: options.rng,
        fetchFn: (targetUrl, reqInit) => fetchWithValidatedRedirects(targetUrl, {
          method: reqInit.method,
          headers: reqInit.headers,
          signal: reqInit.signal,
          baseUrl: cfg.baseUrl,
          sameOriginOnly: false,
          fetchFn: options.fetchFn || globalThis.fetch
        })
      }
    );

    if (!res.ok) {
      const isAuthErr = res.status === 401 || res.status === 403;
      throw helpers.createProviderError(`Failed to download Gemini media output (HTTP ${res.status}).`, {
        code: resolveHttpErrorCode(res.status),
        status: res.status,
        provider: 'gemini',
        fatal: isAuthErr,
        retryable: helpers.isRetryableHttpStatus(res.status),
        apiKey: cfg.apiKey
      });
    }

    const contentLength = Number((res.headers && res.headers.get && res.headers.get('content-length')) || 0);
    if (contentLength > cfg.maxMediaBytes) {
      throw helpers.createProviderError(
        `Gemini media output exceeds max byte limit (${contentLength} > ${cfg.maxMediaBytes} bytes).`,
        { code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gemini', fatal: false, retryable: false, apiKey: cfg.apiKey }
      );
    }

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > cfg.maxMediaBytes) {
          await reader.cancel().catch(() => {});
          throw helpers.createProviderError(
            `Gemini media output exceeds max byte limit (${total} > ${cfg.maxMediaBytes} bytes).`,
            { code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gemini', fatal: false, retryable: false, apiKey: cfg.apiKey }
          );
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    }

    const arr = await res.arrayBuffer();
    if (arr.byteLength > cfg.maxMediaBytes) {
      throw helpers.createProviderError(
        `Gemini media output exceeds max byte limit (${arr.byteLength} > ${cfg.maxMediaBytes} bytes).`,
        { code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gemini', fatal: false, retryable: false, apiKey: cfg.apiKey }
      );
    }
    return Buffer.from(arr);
  } catch (err) {
    if (options.signal && options.signal.aborted) {
      throw createGeminiAbortError(
        err && err.message ? err.message : 'Gemini media download aborted by caller',
        { cause: err, apiKey: cfg.apiKey }
      );
    }
    if (deadlineCtx.isTimedOut() || (err && (err.code === 'PROVIDER_TIMEOUT' || err.name === 'AbortError'))) {
      throw helpers.createProviderError(timeoutMsg, {
        code: 'PROVIDER_TIMEOUT',
        provider: 'gemini',
        retryable: false,
        fatal: false,
        cause: err,
        apiKey: cfg.apiKey
      });
    }
    throw err;
  } finally {
    deadlineCtx.cleanup();
  }
}

/**
 * Generate, extend, or edit a video using Gemini Omni 1.2 Flash via Interactions + Files API.
 */
async function generateVideo(options = {}) {
  const {
    prompt,
    outputPath,
    model = DEFAULT_VIDEO_MODEL,
    seenVideoHashes = null
  } = options;

  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw helpers.createProviderError('gemini.generateVideo requires a non-empty prompt.', {
      code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
    });
  }
  if (!outputPath || typeof outputPath !== 'string') {
    throw helpers.createProviderError('gemini.generateVideo requires outputPath.', {
      code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
    });
  }

  const cfg = getGeminiConfig(options);
  assertApiKey(cfg);

  // Strict pre-flight validation BEFORE any file uploads or billable API calls
  const contract = validateVideoContract(options);
  const deadline = Date.now() + cfg.timeoutMs;
  const effectiveModel = String(model || DEFAULT_VIDEO_MODEL).trim();
  const keepRemoteFiles = Boolean(
    options.keepRemoteFiles || (options.shot && options.shot.keep_remote_files)
  );

  const uploadedRemoteNames = new Set();
  const uploadCache = new Map();

  const resolveMediaPart = async (refStr, kind, stripAudioFlag = false) => {
    if (isGeminiFileUri(refStr, cfg.baseUrl)) {
      return {
        type: kind,
        uri: normalizeGeminiFileUri(refStr, cfg.baseUrl),
        mime_type: kind === 'video' ? 'video/mp4' : 'image/png'
      };
    }
    const localInfo = resolveSafeLocalMediaFile(refStr, {
      kind,
      maxBytes: cfg.maxMediaBytes,
      sbPath: options.sbPath,
      sbDir: options.sbDir,
      baseDir: options.baseDir,
      allowedRoots: options.allowedRoots
    });
    const cacheKey = `${kind}:${localInfo.realPath}:${stripAudioFlag ? '1' : '0'}`;
    if (uploadCache.has(cacheKey)) {
      return uploadCache.get(cacheKey);
    }
    const uploaded = await uploadGeminiFile(localInfo.realPath, {
      ...options,
      kind,
      stripAudio: stripAudioFlag,
      deadline
    });
    if (uploaded.name) uploadedRemoteNames.add(uploaded.name);
    const part = {
      type: kind,
      uri: uploaded.uri,
      mime_type: uploaded.mimeType
    };
    uploadCache.set(cacheKey, part);
    return part;
  };

  try {
    const inputParts = [];
    let firstFramePart = null;
    let lastFramePart = null;

    // 1. First frame
    if (contract.firstFrame) {
      firstFramePart = await resolveMediaPart(contract.firstFrame, 'image', false);
      inputParts.push(firstFramePart);
    }
    // 2. Last frame (reuses upload if identical to first_frame)
    if (contract.lastFrame) {
      lastFramePart = await resolveMediaPart(contract.lastFrame, 'image', false);
      inputParts.push(lastFramePart);
    }
    // 3. Reference images (max 6)
    for (const imgRef of contract.refImages) {
      inputParts.push(await resolveMediaPart(imgRef, 'image', false));
    }
    // 4. Source video for extension / editing (with optional FFmpeg strip_audio)
    if (contract.extendFrom) {
      inputParts.push(await resolveMediaPart(contract.extendFrom, 'video', contract.stripAudio));
    }
    if (contract.editVideo) {
      inputParts.push(await resolveMediaPart(contract.editVideo, 'video', contract.stripAudio));
    }
    // 5. Reference videos (new generation only)
    for (const vidRef of contract.refVideos) {
      inputParts.push(await resolveMediaPart(vidRef, 'video', false));
    }
    // 6. Natural-language prompt (NEVER emitting deprecated prompt tags)
    const isLoopFrame = Boolean(firstFramePart && lastFramePart && firstFramePart.uri === lastFramePart.uri);
    const nlPrompt = buildNaturalLanguageVideoPrompt(prompt, { ...contract, isLoopFrame });
    inputParts.push({
      type: 'text',
      text: nlPrompt
    });

    const responseFormat = {
      type: 'video',
      delivery: 'uri',
      resolution: contract.resolution,
      duration: `${contract.durationSeconds}s`
    };
    if (contract.explicitTask !== 'extend') {
      responseFormat.aspect_ratio = contract.ratio;
    }

    const payload = {
      model: effectiveModel,
      input: inputParts,
      background: true,
      store: true,
      response_format: responseFormat
    };

    if (contract.explicitTask && !contract.previousInteractionId) {
      payload.generation_config = {
        video_config: {
          task: contract.explicitTask
        }
      };
    }

    if (contract.previousInteractionId) {
      payload.previous_interaction_id = contract.previousInteractionId;
    }

    const createUrl = `${cfg.baseUrl}/v1/interactions`;
    const { data: created } = await geminiJsonRequest(createUrl, {
      method: 'POST',
      headers: buildGeminiHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
      body: payload,
      cfg,
      deadline,
      perRequestTimeoutMs: Math.min(cfg.timeoutMs, 120000),
      maxRetries: 0, // Never blindly re-POST non-idempotent paid video generation jobs on 5xx/network reset
      sameOriginOnly: true,
      options
    });

    let finalInteraction = created;
    let statusStr = String((finalInteraction && finalInteraction.status) || '').toLowerCase();

    if (['failed', 'cancelled', 'canceled', 'incomplete'].includes(statusStr)) {
      const errMsg = finalInteraction.error?.message || finalInteraction.error || statusStr;
      throw helpers.createProviderError(`Gemini video interaction failed (${statusStr}): ${errMsg}`, {
        code: 'GEMINI_INTERACTION_FAILED',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        apiKey: cfg.apiKey
      });
    }

    if (statusStr !== 'completed') {
      const interactionId = finalInteraction && finalInteraction.id;
      if (!interactionId) {
        throw helpers.createProviderError('Gemini Interactions API response missing interaction id for background polling.', {
          code: 'PROVIDER_INVALID_RESPONSE',
          provider: 'gemini',
          fatal: false,
          retryable: false,
          apiKey: cfg.apiKey
        });
      }

      const pollUrl = `${cfg.baseUrl}/v1/interactions/${encodeURIComponent(String(interactionId))}`;
      let intervalMs = cfg.pollIntervalMs;
      const maxIntervalMs = Math.max(cfg.pollIntervalMs * 3, 15000);

      while (Date.now() < deadline) {
        const remBeforeSleep = deadline - Date.now();
        if (remBeforeSleep <= 0) break;
        await helpers.sleepWithAbort(Math.min(intervalMs, remBeforeSleep), options.signal, options.sleepFn);

        const remMs = deadline - Date.now();
        if (remMs <= 0) break;

        const perPollTimeout = Math.max(1, Math.min(DEFAULT_POLL_REQUEST_TIMEOUT_MS, remMs));
        const { data: polled } = await geminiJsonRequest(pollUrl, {
          method: 'GET',
          headers: buildGeminiHeaders(cfg.apiKey),
          cfg,
          deadline,
          perRequestTimeoutMs: perPollTimeout,
          sameOriginOnly: true,
          options
        });

        finalInteraction = polled;
        statusStr = String((finalInteraction && finalInteraction.status) || '').toLowerCase();

        if (statusStr === 'completed') break;
        if (['failed', 'cancelled', 'canceled', 'incomplete'].includes(statusStr)) {
          const errMsg = finalInteraction.error?.message || finalInteraction.error || statusStr;
          throw helpers.createProviderError(`Gemini video interaction ${interactionId} failed (${statusStr}): ${errMsg}`, {
            code: 'GEMINI_INTERACTION_FAILED',
            provider: 'gemini',
            fatal: false,
            retryable: false,
            apiKey: cfg.apiKey
          });
        }

        intervalMs = Math.min(maxIntervalMs, Math.round(intervalMs * 1.2));
      }

      if (statusStr !== 'completed') {
        throw helpers.createProviderError(
          `Timeout after ${cfg.timeoutMs}ms waiting for Gemini video interaction ${interactionId} to complete.`,
          {
            code: 'PROVIDER_TIMEOUT',
            provider: 'gemini',
            fatal: false,
            retryable: false,
            apiKey: cfg.apiKey
          }
        );
      }
    }

    // Fail-closed regional restriction / empty output check
    const outputTokens = getOutputTokenCount(finalInteraction);
    const videoOut = extractVideoOutput(finalInteraction);
    if (outputTokens === 0 || !videoOut || (!videoOut.uri && !videoOut.data)) {
      throw helpers.createProviderError(
        'Gemini video generation completed with empty output (total_output_tokens=0 or missing video content). ' +
        'Regional restriction notice: uploading videos for edits, extensions, or references is unavailable in the EEA, Switzerland, the United Kingdom, and some US states.',
        {
          code: 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT',
          provider: 'gemini',
          fatal: true,
          retryable: false,
          regionalRestricted: true,
          apiKey: cfg.apiKey
        }
      );
    }

    let videoBuf = null;
    if (videoOut.data) {
      videoBuf = Buffer.from(videoOut.data, 'base64');
    } else if (videoOut.uri) {
      videoBuf = await downloadGeminiMediaBuffer(videoOut.uri, { cfg, deadline, options });
    }

    if (!videoBuf || videoBuf.length < 1000) {
      throw helpers.createProviderError(
        `Gemini returned an empty or truncated video payload (${videoBuf ? videoBuf.length : 0} bytes). ` +
        'This may indicate a regional video-upload restriction (EEA/Switzerland/UK/some US states) or incomplete generation.',
        {
          code: 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT',
          provider: 'gemini',
          fatal: true,
          retryable: false,
          regionalRestricted: true,
          apiKey: cfg.apiKey
        }
      );
    }

    // Validate video with ffprobe in an isolated temp file BEFORE writing atomically to outputPath
    // so outputPath is NEVER written with a corrupt MP4.
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gemini-probe-'));
    lifecycle.registerTempDir(probeDir);
    let probe;
    try {
      const probeFile = path.join(probeDir, 'candidate.mp4');
      fs.writeFileSync(probeFile, videoBuf);
      probe = helpers.verifyVideoFileWithFfprobe(probeFile, { minBytes: 1000 });
    } finally {
      try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
      lifecycle.unregisterTempDir(probeDir);
    }

    if (!probe || !probe.valid) {
      throw helpers.createProviderError(
        `Downloaded Gemini video failed ffprobe validation (${(probe && probe.reason) || 'invalid_video'}).`,
        {
          code: 'GEMINI_INVALID_VIDEO_OUTPUT',
          provider: 'gemini',
          fatal: false,
          retryable: false,
          apiKey: cfg.apiKey
        }
      );
    }

    const hash = crypto.createHash('md5').update(videoBuf).digest('hex');
    if (seenVideoHashes && seenVideoHashes.has(hash)) {
      throw helpers.createProviderError(
        `Gemini returned a duplicate video clip (MD5 ${hash.slice(0, 8)}).`,
        { code: 'PROVIDER_DUPLICATE_MEDIA', provider: 'gemini', fatal: false, retryable: false, apiKey: cfg.apiKey }
      );
    }

    lifecycle.writeFileAtomically(outputPath, videoBuf);
    if (seenVideoHashes) seenVideoHashes.add(hash);

    console.log(`    [✓] [gemini/${effectiveModel}] Saved & verified video: ${outputPath} (${(probe.size / 1024 / 1024).toFixed(2)} MB, ${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);
    return {
      path: outputPath,
      hash,
      size: probe.size,
      probe,
      interactionId: finalInteraction.id || null,
      provider: 'gemini',
      model: effectiveModel
    };
  } finally {
    if (!keepRemoteFiles && uploadedRemoteNames.size > 0) {
      await Promise.all(
        Array.from(uploadedRemoteNames).map(remoteName => deleteGeminiFile(remoteName, { cfg, fetchFn: options.fetchFn }))
      );
    }
  }
}

function isNanoBananaModel(model) {
  return /(?:nano-banana|flash-lite-image|3-pro-image)/i.test(String(model || ''));
}

function normalizeImageSize(rawSize) {
  if (!rawSize) return null;
  const upper = String(rawSize).trim().toUpperCase();
  if (['1K', '2K', '4K', '8K'].includes(upper)) return upper;
  return null;
}

function shouldUseImageV1Beta(options = {}) {
  if (options.apiVersion === 'v1beta' || options.beta === true) return true;
  if (options.background !== undefined && options.background !== null && String(options.background).trim() !== '') {
    return true;
  }
  const mime = String(options.mimeType || options.mime_type || '').trim().toLowerCase();
  if (mime === 'image/png') return true;
  const imgSize = normalizeImageSize(options.imageSize || options.image_size || options.resolution);
  if (imgSize === '8K') return true;
  const imageConfig = (options.imageConfig && typeof options.imageConfig === 'object') ? options.imageConfig : {};
  if (imageConfig.task || options.task) return true;

  const images = Array.isArray(options.images) ? options.images : [];
  for (const img of images) {
    if (img && typeof img === 'object' && Array.isArray(img.annotations) && img.annotations.length > 0) {
      return true;
    }
  }
  return false;
}

function estimateBase64Bytes(b64Str) {
  const cleaned = String(b64Str || '').replace(/\s+/g, '');
  let pad = 0;
  if (cleaned.endsWith('==')) pad = 2;
  else if (cleaned.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - pad);
}

function buildInlineImagePart(img, options = {}) {
  const maxBytes = options.maxVisionImageBytes || DEFAULT_MAX_VISION_IMAGE_BYTES;
  const annotations = (img && typeof img === 'object' && Array.isArray(img.annotations)) ? img.annotations : undefined;
  const withAnnotations = (part) => (annotations && annotations.length > 0 ? { ...part, annotations } : part);

  const activeBaseUrl = options.baseUrl || DEFAULT_BASE_URL;
  if (typeof img === 'string') {
    const trimmed = img.trim();
    if (isGeminiFileUri(trimmed, activeBaseUrl)) {
      return withAnnotations({ type: 'image', uri: normalizeGeminiFileUri(trimmed, activeBaseUrl), mime_type: 'image/png' });
    }
    if (/^data:/i.test(trimmed)) {
      const m = trimmed.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
      if (!m) {
        throw helpers.createProviderError('Invalid data URI for Gemini image input (expected data:image/*;base64,...).', {
          code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
        });
      }
      const decoded = estimateBase64Bytes(m[2]);
      if (decoded > maxBytes) {
        throw helpers.createProviderError(`Image data URI exceeds byte limit (${decoded} > ${maxBytes} bytes).`, {
          code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gemini', fatal: false, retryable: false
        });
      }
      return withAnnotations({ type: 'image', data: m[2].replace(/\s+/g, ''), mime_type: m[1].toLowerCase() });
    }
    const localInfo = resolveSafeLocalMediaFile(trimmed, {
      kind: 'image',
      maxBytes,
      sbPath: options.sbPath,
      sbDir: options.sbDir,
      baseDir: options.baseDir,
      allowedRoots: options.allowedRoots
    });
    const b64 = fs.readFileSync(localInfo.realPath).toString('base64');
    return withAnnotations({ type: 'image', data: b64, mime_type: localInfo.mimeType });
  }

  if (img && typeof img === 'object') {
    if (img.uri) {
      if (!isGeminiFileUri(img.uri, activeBaseUrl)) {
        throw helpers.createProviderError(`Refusing non-Gemini image URI: "${String(img.uri).split('?')[0]}"`, {
          code: 'PROVIDER_SSRF_BLOCKED', provider: 'gemini', fatal: true, retryable: false
        });
      }
      return withAnnotations({
        type: 'image',
        uri: normalizeGeminiFileUri(img.uri, activeBaseUrl),
        mime_type: String(img.mimeType || img.mime_type || 'image/png').toLowerCase()
      });
    }
    if (img.base64 !== undefined && img.base64 !== null) {
      const mime = String(img.mimeType || img.mime_type || 'image/png').trim().toLowerCase();
      if (!/^image\/[a-z0-9.+-]+$/i.test(mime)) {
        throw helpers.createProviderError(`Invalid image MIME type: "${mime}"`, {
          code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
        });
      }
      const decoded = estimateBase64Bytes(img.base64);
      if (decoded > maxBytes) {
        throw helpers.createProviderError(`Image base64 input exceeds byte limit (${decoded} > ${maxBytes} bytes).`, {
          code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gemini', fatal: false, retryable: false
        });
      }
      return withAnnotations({ type: 'image', data: String(img.base64).replace(/\s+/g, ''), mime_type: mime });
    }
    if (img.path !== undefined && img.path !== null) {
      const localInfo = resolveSafeLocalMediaFile(img.path, {
        kind: 'image',
        maxBytes,
        sbPath: options.sbPath,
        sbDir: options.sbDir,
        baseDir: options.baseDir,
        allowedRoots: options.allowedRoots
      });
      const mime = img.mimeType || img.mime_type || localInfo.mimeType;
      const b64 = fs.readFileSync(localInfo.realPath).toString('base64');
      return withAnnotations({ type: 'image', data: b64, mime_type: String(mime).toLowerCase() });
    }
  }

  throw helpers.createProviderError('Invalid Gemini image input format.', {
    code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
  });
}

/**
 * Generate or edit an image using `gemini-nano-banana-3`, `gemini-nano-banana-2.1`,
 * or `gemini-3.1-flash-lite-image` via Interactions API (`v1` or `v1beta` opt-in).
 */
async function generateImage(options = {}) {
  const shot = (options.shot && typeof options.shot === 'object') ? options.shot : {};
  const {
    prompt = '',
    outputPath,
    model = DEFAULT_IMAGE_MODEL,
    ratio = null,
    seenHashes = null
  } = options;

  const effectiveModel = String(model || DEFAULT_IMAGE_MODEL).trim();
  const rawImageConfig = options.imageConfig || options.image_config || shot.image_config || null;
  const imageConfig = (rawImageConfig && typeof rawImageConfig === 'object')
    ? { ...rawImageConfig }
    : {};
  if ((options.task || shot.task) && !imageConfig.task) {
    imageConfig.task = String(options.task || shot.task).trim();
  }
  const isUpscale = imageConfig.task === 'upscale';

  if (!isUpscale && (!prompt || typeof prompt !== 'string' || !prompt.trim())) {
    throw helpers.createProviderError('gemini.generateImage requires a non-empty prompt.', {
      code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
    });
  }
  if (!outputPath || typeof outputPath !== 'string') {
    throw helpers.createProviderError('gemini.generateImage requires outputPath.', {
      code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
    });
  }

  const cfg = getGeminiConfig(options);
  assertApiKey(cfg);

  const rawBg = pickDefined(options.background, shot.background);
  const background = rawBg !== undefined && rawBg !== null && String(rawBg).trim() !== ''
    ? String(rawBg).trim().toLowerCase()
    : null;
  const rawMime = pickDefined(options.mimeType, options.mime_type, shot.mime_type);
  const mimeType = rawMime ? String(rawMime).trim().toLowerCase() : null;

  if (background === 'transparent' && mimeType === 'image/jpeg') {
    throw helpers.createProviderError(
      'background="transparent" cannot be combined with mime_type="image/jpeg" (use "image/png" or omit mime_type).',
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
    );
  }

  const thinkingLevel = options.thinkingLevel || options.thinking_level || shot.thinking_level || null;
  if (thinkingLevel && /nano-banana-3/i.test(effectiveModel)) {
    const tl = String(thinkingLevel).trim().toLowerCase();
    if (!ALLOWED_NB3_THINKING_LEVELS.has(tl)) {
      throw helpers.createProviderError(
        `Invalid thinking_level "${thinkingLevel}" for ${effectiveModel} (supported: minimal, medium, high).`,
        { code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false }
      );
    }
  }

  let inputImages = [];
  if (Array.isArray(options.images)) {
    inputImages = options.images;
  } else if (Array.isArray(shot.images)) {
    inputImages = shot.images;
  }
  const rawImageSize = options.imageSize || options.image_size || shot.image_size || options.resolution;
  const useBeta = shouldUseImageV1Beta({
    apiVersion: options.apiVersion,
    beta: options.beta,
    background,
    mimeType,
    imageSize: rawImageSize,
    imageConfig,
    images: inputImages
  });
  const apiVersion = useBeta ? 'v1beta' : 'v1';
  const endpoint = `${cfg.baseUrl}/${apiVersion}/interactions`;
  const deadline = Date.now() + cfg.timeoutMs;

  let inputPayload;
  if (inputImages.length > 0) {
    const parts = inputImages.map(img => buildInlineImagePart(img, {
      maxVisionImageBytes: cfg.maxVisionImageBytes,
      baseUrl: cfg.baseUrl,
      sbPath: options.sbPath,
      sbDir: options.sbDir,
      baseDir: options.baseDir,
      allowedRoots: options.allowedRoots
    }));
    if (!isUpscale && prompt && prompt.trim()) {
      parts.push({ type: 'text', text: prompt.trim() });
    }
    inputPayload = parts;
  } else {
    inputPayload = prompt.trim();
  }

  const responseFormat = { type: 'image' };
  const imageSize = normalizeImageSize(rawImageSize);
  if (imageSize) responseFormat.image_size = imageSize;
  if (ratio && !isUpscale) responseFormat.aspect_ratio = String(ratio).trim();
  if (background) responseFormat.background = background;
  if (mimeType) responseFormat.mime_type = mimeType;

  const generationConfig = {};
  if (thinkingLevel) {
    generationConfig.thinking_level = String(thinkingLevel).trim().toLowerCase();
  }
  if (Object.keys(imageConfig).length > 0) {
    generationConfig.image_config = imageConfig;
  }
  // Explicitly omit `max_output_tokens` for Nano Banana models per Gemini API spec
  if (!isNanoBananaModel(effectiveModel) && typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)) {
    generationConfig.max_output_tokens = Math.floor(options.maxTokens);
  }

  const payload = {
    model: effectiveModel,
    input: inputPayload,
    response_format: responseFormat
  };
  if (Object.keys(generationConfig).length > 0) {
    payload.generation_config = generationConfig;
  }
  const prevId = options.previousInteractionId || options.previous_interaction_id || shot.previous_interaction_id || null;
  if (prevId) {
    payload.previous_interaction_id = String(prevId).trim();
  }

  const { data } = await geminiJsonRequest(endpoint, {
    method: 'POST',
    headers: buildGeminiHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
    body: payload,
    cfg,
    deadline,
    perRequestTimeoutMs: Math.min(cfg.timeoutMs, 300000),
    sameOriginOnly: true,
    options
  });

  const imgStatus = String((data && data.status) || '').toLowerCase();
  if (['failed', 'cancelled', 'canceled'].includes(imgStatus)) {
    const errMsg = (data && (data.error?.message || data.error)) || imgStatus;
    throw helpers.createProviderError(`Gemini image interaction failed (${imgStatus}): ${errMsg}`, {
      code: 'GEMINI_INTERACTION_FAILED',
      provider: 'gemini',
      fatal: false,
      retryable: false,
      apiKey: cfg.apiKey
    });
  }

  const imgOut = extractImageOutput(data);
  let buf = null;
  if (imgOut && imgOut.data) {
    buf = Buffer.from(imgOut.data, 'base64');
  } else if (imgOut && imgOut.uri) {
    buf = await downloadGeminiMediaBuffer(imgOut.uri, { cfg, deadline, options });
  }

  if (!buf || buf.length < 32) {
    throw helpers.createProviderError(
      `Gemini image generation returned empty or invalid image data (${buf ? buf.length : 0} bytes).`,
      {
        code: 'GEMINI_EMPTY_IMAGE_OUTPUT',
        provider: 'gemini',
        fatal: false,
        retryable: false,
        apiKey: cfg.apiKey
      }
    );
  }

  const hash = crypto.createHash('md5').update(buf).digest('hex');
  if (seenHashes && seenHashes.has(hash)) {
    throw helpers.createProviderError(
      `Gemini returned a duplicate image (MD5 ${hash.slice(0, 8)}).`,
      { code: 'PROVIDER_DUPLICATE_MEDIA', provider: 'gemini', fatal: false, retryable: false, apiKey: cfg.apiKey }
    );
  }

  lifecycle.writeFileAtomically(outputPath, buf);
  if (seenHashes) seenHashes.add(hash);

  console.log(`    [✓] [gemini/${effectiveModel}] Saved image (${apiVersion}): ${outputPath} (${(buf.length / 1024).toFixed(1)} KB, MD5: ${hash.slice(0, 8)})`);
  return {
    path: outputPath,
    hash,
    size: buf.length,
    mimeType: (imgOut && imgOut.mimeType) || mimeType || 'image/png',
    apiVersion,
    interactionId: data.id || null,
    provider: 'gemini',
    model: effectiveModel
  };
}

/**
 * Generate text or multimodal vision completions using `gemini-helium` (default),
 * `gemini-4-neon`, or `gemini-4-carbon` via Interactions API (`v1`).
 */
async function generateText(options = {}) {
  const {
    prompt = null,
    system = null,
    messages = null,
    images = null,
    model = DEFAULT_LLM_MODEL,
    maxTokens = undefined,
    thinkingLevel = undefined,
    responseFormat = undefined,
    previousInteractionId = null
  } = options;

  const cfg = getGeminiConfig(options);
  assertApiKey(cfg);

  const effectiveModel = String(model || DEFAULT_LLM_MODEL).trim();
  const apiVersion = options.apiVersion === 'v1beta' ? 'v1beta' : 'v1';
  const endpoint = `${cfg.baseUrl}/${apiVersion}/interactions`;
  const deadline = Date.now() + cfg.timeoutMs;

  let systemInstruction = system ? String(system) : null;
  let inputPayload;

  if (Array.isArray(messages) && messages.length > 0) {
    const turns = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const rawRole = String(msg.role || 'user').trim().toLowerCase();
      if (rawRole === 'system' || rawRole === 'developer') {
        let sysText = '';
        if (typeof msg.content === 'string') {
          sysText = msg.content;
        } else if (Array.isArray(msg.content)) {
          const textChunks = [];
          for (const p of msg.content) {
            if (typeof p === 'string') {
              textChunks.push(p);
            } else if (p && p.type === 'text' && typeof p.text === 'string') {
              textChunks.push(p.text);
            }
          }
          sysText = textChunks.filter(Boolean).join('\n');
        }
        if (sysText) {
          systemInstruction = systemInstruction ? `${systemInstruction}\n${sysText}` : sysText;
        }
        continue;
      }

      let turnRole;
      if (rawRole === 'assistant' || rawRole === 'model') {
        turnRole = 'model';
      } else if (rawRole === 'user') {
        turnRole = 'user';
      } else {
        throw helpers.createProviderError(`Unsupported Gemini message role: "${msg.role}"`, {
          code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
        });
      }

      const turnParts = [];
      if (typeof msg.content === 'string') {
        if (msg.content.length > 0) {
          turnParts.push({ type: 'text', text: msg.content });
        }
      } else if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (typeof p === 'string') {
            if (p.length > 0) turnParts.push({ type: 'text', text: p });
          } else if (p && p.type === 'text' && typeof p.text === 'string') {
            turnParts.push({ type: 'text', text: p.text });
          } else if (p && (p.type === 'image' || p.type === 'image_url')) {
            const imgSpec = p.type === 'image_url' ? (p.image_url && p.image_url.url) : p;
            turnParts.push(buildInlineImagePart(imgSpec, {
              maxVisionImageBytes: cfg.maxVisionImageBytes,
              baseUrl: cfg.baseUrl,
              sbPath: options.sbPath,
              sbDir: options.sbDir,
              baseDir: options.baseDir,
              allowedRoots: options.allowedRoots
            }));
          }
        }
      }

      if (turnParts.length > 0) {
        turns.push({ role: turnRole, parts: turnParts });
      }
    }

    if (turns.length === 0) {
      throw helpers.createProviderError('gemini.generateText requires non-empty prompt, messages, or images.', {
        code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
      });
    }

    if (turns.length === 1 && turns[0].role === 'user') {
      const onlyParts = turns[0].parts;
      inputPayload = onlyParts.length === 1 && onlyParts[0].type === 'text' ? onlyParts[0].text : onlyParts;
    } else {
      inputPayload = turns.map(t => ({
        role: t.role,
        content: t.parts.length === 1 && t.parts[0].type === 'text' ? t.parts[0].text : t.parts
      }));
    }
  } else {
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!prompt && !hasImages) {
      throw helpers.createProviderError('gemini.generateText requires prompt, messages, or images.', {
        code: 'PROVIDER_INVALID_INPUT', provider: 'gemini', fatal: true, retryable: false
      });
    }
    if (hasImages) {
      const parts = [];
      if (prompt) parts.push({ type: 'text', text: String(prompt) });
      for (const img of images) {
        parts.push(buildInlineImagePart(img, {
          maxVisionImageBytes: cfg.maxVisionImageBytes,
          baseUrl: cfg.baseUrl,
          sbPath: options.sbPath,
          sbDir: options.sbDir,
          baseDir: options.baseDir,
          allowedRoots: options.allowedRoots
        }));
      }
      inputPayload = parts;
    } else {
      inputPayload = String(prompt);
    }
  }

  const payload = {
    model: effectiveModel,
    input: inputPayload
  };
  if (systemInstruction) {
    payload.system_instruction = systemInstruction;
  }
  if (previousInteractionId) {
    payload.previous_interaction_id = String(previousInteractionId).trim();
  }
  if (responseFormat) {
    payload.response_format = responseFormat;
  }

  const generationConfig = {};
  if (thinkingLevel) {
    generationConfig.thinking_level = String(thinkingLevel).trim().toLowerCase();
  }
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
    generationConfig.max_output_tokens = Math.floor(maxTokens);
  }
  if (Object.keys(generationConfig).length > 0) {
    payload.generation_config = generationConfig;
  }

  const { data } = await geminiJsonRequest(endpoint, {
    method: 'POST',
    headers: buildGeminiHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
    body: payload,
    cfg,
    deadline,
    perRequestTimeoutMs: Math.min(cfg.timeoutMs, 180000),
    sameOriginOnly: true,
    options
  });

  const textStatus = String((data && data.status) || '').toLowerCase();
  if (['failed', 'cancelled', 'canceled'].includes(textStatus)) {
    const errMsg = (data && (data.error?.message || data.error)) || textStatus;
    throw helpers.createProviderError(`Gemini LLM interaction failed (${textStatus}): ${errMsg}`, {
      code: 'GEMINI_INTERACTION_FAILED',
      provider: 'gemini',
      fatal: false,
      retryable: false,
      apiKey: cfg.apiKey
    });
  }

  const text = extractTextOutput(data);
  return {
    text,
    interactionId: data.id || null,
    usage: data.usage_metadata || data.usage || null,
    model: data.model || effectiveModel,
    provider: 'gemini',
    raw: data
  };
}

function validateRequest(options = {}) {
  const cfg = getGeminiConfig(options);
  assertApiKey(cfg);
  if (options.modality === 'video' && (options.shot || options.firstFrame || options.lastFrame || options.extendFrom || options.ingredients)) {
    validateVideoContract(options);
  }
  return true;
}

async function healthCheck(options = {}) {
  try {
    const cfg = getGeminiConfig(options);
    if (!cfg.apiKey) {
      return {
        id: 'gemini',
        configured: false,
        ready: false,
        hasApiKey: false,
        status: 'unconfigured',
        detail: 'Optional: set GEMINI_API_KEY in .env to enable headless Gemini API provider'
      };
    }
    return {
      id: 'gemini',
      configured: true,
      ready: true,
      hasApiKey: true,
      endpoint: cfg.baseUrl,
      status: 'configured',
      detail: `Endpoint ${cfg.baseUrl} (API key: set)`
    };
  } catch (err) {
    return {
      id: 'gemini',
      configured: true,
      ready: false,
      hasApiKey: false,
      status: 'invalid_config',
      detail: helpers.redactProviderSecrets(err && err.message ? err.message : String(err))
    };
  }
}

const geminiProvider = {
  id: 'gemini',
  name: 'Google Gemini API (Headless Interactions + Files API)',
  requiresBridge: false,
  bridgeTabs: [],
  isPaid: true,
  capabilities: {
    image: true,
    video: true,
    video_ingredients: true,
    character_sheet: false,
    llm: true
  },
  DEFAULT_BASE_URL,
  DEFAULT_VIDEO_MODEL,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_LLM_MODEL,
  validateBaseUrl,
  validateOutboundUrl,
  validateVideoContract,
  buildNaturalLanguageVideoPrompt,
  shouldUseImageV1Beta,
  getGeminiConfig,
  uploadGeminiFile,
  pollGeminiFileActive,
  deleteGeminiFile,
  validateRequest,
  generateImage,
  generateVideo,
  generateText,
  healthCheck
};

module.exports = geminiProvider;

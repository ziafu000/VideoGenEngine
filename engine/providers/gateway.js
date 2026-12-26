/**
 * engine/providers/gateway.js: Zero-dependency HTTP AI Gateway Adapter (Node.js 20+ native fetch).
 *
 * Compatible with OpenAI-compatible endpoints, LiteLLM Proxy, Vercel AI Gateway, and OpenRouter:
 *   - Image: POST /v1/images/generations (b64_json or validated URL download)
 *   - Video: Async submit (POST /v1/videos/generations) + poll + validated download + ffprobe
 *   - LLM / Vision: POST /v1/chat/completions (text and multimodal image_url inputs)
 *
 * Security invariants:
 *   - Strict URL & DNS-resolved IP validation (https:// or loopback http://127.0.0.1|localhost|::1 only; blocks SSRF/DNS-rebinding/metadata IPs across requests and redirects)
 *   - Vision inputs enforce SSRF URL checks, symlink-safe path containment, and byte-size limits
 *   - Symlink-safe atomic writes (`lifecycle.writeFileAtomically`) and bounded retries/polling clamped to `timeoutMs`
 *   - Non-idempotent paid video-generation POST creation forces `maxRetries: 0` (keeping read-only GET poll/download retries intact)
 *   - API key (`VIDEOGEN_GATEWAY_API_KEY`) is NEVER logged, printed, or emitted in errors or cache hashes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const config = require('../config');
const lifecycle = require('../lifecycle');
const { probeVideoStream } = require('../compositor');
const helpers = require('./helpers');

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_POLL_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_MAX_MEDIA_BYTES = 250 * 1024 * 1024; // 250 MB
const DEFAULT_MAX_VISION_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB
const DEFAULT_MAX_RETRIES = 3;
const MAX_REDIRECT_HOPS = 5;
const VISION_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
});
const VISION_IMAGE_EXTS = new Set(Object.keys(VISION_MIME_BY_EXT));

function normalizeHost(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function stripIpv6Zone(host) {
  const s = String(host || '');
  return s.includes(':') ? s.split('%')[0] : s;
}

function parseIpv6Hextets(rawHost) {
  const zoneStripped = stripIpv6Zone(String(rawHost || '')).toLowerCase();
  if (net.isIP(zoneStripped) !== 6) return null;

  let addr = zoneStripped;
  const lastColon = addr.lastIndexOf(':');
  const tail = lastColon >= 0 ? addr.slice(lastColon + 1) : '';
  if (tail.includes('.') && net.isIP(tail) === 4) {
    const octets = tail.split('.').map(n => parseInt(n, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;
  return groups.map(g => parseInt(g, 16));
}

function extractEmbeddedIpv4Parts(hextets) {
  const isZeroPrefix5 = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0;
  if (!isZeroPrefix5) return null;
  const isMapped = hextets[5] === 0xffff;
  const isCompat = hextets[5] === 0 && !(hextets[6] === 0 && hextets[7] <= 1);
  if (!isMapped && !isCompat) return null;
  return [
    (hextets[6] >> 8) & 0xff,
    hextets[6] & 0xff,
    (hextets[7] >> 8) & 0xff,
    hextets[7] & 0xff
  ];
}

function isBlockedIpv4Parts(parts) {
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isLoopbackHost(hostname) {
  const h = normalizeHost(hostname);
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIP(h) === 4) {
    return h.startsWith('127.');
  }
  const hextets = parseIpv6Hextets(h);
  if (hextets) {
    const isIpv6Loopback = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
      hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0 &&
      hextets[6] === 0 && hextets[7] === 1;
    if (isIpv6Loopback) return true;
    const embedded = extractEmbeddedIpv4Parts(hextets);
    if (embedded && embedded[0] === 127) return true;
  }
  return false;
}

function isBlockedPrivateOrMetadataIp(hostname) {
  const h = stripIpv6Zone(normalizeHost(hostname));
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(n => parseInt(n, 10));
    return isBlockedIpv4Parts(parts);
  }
  if (ipVer === 6) {
    const hextets = parseIpv6Hextets(h);
    if (!hextets) return true;
    if (hextets.every(x => x === 0)) return true; // :: unspecified
    if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local (fe80-febf)
    if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (fc00-fdff)
    if ((hextets[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    const embedded = extractEmbeddedIpv4Parts(hextets);
    if (embedded) {
      return isBlockedIpv4Parts(embedded);
    }
  }
  return false;
}

/**
 * Validate `VIDEOGEN_GATEWAY_URL`: allow `https://` for remote hosts or `http://` strictly for loopback.
 * Rejects insecure remote HTTP, non-HTTP(S) schemes, embedded credentials, and private/metadata IPs.
 */
function validateGatewayUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw helpers.createProviderError(
      'VIDEOGEN_GATEWAY_URL chưa được cấu hình. Hãy thiết lập VIDEOGEN_GATEWAY_URL trong .env (ví dụ https://ai-gateway.vercel.sh hoặc http://127.0.0.1:4000).',
      { code: 'PROVIDER_CONFIG_ERROR', provider: 'gateway', fatal: true, retryable: false }
    );
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw helpers.createProviderError(
      `VIDEOGEN_GATEWAY_URL không hợp lệ: "${rawUrl}"`,
      { code: 'PROVIDER_CONFIG_ERROR', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  if (parsed.username || parsed.password) {
    throw helpers.createProviderError(
      'VIDEOGEN_GATEWAY_URL không được chứa thông tin xác thực (username/password) trong URL.',
      { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  const proto = parsed.protocol.toLowerCase();
  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHost(host);

  if (proto === 'http:') {
    if (!loopback) {
      throw helpers.createProviderError(
        `VIDEOGEN_GATEWAY_URL không an toàn: chỉ cho phép http:// trên loopback (127.0.0.1 / localhost), nhận được "${parsed.origin}". Dùng https:// cho gateway từ xa.`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  } else if (proto === 'https:') {
    if (!loopback && isBlockedPrivateOrMetadataIp(host)) {
      throw helpers.createProviderError(
        `VIDEOGEN_GATEWAY_URL bị từ chối vì trỏ tới địa chỉ IP nội bộ/metadata không an toàn: "${parsed.hostname}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  } else {
    throw helpers.createProviderError(
      `VIDEOGEN_GATEWAY_URL chỉ hỗ trợ giao thức https:// hoặc loopback http:// (nhận được "${proto}")`,
      { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Validate a media download URL returned by the gateway before fetching bytes.
 */
function validateMediaDownloadUrl(rawUrl, gatewayBaseUrl = null) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw helpers.createProviderError(
      `URL tải media từ gateway không hợp lệ: "${rawUrl}"`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gateway', fatal: false, retryable: false }
    );
  }
  if (parsed.username || parsed.password) {
    throw helpers.createProviderError(
      'URL tải media từ gateway không được chứa credentials.',
      { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  const proto = parsed.protocol.toLowerCase();
  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHost(host);

  let matchesGatewayOrigin = false;
  if (gatewayBaseUrl) {
    try {
      const gw = new URL(gatewayBaseUrl);
      matchesGatewayOrigin = gw.origin === parsed.origin;
    } catch {}
  }

  if (proto === 'http:') {
    if (!loopback || !matchesGatewayOrigin) {
      throw helpers.createProviderError(
        `Từ chối tải media qua HTTP không an toàn: "${parsed.origin}" (chỉ cho phép https:// hoặc cùng loopback gateway).`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  } else if (proto === 'https:') {
    if (loopback && !matchesGatewayOrigin) {
      throw helpers.createProviderError(
        `Từ chối tải media từ địa chỉ loopback khác origin (chống SSRF): "${parsed.origin}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
    if (!loopback && isBlockedPrivateOrMetadataIp(host)) {
      throw helpers.createProviderError(
        `Từ chối tải media từ địa chỉ IP nội bộ/metadata (chống SSRF): "${parsed.hostname}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  } else {
    throw helpers.createProviderError(
      `Từ chối giao thức tải media không hợp lệ: "${proto}"`,
      { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  return parsed.toString();
}

/**
 * Async DNS-rebinding SSRF check: verify all DNS-resolved IPs for a URL host before outbound fetches.
 * Rejects private, link-local, metadata, and unauthorized loopback addresses.
 */
async function assertSafeResolvedHost(parsedUrl, { allowLoopback = false, dnsLookupFn = null } = {}) {
  const host = normalizeHost(parsedUrl && parsedUrl.hostname);
  if (!host) {
    throw helpers.createProviderError('URL thiếu hostname hợp lệ.', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gateway',
      fatal: true,
      retryable: false
    });
  }

  const ipHost = stripIpv6Zone(host);
  const ipVer = net.isIP(ipHost);
  if (ipVer === 4 || ipVer === 6) {
    if (isBlockedPrivateOrMetadataIp(ipHost)) {
      throw helpers.createProviderError(
        `Từ chối kết nối tới địa chỉ IP nội bộ/metadata không an toàn (chống SSRF): "${parsedUrl.hostname}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
    if (isLoopbackHost(ipHost) && !allowLoopback) {
      throw helpers.createProviderError(
        `Từ chối kết nối tới địa chỉ loopback không được phép (chống SSRF): "${parsedUrl.hostname}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
    return [{ address: ipHost, family: ipVer }];
  }

  const lookup = typeof dnsLookupFn === 'function'
    ? dnsLookupFn
    : ((h, opts) => dns.promises.lookup(h, opts));

  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    if (isLoopbackHost(host) && allowLoopback) {
      return [];
    }
    const dnsErrCode = String((err && err.code) || (err && err.cause && err.cause.code) || '').toUpperCase();
    const isTransientDns = helpers.RETRYABLE_NETWORK_CODES.has(dnsErrCode);
    throw helpers.createProviderError(
      `Không thể phân giải DNS cho "${parsedUrl.hostname}": ${err && err.message ? err.message : String(err)}`,
      { code: 'PROVIDER_DNS_ERROR', provider: 'gateway', fatal: false, retryable: isTransientDns, cause: err }
    );
  }

  let list = [];
  if (Array.isArray(records)) {
    list = records;
  } else if (records && records.address) {
    list = [records];
  }
  if (list.length === 0) {
    if (isLoopbackHost(host) && allowLoopback) return [];
    throw helpers.createProviderError(
      `Phân giải DNS không trả về địa chỉ IP nào cho "${parsedUrl.hostname}".`,
      { code: 'PROVIDER_DNS_ERROR', provider: 'gateway', fatal: false, retryable: false }
    );
  }

  for (const rec of list) {
    const addr = stripIpv6Zone(normalizeHost(rec && rec.address));
    if (!addr) continue;
    if (isBlockedPrivateOrMetadataIp(addr)) {
      throw helpers.createProviderError(
        `Từ chối kết nối (chống DNS-rebinding SSRF): "${parsedUrl.hostname}" phân giải tới IP nội bộ/metadata "${addr}".`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
    if (isLoopbackHost(addr) && !allowLoopback) {
      throw helpers.createProviderError(
        `Từ chối kết nối (chống DNS-rebinding SSRF): "${parsedUrl.hostname}" phân giải tới địa chỉ loopback "${addr}".`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  }

  return list;
}

/**
 * Validate gateway base URL syntactically AND verify DNS-resolved IP addresses against SSRF.
 */
async function validateResolvedGatewayUrl(rawUrl, options = {}) {
  const validUrl = validateGatewayUrl(rawUrl);
  const parsed = new URL(validUrl);
  const allowLoopback = isLoopbackHost(parsed.hostname);
  await assertSafeResolvedHost(parsed, { allowLoopback, dnsLookupFn: options.dnsLookupFn });
  return validUrl;
}

/**
 * Validate media download URL syntactically AND verify DNS-resolved IP addresses against SSRF.
 */
async function validateResolvedMediaDownloadUrl(rawUrl, gatewayBaseUrl = null, options = {}) {
  const validUrl = validateMediaDownloadUrl(rawUrl, gatewayBaseUrl);
  const parsed = new URL(validUrl);
  let matchesGatewayOrigin = false;
  if (gatewayBaseUrl) {
    try {
      matchesGatewayOrigin = new URL(gatewayBaseUrl).origin === parsed.origin;
    } catch {}
  }
  const allowLoopback = isLoopbackHost(parsed.hostname) && matchesGatewayOrigin;
  await assertSafeResolvedHost(parsed, { allowLoopback, dnsLookupFn: options.dnsLookupFn });
  return validUrl;
}

/**
 * Redact API keys and Bearer tokens from any error message or diagnostic string.
 */
function redactSecret(text, apiKey = null) {
  return helpers.redactProviderSecrets(text, apiKey);
}

function getGatewayConfig(options = {}) {
  const env = options.env || process.env;
  const rawUrl = options.gatewayUrl !== undefined ? options.gatewayUrl : env.VIDEOGEN_GATEWAY_URL;
  const apiKey = options.apiKey !== undefined ? options.apiKey : (env.VIDEOGEN_GATEWAY_API_KEY || '');
  const timeoutMsRaw = options.timeoutMs !== undefined ? options.timeoutMs : env.VIDEOGEN_GATEWAY_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(Number(timeoutMsRaw)) && Number(timeoutMsRaw) > 0
    ? Number(timeoutMsRaw)
    : DEFAULT_TIMEOUT_MS;
  const pollIntervalMsRaw = options.pollIntervalMs !== undefined ? options.pollIntervalMs : env.VIDEOGEN_GATEWAY_POLL_INTERVAL_MS;
  const pollIntervalMs = Number.isFinite(Number(pollIntervalMsRaw)) && Number(pollIntervalMsRaw) >= 10
    ? Number(pollIntervalMsRaw)
    : DEFAULT_POLL_INTERVAL_MS;
  const maxMediaBytesRaw = options.maxMediaBytes !== undefined ? options.maxMediaBytes : env.VIDEOGEN_GATEWAY_MAX_MEDIA_BYTES;
  const maxMediaBytes = Number.isFinite(Number(maxMediaBytesRaw)) && Number(maxMediaBytesRaw) > 0
    ? Number(maxMediaBytesRaw)
    : DEFAULT_MAX_MEDIA_BYTES;
  const maxVisionImageBytesRaw = options.maxVisionImageBytes !== undefined
    ? options.maxVisionImageBytes
    : env.VIDEOGEN_GATEWAY_MAX_VISION_BYTES;
  const maxVisionImageBytes = Number.isFinite(Number(maxVisionImageBytesRaw)) && Number(maxVisionImageBytesRaw) > 0
    ? Number(maxVisionImageBytesRaw)
    : DEFAULT_MAX_VISION_IMAGE_BYTES;
  const maxRetriesRaw = options.maxRetries !== undefined ? options.maxRetries : env.VIDEOGEN_GATEWAY_MAX_RETRIES;
  const maxRetries = Number.isFinite(Number(maxRetriesRaw)) && Number(maxRetriesRaw) >= 0
    ? Math.floor(Number(maxRetriesRaw))
    : DEFAULT_MAX_RETRIES;

  const videoSubmitPath = options.videoSubmitPath || env.VIDEOGEN_GATEWAY_VIDEO_SUBMIT_PATH || '/v1/videos/generations';
  const videoStatusPath = options.videoStatusPath || env.VIDEOGEN_GATEWAY_VIDEO_STATUS_PATH || '/v1/videos/generations/{id}';

  return {
    rawUrl: rawUrl ? String(rawUrl).trim() : '',
    apiKey: apiKey ? String(apiKey).trim() : '',
    timeoutMs,
    pollIntervalMs,
    maxMediaBytes,
    maxVisionImageBytes,
    maxRetries,
    videoSubmitPath,
    videoStatusPath
  };
}

function buildHeaders(apiKey, extra = {}) {
  const headers = {
    'Accept': 'application/json',
    ...extra
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

function joinGatewayPath(baseUrl, relPath) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  let cleanRel = String(relPath || '').startsWith('/') ? String(relPath) : `/${relPath}`;
  if (/\/v1$/i.test(cleanBase) && /^\/v1(?:\/|$)/i.test(cleanRel)) {
    cleanRel = cleanRel.slice(3) || '/';
  }
  return `${cleanBase}${cleanRel}`;
}

async function fetchWithValidatedRedirects(initialUrl, {
  method = 'GET',
  headers = {},
  body = undefined,
  signal = undefined,
  gatewayBaseUrl = null,
  allowedAuthOrigin = null,
  maxRedirects = MAX_REDIRECT_HOPS,
  isGatewayRequest = false,
  dnsLookupFn = null,
  fetchFn = globalThis.fetch
} = {}) {
  let currentUrl = isGatewayRequest
    ? await validateResolvedGatewayUrl(initialUrl, { dnsLookupFn })
    : await validateResolvedMediaDownloadUrl(initialUrl, gatewayBaseUrl, { dnsLookupFn });
  let currentMethod = method;
  let currentBody = body;
  const currentHeaders = { ...headers };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const reqHeaders = { ...currentHeaders };
    const currentOrigin = new URL(currentUrl).origin;
    if (!allowedAuthOrigin || currentOrigin !== allowedAuthOrigin) {
      for (const k of Object.keys(reqHeaders)) {
        if (k.toLowerCase() === 'authorization') {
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

    const location = res.headers.get('location');
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    if (!location) {
      return res;
    }
    if (hop === maxRedirects) {
      throw helpers.createProviderError(`Quá nhiều lượt chuyển hướng (redirect > ${maxRedirects}) từ gateway.`, {
        code: 'PROVIDER_TOO_MANY_REDIRECTS',
        provider: 'gateway',
        fatal: false,
        retryable: false
      });
    }

    const nextUrl = new URL(location, currentUrl).toString();
    currentUrl = await validateResolvedMediaDownloadUrl(nextUrl, gatewayBaseUrl, { dnsLookupFn });

    if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      for (const k of Object.keys(currentHeaders)) {
        if (k.toLowerCase() === 'content-type') {
          delete currentHeaders[k];
        }
      }
    }
  }

  throw helpers.createProviderError(`Quá nhiều lượt chuyển hướng (redirect > ${maxRedirects}) từ gateway.`, {
    code: 'PROVIDER_TOO_MANY_REDIRECTS',
    provider: 'gateway',
    fatal: false,
    retryable: false
  });
}

function resolveHttpErrorCode(status) {
  if (status === 401 || status === 403) return 'PROVIDER_AUTH_ERROR';
  if (status === 429) return 'PROVIDER_RATE_LIMITED';
  return 'PROVIDER_HTTP_ERROR';
}

function createGatewayAbortError(message, { cause = undefined, apiKey = '' } = {}) {
  const err = helpers.createProviderError(message, {
    code: 'ABORT_ERR',
    provider: 'gateway',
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
      provider: 'gateway',
      retryable: false,
      fatal: false,
      apiKey
    });
  }

  const controller = new AbortController();
  let onCallerAbort = null;
  if (callerSignal) {
    if (callerSignal.aborted) {
      throw createGatewayAbortError(abortMsg, { cause: callerSignal.reason, apiKey });
    }
    onCallerAbort = () => controller.abort(callerSignal.reason);
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(1, remainingMs));

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  };
}

async function gatewayJsonFetch(url, {
  method = 'GET',
  headers = {},
  body = undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadline = null,
  perRequestTimeoutMs = null,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseDelayMs = undefined,
  apiKey = '',
  gatewayBaseUrl = null,
  dnsLookupFn = null,
  fetchFn = globalThis.fetch,
  sleepFn = null,
  rng = null,
  signal = null
} = {}) {
  const effectiveDeadline = (typeof deadline === 'number' && Number.isFinite(deadline))
    ? deadline
    : (Date.now() + timeoutMs);
  const deadlineCtx = createDeadlineAbortContext(
    effectiveDeadline,
    signal,
    `Gateway request timeout sau ${timeoutMs}ms`,
    'Gateway request aborted by caller',
    apiKey
  );

  try {
    const originBase = gatewayBaseUrl || new URL(url).origin;
    const allowedAuthOrigin = new URL(originBase).origin;
    const res = await helpers.fetchWithRetry(
      url,
      {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: deadlineCtx.signal
      },
      {
        maxRetries,
        timeoutMs,
        deadline: effectiveDeadline,
        perRequestTimeoutMs: perRequestTimeoutMs || timeoutMs,
        baseDelayMs: retryBaseDelayMs,
        provider: 'gateway',
        apiKey,
        sleepFn,
        rng,
        fetchFn: (targetUrl, reqInit) => fetchWithValidatedRedirects(targetUrl, {
          method: reqInit.method,
          headers: reqInit.headers,
          body: reqInit.body,
          signal: reqInit.signal,
          gatewayBaseUrl: originBase,
          allowedAuthOrigin,
          isGatewayRequest: true,
          dnsLookupFn,
          fetchFn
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
      const safeDetail = redactSecret(typeof errDetail === 'string' ? errDetail : JSON.stringify(errDetail), apiKey);
      const isAuthErr = res.status === 401 || res.status === 403;
      const isRetryable = helpers.isRetryableHttpStatus(res.status);
      throw helpers.createProviderError(`Gateway HTTP ${res.status}: ${safeDetail}`, {
        code: resolveHttpErrorCode(res.status),
        status: res.status,
        provider: 'gateway',
        fatal: isAuthErr,
        retryable: isRetryable,
        apiKey
      });
    }

    if (parsed === null) {
      throw helpers.createProviderError(`Gateway trả về phản hồi không phải JSON hợp lệ từ ${url}`, {
        code: 'PROVIDER_INVALID_JSON',
        provider: 'gateway',
        fatal: false,
        retryable: false,
        apiKey
      });
    }
    return parsed;
  } catch (err) {
    if (signal && signal.aborted) {
      throw createGatewayAbortError(
        err && err.message ? err.message : 'Gateway request aborted by caller',
        { cause: err, apiKey }
      );
    }
    if (err && (err.code === 'PROVIDER_TIMEOUT' || err.name === 'AbortError')) {
      throw helpers.createProviderError(`Gateway request timeout sau ${timeoutMs}ms`, {
        code: 'PROVIDER_TIMEOUT',
        provider: 'gateway',
        retryable: false,
        fatal: false,
        cause: err,
        apiKey
      });
    }
    if (err && err.code && err.provider === 'gateway') {
      throw err;
    }
    throw helpers.createProviderError(err && err.message ? err.message : String(err), {
      code: (err && err.code) || 'PROVIDER_ERROR',
      status: (err && (err.status || err.statusCode)) || null,
      provider: 'gateway',
      fatal: Boolean(err && err.fatal),
      retryable: Boolean(err && err.retryable),
      cause: err,
      apiKey
    });
  } finally {
    deadlineCtx.cleanup();
  }
}

async function downloadMediaBuffer(mediaUrl, {
  gatewayBaseUrl,
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadline = null,
  maxMediaBytes = DEFAULT_MAX_MEDIA_BYTES,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseDelayMs = undefined,
  dnsLookupFn = null,
  fetchFn = globalThis.fetch,
  sleepFn = null,
  rng = null,
  signal = null
}) {
  const safeUrl = validateMediaDownloadUrl(mediaUrl, gatewayBaseUrl);
  const effectiveDeadline = (typeof deadline === 'number' && Number.isFinite(deadline))
    ? deadline
    : (Date.now() + timeoutMs);
  const deadlineCtx = createDeadlineAbortContext(
    effectiveDeadline,
    signal,
    `Tải media từ gateway timeout sau ${timeoutMs}ms`,
    'Tải media bị hủy bởi caller',
    apiKey
  );

  try {
    let allowedAuthOrigin = null;
    if (apiKey && gatewayBaseUrl) {
      try {
        allowedAuthOrigin = new URL(gatewayBaseUrl).origin;
      } catch {}
    }

    const res = await helpers.fetchWithRetry(
      safeUrl,
      {
        method: 'GET',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: deadlineCtx.signal
      },
      {
        maxRetries,
        timeoutMs,
        deadline: effectiveDeadline,
        perRequestTimeoutMs: timeoutMs,
        baseDelayMs: retryBaseDelayMs,
        provider: 'gateway',
        apiKey,
        sleepFn,
        rng,
        fetchFn: (targetUrl, reqInit) => fetchWithValidatedRedirects(targetUrl, {
          method: reqInit.method,
          headers: reqInit.headers,
          signal: reqInit.signal,
          gatewayBaseUrl,
          allowedAuthOrigin,
          isGatewayRequest: false,
          dnsLookupFn,
          fetchFn
        })
      }
    );

    if (!res.ok) {
      const isAuthErr = res.status === 401 || res.status === 403;
      throw helpers.createProviderError(`Không thể tải media từ gateway (HTTP ${res.status})`, {
        code: resolveHttpErrorCode(res.status),
        status: res.status,
        provider: 'gateway',
        fatal: isAuthErr,
        retryable: helpers.isRetryableHttpStatus(res.status),
        apiKey
      });
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxMediaBytes) {
      throw helpers.createProviderError(`Kích thước media vượt quá giới hạn an toàn (${contentLength} > ${maxMediaBytes} bytes)`, {
        code: 'PROVIDER_MEDIA_TOO_LARGE',
        provider: 'gateway',
        fatal: false,
        retryable: false,
        apiKey
      });
    }

    const chunks = [];
    let total = 0;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxMediaBytes) {
          await reader.cancel().catch(() => {});
          throw helpers.createProviderError(`Kích thước media vượt quá giới hạn an toàn (${total} > ${maxMediaBytes} bytes)`, {
            code: 'PROVIDER_MEDIA_TOO_LARGE',
            provider: 'gateway',
            fatal: false,
            retryable: false,
            apiKey
          });
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks, total);
    }

    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength > maxMediaBytes) {
      throw helpers.createProviderError(`Kích thước media vượt quá giới hạn an toàn (${arrBuf.byteLength} > ${maxMediaBytes} bytes)`, {
        code: 'PROVIDER_MEDIA_TOO_LARGE',
        provider: 'gateway',
        fatal: false,
        retryable: false,
        apiKey
      });
    }
    return Buffer.from(arrBuf);
  } catch (err) {
    if (signal && signal.aborted) {
      throw createGatewayAbortError(
        err && err.message ? err.message : 'Tải media bị hủy bởi caller',
        { cause: err, apiKey }
      );
    }
    if (err && (err.code === 'PROVIDER_TIMEOUT' || err.name === 'AbortError')) {
      throw helpers.createProviderError(`Tải media từ gateway timeout sau ${timeoutMs}ms`, {
        code: 'PROVIDER_TIMEOUT',
        provider: 'gateway',
        retryable: false,
        fatal: false,
        cause: err,
        apiKey
      });
    }
    if (err && err.code && err.provider === 'gateway') {
      throw err;
    }
    throw helpers.createProviderError(err && err.message ? err.message : String(err), {
      code: (err && err.code) || 'PROVIDER_ERROR',
      status: (err && (err.status || err.statusCode)) || null,
      provider: 'gateway',
      fatal: Boolean(err && err.fatal),
      retryable: Boolean(err && err.retryable),
      cause: err,
      apiKey
    });
  } finally {
    deadlineCtx.cleanup();
  }
}

function mapRatioToImageSize(ratio, explicitSize = null) {
  if (explicitSize && typeof explicitSize === 'string') return explicitSize;
  const r = String(ratio || '16:9').trim();
  if (r === '9:16') return '1024x1536';
  if (r === '1:1') return '1024x1024';
  if (r === '4:5') return '1024x1280';
  return '1536x1024';
}

/**
 * Generate a still image via OpenAI/LiteLLM/Vercel AI Gateway compatible `POST /v1/images/generations`.
 */
async function generateImage(options = {}) {
  const {
    prompt,
    outputPath,
    model = 'gpt-image-1',
    ratio = '16:9',
    size = null,
    seenHashes = null
  } = options;

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('gateway.generateImage yêu cầu prompt hợp lệ.');
  }
  if (!outputPath) {
    throw new Error('gateway.generateImage yêu cầu outputPath.');
  }

  const cfg = getGatewayConfig(options);
  const baseUrl = validateGatewayUrl(cfg.rawUrl);
  const endpoint = joinGatewayPath(baseUrl, '/v1/images/generations');
  const deadline = Date.now() + cfg.timeoutMs;

  const payload = {
    model,
    prompt,
    n: 1,
    size: mapRatioToImageSize(ratio, size),
    response_format: 'b64_json'
  };

  const data = await gatewayJsonFetch(endpoint, {
    method: 'POST',
    headers: buildHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
    body: payload,
    timeoutMs: cfg.timeoutMs,
    deadline,
    maxRetries: cfg.maxRetries,
    retryBaseDelayMs: options.retryBaseDelayMs,
    apiKey: cfg.apiKey,
    gatewayBaseUrl: baseUrl,
    dnsLookupFn: options.dnsLookupFn,
    fetchFn: options.fetchFn,
    sleepFn: options.sleepFn,
    rng: options.rng,
    signal: options.signal
  });

  const first = (Array.isArray(data.data) && data.data[0]) || data;
  let buf = null;
  if (first && typeof first.b64_json === 'string' && first.b64_json.length > 0) {
    buf = Buffer.from(first.b64_json, 'base64');
  } else if (first && typeof first.url === 'string' && first.url.trim()) {
    buf = await downloadMediaBuffer(first.url, {
      gatewayBaseUrl: baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
      deadline,
      maxMediaBytes: cfg.maxMediaBytes,
      maxRetries: cfg.maxRetries,
      retryBaseDelayMs: options.retryBaseDelayMs,
      dnsLookupFn: options.dnsLookupFn,
      fetchFn: options.fetchFn,
      sleepFn: options.sleepFn,
      rng: options.rng,
      signal: options.signal
    });
  } else {
    throw new Error('Gateway /v1/images/generations không trả về b64_json hoặc url hợp lệ.');
  }

  if (!buf || buf.length < 32) {
    throw new Error(`Dữ liệu ảnh từ gateway quá nhỏ hoặc rỗng (${buf ? buf.length : 0} bytes).`);
  }

  const hash = crypto.createHash('md5').update(buf).digest('hex');
  if (seenHashes && seenHashes.has(hash)) {
    throw new Error(`Gateway trả về ảnh trùng MD5 (${hash.slice(0, 8)}).`);
  }

  lifecycle.writeFileAtomically(outputPath, buf);
  if (seenHashes) seenHashes.add(hash);

  console.log(`    [✓] [gateway/${model}] Đã lưu ảnh: ${outputPath} (${(buf.length / 1024).toFixed(1)} KB, MD5: ${hash.slice(0, 8)})`);
  return {
    path: outputPath,
    hash,
    size: buf.length,
    provider: 'gateway',
    model
  };
}

function extractVideoArtifact(resp) {
  if (!resp || typeof resp !== 'object') return { url: null, b64: null };
  const firstData = Array.isArray(resp.data) ? resp.data[0] : null;
  const output = resp.output && typeof resp.output === 'object' ? resp.output : null;
  const url = resp.video_url || resp.url || (output && (output.video_url || output.url)) || (firstData && (firstData.video_url || firstData.url)) || null;
  const b64 = resp.b64_json || (output && output.b64_json) || (firstData && firstData.b64_json) || null;
  return { url, b64 };
}

function buildVideoStatusUrl(baseUrl, statusPathTemplate, jobId) {
  const safeId = encodeURIComponent(String(jobId));
  if (statusPathTemplate.includes('{id}')) {
    return joinGatewayPath(baseUrl, statusPathTemplate.replace('{id}', safeId));
  }
  if (statusPathTemplate.includes('{jobId}')) {
    return joinGatewayPath(baseUrl, statusPathTemplate.replace('{jobId}', safeId));
  }
  return joinGatewayPath(baseUrl, `${statusPathTemplate.replace(/\/+$/, '')}/${safeId}`);
}

/**
 * Generate a video clip via async submit + poll + safe download + ffprobe validation.
 */
async function generateVideo(options = {}) {
  const {
    prompt,
    outputPath,
    model,
    ratio = '16:9',
    resolution = '720p',
    clipDuration = 8,
    seenVideoHashes = null
  } = options;

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('gateway.generateVideo yêu cầu prompt hợp lệ.');
  }
  if (!outputPath) {
    throw new Error('gateway.generateVideo yêu cầu outputPath.');
  }
  if (!model || typeof model !== 'string') {
    throw new Error('gateway.generateVideo yêu cầu chỉ định model (qua --model, storyboard, hoặc VIDEOGEN_DEFAULT_VIDEO_MODEL).');
  }

  const cfg = getGatewayConfig(options);
  const baseUrl = validateGatewayUrl(cfg.rawUrl);
  const submitUrl = joinGatewayPath(baseUrl, cfg.videoSubmitPath);
  const deadline = Date.now() + cfg.timeoutMs;

  const submitPayload = {
    model,
    prompt,
    aspect_ratio: ratio,
    resolution,
    duration: Number(clipDuration) || 8
  };

  const submitRes = await gatewayJsonFetch(submitUrl, {
    method: 'POST',
    headers: buildHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
    body: submitPayload,
    timeoutMs: cfg.timeoutMs,
    deadline,
    maxRetries: 0, // Never blindly re-POST non-idempotent paid video generation jobs on 5xx/network reset
    retryBaseDelayMs: options.retryBaseDelayMs,
    apiKey: cfg.apiKey,
    gatewayBaseUrl: baseUrl,
    dnsLookupFn: options.dnsLookupFn,
    fetchFn: options.fetchFn,
    sleepFn: options.sleepFn,
    rng: options.rng,
    signal: options.signal
  });

  let finalState = submitRes;
  let artifact = extractVideoArtifact(finalState);
  const statusStr = String(finalState.status || '').toLowerCase();

  if (['failed', 'error', 'cancelled', 'canceled', 'rejected'].includes(statusStr)) {
    const reason = redactSecret(finalState.error?.message || finalState.error || finalState.message || statusStr, cfg.apiKey);
    throw new Error(`Gateway video generation thất bại: ${reason}`);
  }

  if (!artifact.url && !artifact.b64) {
    const jobId = finalState.id || finalState.job_id || finalState.request_id;
    if (!jobId) {
      throw new Error('Gateway video submit không trả về job id hoặc URL video.');
    }

    const statusUrl = buildVideoStatusUrl(baseUrl, cfg.videoStatusPath, jobId);
    let reachedTerminalComplete = false;
    const sleepImpl = typeof options.sleepFn === 'function' ? options.sleepFn : null;

    while (Date.now() < deadline) {
      if (options.signal && options.signal.aborted) {
        throw createGatewayAbortError('Gateway video polling aborted by caller', {
          cause: options.signal.reason,
          apiKey: cfg.apiKey
        });
      }
      const remainingBeforeSleep = deadline - Date.now();
      if (remainingBeforeSleep <= 0) break;
      try {
        await helpers.sleepWithAbort(
          Math.min(cfg.pollIntervalMs, remainingBeforeSleep),
          options.signal,
          sleepImpl
        );
      } catch (sleepErr) {
        if (options.signal && options.signal.aborted) {
          throw createGatewayAbortError(
            sleepErr && sleepErr.message ? sleepErr.message : 'Gateway video polling aborted by caller',
            { cause: sleepErr, apiKey: cfg.apiKey }
          );
        }
        throw sleepErr;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;

      const perPollTimeoutMs = Math.max(1, Math.min(DEFAULT_POLL_REQUEST_TIMEOUT_MS, remainingMs));
      let pollRes;
      try {
        pollRes = await gatewayJsonFetch(statusUrl, {
          method: 'GET',
          headers: buildHeaders(cfg.apiKey),
          timeoutMs: perPollTimeoutMs,
          perRequestTimeoutMs: perPollTimeoutMs,
          deadline,
          maxRetries: cfg.maxRetries,
          retryBaseDelayMs: options.retryBaseDelayMs,
          apiKey: cfg.apiKey,
          gatewayBaseUrl: baseUrl,
          dnsLookupFn: options.dnsLookupFn,
          fetchFn: options.fetchFn,
          sleepFn: options.sleepFn,
          rng: options.rng,
          signal: options.signal
        });
      } catch (pollErr) {
        if (pollErr && pollErr.code === 'PROVIDER_TIMEOUT' && Date.now() >= deadline) {
          break;
        }
        if (pollErr && pollErr.retryable && !pollErr.fatal && Date.now() < deadline) {
          continue;
        }
        throw pollErr;
      }

      const pollStatus = String(pollRes.status || '').toLowerCase();
      if (['failed', 'error', 'cancelled', 'canceled', 'rejected'].includes(pollStatus)) {
        const reason = redactSecret(pollRes.error?.message || pollRes.error || pollRes.message || pollStatus, cfg.apiKey);
        throw new Error(`Gateway video job ${jobId} thất bại: ${reason}`);
      }

      artifact = extractVideoArtifact(pollRes);
      if (artifact.url || artifact.b64) {
        finalState = pollRes;
        break;
      }
      if (['completed', 'succeeded', 'done', 'ready'].includes(pollStatus)) {
        finalState = pollRes;
        reachedTerminalComplete = true;
        break;
      }
    }

    if (!artifact.url && !artifact.b64) {
      if (reachedTerminalComplete) {
        throw new Error(`Gateway video job ${jobId} hoàn tất (${finalState.status}) nhưng không trả về URL hoặc b64_json video.`);
      }
      throw helpers.createProviderError(`Timeout sau ${cfg.timeoutMs}ms khi chờ gateway video job ${jobId} hoàn tất.`, {
        code: 'PROVIDER_TIMEOUT',
        provider: 'gateway',
        retryable: false,
        fatal: false,
        apiKey: cfg.apiKey
      });
    }
  }

  let buf = null;
  if (artifact.b64) {
    buf = Buffer.from(artifact.b64, 'base64');
  } else if (artifact.url) {
    buf = await downloadMediaBuffer(artifact.url, {
      gatewayBaseUrl: baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
      deadline,
      maxMediaBytes: cfg.maxMediaBytes,
      maxRetries: cfg.maxRetries,
      retryBaseDelayMs: options.retryBaseDelayMs,
      dnsLookupFn: options.dnsLookupFn,
      fetchFn: options.fetchFn,
      sleepFn: options.sleepFn,
      rng: options.rng,
      signal: options.signal
    });
  }

  if (!buf || buf.length < 1000) {
    throw new Error(`Dữ liệu video từ gateway rỗng hoặc bị cắt ngắn (${buf ? buf.length : 0} bytes).`);
  }

  lifecycle.writeFileAtomically(outputPath, buf);

  const probe = probeVideoStream(outputPath, { minBytes: 1000 });
  if (!probe.valid) {
    try { fs.unlinkSync(outputPath); } catch {}
    throw new Error(`Video tải từ gateway không vượt qua kiểm định ffprobe (${probe.reason}): ${outputPath}`);
  }

  const hash = crypto.createHash('md5').update(buf).digest('hex');
  if (seenVideoHashes && seenVideoHashes.has(hash)) {
    try { fs.unlinkSync(outputPath); } catch {}
    throw new Error(`Gateway trả về video trùng MD5 (${hash.slice(0, 8)}).`);
  }
  if (seenVideoHashes) seenVideoHashes.add(hash);

  console.log(`    [✓] [gateway/${model}] Đã lưu & kiểm định video: ${outputPath} (${(probe.size / 1024 / 1024).toFixed(2)} MB, ${probe.width}x${probe.height}, ${probe.duration.toFixed(2)}s)`);
  return {
    path: outputPath,
    hash,
    size: probe.size,
    probe,
    provider: 'gateway',
    model
  };
}

function estimateBase64DecodedBytes(b64Str) {
  const cleaned = String(b64Str || '').replace(/\s+/g, '');
  let padding = 0;
  if (cleaned.endsWith('==')) padding = 2;
  else if (cleaned.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function validateVisionImageUrl(rawUrl, options = {}) {
  const trimmed = String(rawUrl || '').trim();
  const maxBytes = (typeof options.maxVisionImageBytes === 'number' && Number.isFinite(options.maxVisionImageBytes) && options.maxVisionImageBytes > 0)
    ? options.maxVisionImageBytes
    : DEFAULT_MAX_VISION_IMAGE_BYTES;

  if (!trimmed) {
    throw helpers.createProviderError('URL ảnh đầu vào cho generateText/Vision không được rỗng.', {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'gateway',
      fatal: false,
      retryable: false
    });
  }

  if (/^data:/i.test(trimmed)) {
    const match = trimmed.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
    if (!match) {
      throw helpers.createProviderError('Data URI ảnh Vision không hợp lệ (chỉ chấp nhận data:image/*;base64,...).', {
        code: 'PROVIDER_INVALID_INPUT',
        provider: 'gateway',
        fatal: false,
        retryable: false
      });
    }
    const decodedSize = estimateBase64DecodedBytes(match[2]);
    if (decodedSize > maxBytes) {
      throw helpers.createProviderError(
        `Kích thước ảnh Vision data URI vượt quá giới hạn an toàn (${decodedSize} > ${maxBytes} bytes).`,
        { code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gateway', fatal: false, retryable: false }
      );
    }
    return trimmed;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw helpers.createProviderError(`URL ảnh Vision không hợp lệ: "${trimmed}"`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'gateway',
      fatal: false,
      retryable: false
    });
  }

  if (parsed.username || parsed.password) {
    throw helpers.createProviderError('URL ảnh Vision không được chứa thông tin xác thực (credentials).', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'gateway',
      fatal: true,
      retryable: false
    });
  }

  const proto = parsed.protocol.toLowerCase();
  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHost(host);
  const allowLocal = Boolean(options.allowLocal);

  if (proto === 'http:') {
    if (!allowLocal || !loopback) {
      throw helpers.createProviderError(
        `Từ chối URL ảnh Vision qua HTTP không an toàn (chống SSRF): "${parsed.origin}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  } else if (proto === 'https:') {
    if (loopback && !allowLocal) {
      throw helpers.createProviderError(
        `Từ chối URL ảnh Vision trỏ tới loopback (chống SSRF): "${parsed.origin}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
    if (!loopback && isBlockedPrivateOrMetadataIp(host)) {
      throw helpers.createProviderError(
        `Từ chối URL ảnh Vision trỏ tới địa chỉ IP nội bộ/metadata (chống SSRF): "${parsed.hostname}"`,
        { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
      );
    }
  } else {
    throw helpers.createProviderError(
      `Từ chối giao thức URL ảnh Vision không hợp lệ (chống SSRF): "${proto}"`,
      { code: 'PROVIDER_SSRF_BLOCKED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  return parsed.toString();
}

function readSafeLocalVisionImage(rawPath, options = {}) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw helpers.createProviderError('Đường dẫn ảnh cục bộ cho Vision không hợp lệ.', {
      code: 'PROVIDER_PATH_REJECTED',
      provider: 'gateway',
      fatal: false,
      retryable: false
    });
  }

  const maxBytes = (typeof options.maxVisionImageBytes === 'number' && Number.isFinite(options.maxVisionImageBytes) && options.maxVisionImageBytes > 0)
    ? options.maxVisionImageBytes
    : DEFAULT_MAX_VISION_IMAGE_BYTES;

  const baseDir = options.baseDir ? path.resolve(options.baseDir) : config.PROJECT_DIR;
  const rawRoots = Array.isArray(options.allowedRoots) && options.allowedRoots.length > 0
    ? options.allowedRoots
    : [config.PROJECT_DIR, os.tmpdir()];
  const resolvedRoots = rawRoots
    .filter(r => typeof r === 'string' && r.trim())
    .map(r => path.resolve(r));
  const realRoots = resolvedRoots.map(r => {
    try {
      return fs.existsSync(r) ? fs.realpathSync(r) : r;
    } catch {
      return r;
    }
  });

  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseDir, trimmed);
  const logicalAllowed = resolvedRoots.some(root => config.isPathContained(root, abs))
    || realRoots.some(root => config.isPathContained(root, abs));
  if (!logicalAllowed) {
    throw helpers.createProviderError(
      `Từ chối đọc ảnh Vision ngoài thư mục được phép: "${trimmed}"`,
      { code: 'PROVIDER_PATH_REJECTED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  let realPath;
  try {
    realPath = fs.realpathSync(abs);
  } catch (err) {
    throw helpers.createProviderError(
      `Không tìm thấy hoặc không thể truy cập file ảnh Vision: "${trimmed}"`,
      { code: 'PROVIDER_FILE_NOT_FOUND', provider: 'gateway', fatal: false, retryable: false, cause: err }
    );
  }

  const realAllowed = realRoots.some(root => config.isPathContained(root, realPath));
  if (!realAllowed) {
    throw helpers.createProviderError(
      `Từ chối đọc ảnh Vision qua symlink thoát khỏi thư mục được phép: "${trimmed}"`,
      { code: 'PROVIDER_PATH_REJECTED', provider: 'gateway', fatal: true, retryable: false }
    );
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw helpers.createProviderError(
      `Đường dẫn ảnh Vision không phải file hợp lệ: "${trimmed}"`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gateway', fatal: false, retryable: false }
    );
  }

  const ext = path.extname(realPath).toLowerCase();
  if (!VISION_IMAGE_EXTS.has(ext)) {
    throw helpers.createProviderError(
      `Định dạng file ảnh Vision không được hỗ trợ ("${ext || 'none'}"): "${trimmed}"`,
      { code: 'PROVIDER_INVALID_INPUT', provider: 'gateway', fatal: false, retryable: false }
    );
  }

  if (stat.size > maxBytes) {
    throw helpers.createProviderError(
      `Kích thước file ảnh Vision vượt quá giới hạn an toàn (${stat.size} > ${maxBytes} bytes): "${path.basename(realPath)}"`,
      { code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gateway', fatal: false, retryable: false }
    );
  }

  let mime = VISION_MIME_BY_EXT[ext] || 'image/png';
  if (options.mimeType) {
    const requestedMime = String(options.mimeType).trim().toLowerCase();
    if (!/^image\/[a-z0-9.+-]+$/i.test(requestedMime)) {
      throw helpers.createProviderError(`MIME ảnh Vision không hợp lệ: "${requestedMime}"`, {
        code: 'PROVIDER_INVALID_INPUT',
        provider: 'gateway',
        fatal: false,
        retryable: false
      });
    }
    mime = requestedMime;
  }
  const b64 = fs.readFileSync(realPath).toString('base64');
  return `data:${mime};base64,${b64}`;
}

function buildVisionImagePart(img, options = {}) {
  const maxBytes = (typeof options.maxVisionImageBytes === 'number' && Number.isFinite(options.maxVisionImageBytes) && options.maxVisionImageBytes > 0)
    ? options.maxVisionImageBytes
    : DEFAULT_MAX_VISION_IMAGE_BYTES;

  if (typeof img === 'string') {
    const trimmed = img.trim();
    const isWinDrivePath = /^[a-zA-Z]:[\\/]/.test(trimmed);
    if (!isWinDrivePath && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
      const safeUrl = validateVisionImageUrl(trimmed, options);
      return { type: 'image_url', image_url: { url: safeUrl } };
    }
    const dataUri = readSafeLocalVisionImage(trimmed, options);
    return { type: 'image_url', image_url: { url: dataUri } };
  }
  if (img && typeof img === 'object') {
    if (img.url !== undefined && img.url !== null) {
      const safeUrl = validateVisionImageUrl(img.url, options);
      return { type: 'image_url', image_url: { url: safeUrl, ...(img.detail ? { detail: img.detail } : {}) } };
    }
    if (img.base64 !== undefined && img.base64 !== null) {
      const mime = String(img.mimeType || 'image/png').trim().toLowerCase();
      if (!/^image\/[a-z0-9.+-]+$/i.test(mime)) {
        throw helpers.createProviderError(`MIME ảnh Vision không hợp lệ: "${mime}"`, {
          code: 'PROVIDER_INVALID_INPUT',
          provider: 'gateway',
          fatal: false,
          retryable: false
        });
      }
      const decodedSize = estimateBase64DecodedBytes(img.base64);
      if (decodedSize > maxBytes) {
        throw helpers.createProviderError(
          `Kích thước ảnh Vision base64 vượt quá giới hạn an toàn (${decodedSize} > ${maxBytes} bytes).`,
          { code: 'PROVIDER_MEDIA_TOO_LARGE', provider: 'gateway', fatal: false, retryable: false }
        );
      }
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${img.base64}` } };
    }
    if (img.path !== undefined && img.path !== null) {
      const dataUri = readSafeLocalVisionImage(img.path, { ...options, mimeType: img.mimeType });
      return { type: 'image_url', image_url: { url: dataUri } };
    }
  }
  throw new Error('Định dạng ảnh đầu vào cho generateText/Vision không hợp lệ.');
}

/**
 * Generate text or multimodal vision completions via `POST /v1/chat/completions`.
 */
async function generateText(options = {}) {
  const {
    prompt = null,
    system = null,
    messages: explicitMessages = null,
    images = null,
    model = 'gpt-4o-mini',
    temperature = undefined,
    maxTokens = undefined,
    responseFormat = undefined
  } = options;

  const cfg = getGatewayConfig(options);
  const baseUrl = validateGatewayUrl(cfg.rawUrl);
  const endpoint = joinGatewayPath(baseUrl, '/v1/chat/completions');
  const deadline = Date.now() + cfg.timeoutMs;

  let messages;
  if (Array.isArray(explicitMessages) && explicitMessages.length > 0) {
    messages = explicitMessages;
  } else {
    if (!prompt && (!Array.isArray(images) || images.length === 0)) {
      throw new Error('gateway.generateText yêu cầu prompt, messages, hoặc images.');
    }
    messages = [];
    if (system) {
      messages.push({ role: 'system', content: String(system) });
    }
    if (Array.isArray(images) && images.length > 0) {
      const parts = [];
      if (prompt) parts.push({ type: 'text', text: String(prompt) });
      const visionOpts = {
        maxVisionImageBytes: cfg.maxVisionImageBytes,
        allowedRoots: options.allowedRoots,
        baseDir: options.baseDir,
        allowLocal: Boolean(options.allowLocal)
      };
      for (const img of images) {
        parts.push(buildVisionImagePart(img, visionOpts));
      }
      messages.push({ role: 'user', content: parts });
    } else {
      messages.push({ role: 'user', content: String(prompt) });
    }
  }

  const payload = {
    model,
    messages
  };
  if (typeof temperature === 'number') payload.temperature = temperature;
  if (typeof maxTokens === 'number') payload.max_tokens = maxTokens;
  if (responseFormat) payload.response_format = responseFormat;

  const data = await gatewayJsonFetch(endpoint, {
    method: 'POST',
    headers: buildHeaders(cfg.apiKey, { 'Content-Type': 'application/json' }),
    body: payload,
    timeoutMs: cfg.timeoutMs,
    deadline,
    maxRetries: cfg.maxRetries,
    retryBaseDelayMs: options.retryBaseDelayMs,
    apiKey: cfg.apiKey,
    gatewayBaseUrl: baseUrl,
    dnsLookupFn: options.dnsLookupFn,
    fetchFn: options.fetchFn,
    sleepFn: options.sleepFn,
    rng: options.rng,
    signal: options.signal
  });

  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const msg = choice && choice.message ? choice.message : null;
  let text = '';
  if (msg && typeof msg.content === 'string') {
    text = msg.content;
  } else if (msg && Array.isArray(msg.content)) {
    text = msg.content.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).join('');
  }

  return {
    text,
    message: msg,
    finishReason: choice ? choice.finish_reason : null,
    usage: data.usage || null,
    model: data.model || model,
    provider: 'gateway',
    raw: data
  };
}

async function healthCheck(options = {}) {
  const cfg = getGatewayConfig(options);
  if (!cfg.rawUrl) {
    return {
      id: 'gateway',
      configured: false,
      ready: false,
      hasApiKey: Boolean(cfg.apiKey),
      status: 'unconfigured',
      detail: 'Optional: set VIDEOGEN_GATEWAY_URL in .env to enable HTTP gateway provider'
    };
  }
  try {
    const validUrl = validateGatewayUrl(cfg.rawUrl);
    const origin = new URL(validUrl).origin;
    return {
      id: 'gateway',
      configured: true,
      ready: true,
      url: origin,
      hasApiKey: Boolean(cfg.apiKey),
      status: 'configured',
      detail: `Endpoint ${origin} (API key: ${cfg.apiKey ? 'set' : 'not set'})`
    };
  } catch (err) {
    return {
      id: 'gateway',
      configured: true,
      ready: false,
      hasApiKey: Boolean(cfg.apiKey),
      status: 'invalid_config',
      detail: redactSecret(err.message, cfg.apiKey)
    };
  }
}

function validateRequest(options = {}) {
  const cfg = getGatewayConfig(options);
  try {
    validateGatewayUrl(cfg.rawUrl);
  } catch (err) {
    throw helpers.createProviderError(`[Provider Config Error] ${err.message}`, {
      code: 'PROVIDER_CONFIG_ERROR',
      provider: 'gateway',
      fatal: true,
      retryable: false,
      cause: err,
      apiKey: cfg.apiKey
    });
  }
  if (options.modality === 'video' && (!options.model || typeof options.model !== 'string')) {
    throw helpers.createProviderError(
      '[Provider Config Error] gateway.generateVideo yêu cầu chỉ định model (qua --model, storyboard, hoặc VIDEOGEN_DEFAULT_VIDEO_MODEL).',
      {
        code: 'PROVIDER_CONFIG_ERROR',
        provider: 'gateway',
        fatal: true,
        retryable: false,
        apiKey: cfg.apiKey
      }
    );
  }
  return true;
}

const gatewayProvider = {
  id: 'gateway',
  name: 'HTTP AI Gateway (OpenAI / LiteLLM / Vercel AI Gateway)',
  requiresBridge: false,
  bridgeTabs: [],
  isPaid: true,
  capabilities: {
    image: true,
    video: true,
    video_ingredients: false,
    character_sheet: false,
    llm: true
  },
  validateGatewayUrl,
  validateMediaDownloadUrl,
  validateResolvedGatewayUrl,
  validateResolvedMediaDownloadUrl,
  buildVisionImagePart,
  DEFAULT_MAX_VISION_IMAGE_BYTES,
  validateRequest,
  redactSecret,
  getGatewayConfig,
  generateImage,
  generateVideo,
  generateText,
  healthCheck
};

module.exports = gatewayProvider;

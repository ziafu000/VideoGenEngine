/**
 * engine/providers/gateway.js: Zero-dependency HTTP AI Gateway Adapter (Node.js 20+ native fetch).
 *
 * Compatible with OpenAI-compatible endpoints, LiteLLM Proxy, Vercel AI Gateway, and OpenRouter:
 *   - Image: POST /v1/images/generations (b64_json or validated URL download)
 *   - Video: Async submit (POST /v1/videos/generations) + poll + validated download + ffprobe
 *   - LLM / Vision: POST /v1/chat/completions (text and multimodal image_url inputs)
 *
 * Security invariants:
 *   - Strict URL validation (https:// or loopback http://127.0.0.1|localhost|::1 only; blocks SSRF/metadata IPs)
 *   - API key (`VIDEOGEN_GATEWAY_API_KEY`) is NEVER logged, printed, or emitted in errors or cache hashes.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { probeVideoStream } = require('../compositor');

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_MAX_MEDIA_BYTES = 250 * 1024 * 1024; // 250 MB
const MAX_REDIRECT_HOPS = 5;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeHost(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function parseIpv6Hextets(rawHost) {
  const zoneStripped = String(rawHost || '').split('%')[0].toLowerCase();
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
  const h = normalizeHost(hostname);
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
    throw new Error('VIDEOGEN_GATEWAY_URL chưa được cấu hình. Hãy thiết lập VIDEOGEN_GATEWAY_URL trong .env (ví dụ https://ai-gateway.vercel.sh hoặc http://127.0.0.1:4000).');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`VIDEOGEN_GATEWAY_URL không hợp lệ: "${rawUrl}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('VIDEOGEN_GATEWAY_URL không được chứa thông tin xác thực (username/password) trong URL.');
  }

  const proto = parsed.protocol.toLowerCase();
  const host = normalizeHost(parsed.hostname);
  const loopback = isLoopbackHost(host);

  if (proto === 'http:') {
    if (!loopback) {
      throw new Error(`VIDEOGEN_GATEWAY_URL không an toàn: chỉ cho phép http:// trên loopback (127.0.0.1 / localhost), nhận được "${parsed.origin}". Dùng https:// cho gateway từ xa.`);
    }
  } else if (proto === 'https:') {
    if (!loopback && isBlockedPrivateOrMetadataIp(host)) {
      throw new Error(`VIDEOGEN_GATEWAY_URL bị từ chối vì trỏ tới địa chỉ IP nội bộ/metadata không an toàn: "${parsed.hostname}"`);
    }
  } else {
    throw new Error(`VIDEOGEN_GATEWAY_URL chỉ hỗ trợ giao thức https:// hoặc loopback http:// (nhận được "${proto}")`);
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
    throw new Error(`URL tải media từ gateway không hợp lệ: "${rawUrl}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL tải media từ gateway không được chứa credentials.');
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
      throw new Error(`Từ chối tải media qua HTTP không an toàn: "${parsed.origin}" (chỉ cho phép https:// hoặc cùng loopback gateway).`);
    }
  } else if (proto === 'https:') {
    if (loopback && !matchesGatewayOrigin) {
      throw new Error(`Từ chối tải media từ địa chỉ loopback khác origin (chống SSRF): "${parsed.origin}"`);
    }
    if (!loopback && isBlockedPrivateOrMetadataIp(host)) {
      throw new Error(`Từ chối tải media từ địa chỉ IP nội bộ/metadata (chống SSRF): "${parsed.hostname}"`);
    }
  } else {
    throw new Error(`Từ chối giao thức tải media không hợp lệ: "${proto}"`);
  }

  return parsed.toString();
}

/**
 * Redact API keys and Bearer tokens from any error message or diagnostic string.
 */
function redactSecret(text, apiKey = null) {
  let out = String(text || '');
  if (apiKey && typeof apiKey === 'string' && apiKey.trim().length > 0) {
    const trimmed = apiKey.trim();
    out = out.split(trimmed).join('[REDACTED]');
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-~+/=]{6,}/gi, '$1[REDACTED]');
  out = out.replace(/((?:sk|pk|vg|vck|litellm|api)[_-][A-Za-z0-9._-]{8,})/gi, '[REDACTED]');
  return out;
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

  const videoSubmitPath = options.videoSubmitPath || env.VIDEOGEN_GATEWAY_VIDEO_SUBMIT_PATH || '/v1/videos/generations';
  const videoStatusPath = options.videoStatusPath || env.VIDEOGEN_GATEWAY_VIDEO_STATUS_PATH || '/v1/videos/generations/{id}';

  return {
    rawUrl: rawUrl ? String(rawUrl).trim() : '',
    apiKey: apiKey ? String(apiKey).trim() : '',
    timeoutMs,
    pollIntervalMs,
    maxMediaBytes,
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
  maxRedirects = MAX_REDIRECT_HOPS
} = {}) {
  let currentUrl = initialUrl;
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

    const res = await fetch(currentUrl, {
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
      throw new Error(`Quá nhiều lượt chuyển hướng (redirect > ${maxRedirects}) từ gateway.`);
    }

    const nextUrl = new URL(location, currentUrl).toString();
    currentUrl = validateMediaDownloadUrl(nextUrl, gatewayBaseUrl);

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

  throw new Error(`Quá nhiều lượt chuyển hướng (redirect > ${maxRedirects}) từ gateway.`);
}

async function gatewayJsonFetch(url, { method = 'GET', headers = {}, body = undefined, timeoutMs = DEFAULT_TIMEOUT_MS, apiKey = '', gatewayBaseUrl = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const originBase = gatewayBaseUrl || new URL(url).origin;
    const res = await fetchWithValidatedRedirects(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      gatewayBaseUrl: originBase,
      allowedAuthOrigin: new URL(originBase).origin
    });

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
      const httpErr = new Error(`Gateway HTTP ${res.status}: ${safeDetail}`);
      httpErr.statusCode = res.status;
      if (res.status === 401 || res.status === 403) httpErr.fatal = true;
      throw httpErr;
    }

    if (parsed === null) {
      throw new Error(`Gateway trả về phản hồi không phải JSON hợp lệ từ ${url}`);
    }
    return parsed;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Gateway request timeout sau ${timeoutMs}ms`);
    }
    const wrapped = new Error(redactSecret(err && err.message ? err.message : String(err), apiKey));
    if (err && err.statusCode) wrapped.statusCode = err.statusCode;
    if (err && err.fatal) wrapped.fatal = true;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadMediaBuffer(mediaUrl, { gatewayBaseUrl, apiKey, timeoutMs, maxMediaBytes }) {
  const safeUrl = validateMediaDownloadUrl(mediaUrl, gatewayBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let allowedAuthOrigin = null;
    if (apiKey && gatewayBaseUrl) {
      try {
        allowedAuthOrigin = new URL(gatewayBaseUrl).origin;
      } catch {}
    }

    const res = await fetchWithValidatedRedirects(safeUrl, {
      method: 'GET',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: controller.signal,
      gatewayBaseUrl,
      allowedAuthOrigin
    });

    if (!res.ok) {
      throw new Error(`Không thể tải media từ gateway (HTTP ${res.status})`);
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxMediaBytes) {
      throw new Error(`Kích thước media vượt quá giới hạn an toàn (${contentLength} > ${maxMediaBytes} bytes)`);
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
          throw new Error(`Kích thước media vượt quá giới hạn an toàn (${total} > ${maxMediaBytes} bytes)`);
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks, total);
    }

    const arrBuf = await res.arrayBuffer();
    if (arrBuf.byteLength > maxMediaBytes) {
      throw new Error(`Kích thước media vượt quá giới hạn an toàn (${arrBuf.byteLength} > ${maxMediaBytes} bytes)`);
    }
    return Buffer.from(arrBuf);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Tải media từ gateway timeout sau ${timeoutMs}ms`);
    }
    throw new Error(redactSecret(err && err.message ? err.message : String(err), apiKey));
  } finally {
    clearTimeout(timer);
  }
}

function writeBufferAtomically(outputPath, buf) {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${outputPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, outputPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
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
    apiKey: cfg.apiKey,
    gatewayBaseUrl: baseUrl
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
      maxMediaBytes: cfg.maxMediaBytes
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

  writeBufferAtomically(outputPath, buf);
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
    apiKey: cfg.apiKey,
    gatewayBaseUrl: baseUrl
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
    const deadline = Date.now() + cfg.timeoutMs;
    let reachedTerminalComplete = false;

    while (Date.now() < deadline) {
      await sleep(cfg.pollIntervalMs);
      const pollRes = await gatewayJsonFetch(statusUrl, {
        method: 'GET',
        headers: buildHeaders(cfg.apiKey),
        timeoutMs: Math.min(cfg.timeoutMs, 30000),
        apiKey: cfg.apiKey,
        gatewayBaseUrl: baseUrl
      });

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
      throw new Error(`Timeout sau ${cfg.timeoutMs}ms khi chờ gateway video job ${jobId} hoàn tất.`);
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
      maxMediaBytes: cfg.maxMediaBytes
    });
  }

  if (!buf || buf.length < 1000) {
    throw new Error(`Dữ liệu video từ gateway rỗng hoặc bị cắt ngắn (${buf ? buf.length : 0} bytes).`);
  }

  writeBufferAtomically(outputPath, buf);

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

function buildVisionImagePart(img) {
  if (typeof img === 'string') {
    const trimmed = img.trim();
    if (trimmed.startsWith('data:') || trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return { type: 'image_url', image_url: { url: trimmed } };
    }
    // Local file path -> base64 data URI
    const abs = path.resolve(trimmed);
    const ext = path.extname(abs).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png');
    const b64 = fs.readFileSync(abs).toString('base64');
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } };
  }
  if (img && typeof img === 'object') {
    if (img.url) {
      return { type: 'image_url', image_url: { url: img.url, ...(img.detail ? { detail: img.detail } : {}) } };
    }
    if (img.base64) {
      const mime = img.mimeType || 'image/png';
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${img.base64}` } };
    }
    if (img.path) {
      const abs = path.resolve(img.path);
      const ext = path.extname(abs).toLowerCase();
      const mime = img.mimeType || (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png'));
      const b64 = fs.readFileSync(abs).toString('base64');
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } };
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
      for (const img of images) {
        parts.push(buildVisionImagePart(img));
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
    apiKey: cfg.apiKey,
    gatewayBaseUrl: baseUrl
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
    const configErr = new Error(`[Provider Config Error] ${redactSecret(err.message, cfg.apiKey)}`);
    configErr.fatal = true;
    throw configErr;
  }
  if (options.modality === 'video' && (!options.model || typeof options.model !== 'string')) {
    const modelErr = new Error('[Provider Config Error] gateway.generateVideo yêu cầu chỉ định model (qua --model, storyboard, hoặc VIDEOGEN_DEFAULT_VIDEO_MODEL).');
    modelErr.fatal = true;
    throw modelErr;
  }
  return true;
}

const gatewayProvider = {
  id: 'gateway',
  name: 'HTTP AI Gateway (OpenAI / LiteLLM / Vercel AI Gateway)',
  requiresBridge: false,
  bridgeTabs: [],
  capabilities: {
    image: true,
    video: true,
    video_ingredients: false,
    character_sheet: false,
    llm: true
  },
  validateGatewayUrl,
  validateMediaDownloadUrl,
  validateRequest,
  redactSecret,
  getGatewayConfig,
  generateImage,
  generateVideo,
  generateText,
  healthCheck
};

module.exports = gatewayProvider;

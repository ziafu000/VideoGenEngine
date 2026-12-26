'use strict';

/**
 * engine/providers/open_media.js: Zero-Dependency Keyless Open-Media Stock Provider.
 *
 * Fetches verified Public Domain / CC0 / CC-BY stock photos and video clips
 * via Node.js 20+ native `fetch` with zero API keys, zero Chrome CDP, and zero npm deps:
 *   - NASA Image and Video Library (`nasa`)
 *   - Wikimedia Commons (`wikimedia`)
 *   - Internet Archive (`archive`)
 *
 * Security & Compliance invariants:
 *   - `isPaid: false`, `requiresBridge: false`, `bridgeTabs: []`
 *   - Strict fail-closed license allowlist (`classifyOpenLicense`): accepts ONLY verified
 *     Public Domain / NASA / US Government / CC0 / CC-BY; rejects missing,
 *     unknown, NC, ND, SA / ShareAlike, Fair use, or All rights reserved (`OPEN_MEDIA_NO_LICENSED_MATCH`).
 *   - Strict SSRF-safe HTTPS URL & redirect validation across an explicit media host
 *     allowlist plus private/loopback/metadata IP and DNS-rebinding guards.
 *   - Bounded download size (`VIDEOGEN_OPEN_MEDIA_MAX_BYTES`, default 200 MB), atomic
 *     write + `ffprobe` validation (`probeVideoStream` / `probeImageStream`), MD5 dedupe,
 *     and deterministic `<asset>.attribution.json` sidecar persistence.
 */

const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns');
const config = require('../config');
const lifecycle = require('../lifecycle');
const { probeVideoStream, probeImageStream } = require('../compositor');
const catalog = require('./catalog');
const helpers = require('./helpers');

const USER_AGENT = 'VideoGenEngine/2.0 (open-source headless video engine)';
const DEFAULT_SOURCE_ORDER = Object.freeze(['nasa', 'wikimedia', 'archive']);
const SUPPORTED_SOURCES = Object.freeze(['auto', 'nasa', 'wikimedia', 'archive']);
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_MEDIA_BYTES = 200 * 1024 * 1024; // 200 MB
const DEFAULT_MAX_RETRIES = 2;
const MAX_REDIRECT_HOPS = 5;

const ALLOWED_HOST_SUFFIXES = Object.freeze([
  '.nasa.gov',
  '.wikimedia.org',
  '.archive.org'
]);
const ALLOWED_EXACT_HOSTS = new Set([
  'images-api.nasa.gov',
  'images-assets.nasa.gov',
  'images.nasa.gov',
  'commons.wikimedia.org',
  'upload.wikimedia.org',
  'archive.org'
]);

const NASA_LICENSE_URL = 'https://www.nasa.gov/nasa-brand-center/images-and-media/';

const RASTER_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const RASTER_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const TARGET_IMAGE_CODEC_BY_EXT = Object.freeze({
  '.png': 'png',
  '.jpg': 'mjpeg',
  '.jpeg': 'mjpeg',
  '.webp': 'webp'
});
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.ogv', '.mov']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/ogg', 'application/ogg', 'video/quicktime']);
const HARD_REJECT_LICENSE_REASONS = new Set(['non_commercial', 'no_derivatives', 'share_alike', 'restricted_license']);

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
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isBlockedIpAddress(hostname) {
  const h = stripIpv6Zone(normalizeHost(hostname));
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(n => parseInt(n, 10));
    return isBlockedIpv4Parts(parts);
  }
  if (ipVer === 6) {
    const hextets = parseIpv6Hextets(h);
    if (!hextets) return true;
    if (hextets.every(x => x === 0)) return true; // ::
    const isIpv6Loopback = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
      hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0 &&
      hextets[6] === 0 && hextets[7] === 1;
    if (isIpv6Loopback) return true;
    if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((hextets[0] & 0xff00) === 0xff00) return true; // ff00::/8
    const embedded = extractEmbeddedIpv4Parts(hextets);
    if (embedded) return isBlockedIpv4Parts(embedded);
  }
  return false;
}

function isAllowedOpenMediaHost(hostname) {
  const h = normalizeHost(hostname);
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return false;
  if (net.isIP(stripIpv6Zone(h))) return false;
  if (ALLOWED_EXACT_HOSTS.has(h)) return true;
  return ALLOWED_HOST_SUFFIXES.some(suffix => h.endsWith(suffix) && h.length > suffix.length);
}

/**
 * Validate an outbound Open-Media URL syntactically against SSRF:
 *   - Strictly `https://` only
 *   - Zero embedded credentials
 *   - Rejects IP literals, loopback, private, and metadata hosts
 *   - Enforces explicit NASA / Wikimedia Commons / Internet Archive host allowlist
 */
function validateOpenMediaUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw helpers.createProviderError(`Invalid open-media URL: "${rawUrl}"`, {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'open-media',
      fatal: true,
      retryable: false
    });
  }

  if (parsed.username || parsed.password) {
    throw helpers.createProviderError('Open-media URL must not contain embedded credentials.', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'open-media',
      fatal: true,
      retryable: false
    });
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:') {
    throw helpers.createProviderError(
      `Refusing non-HTTPS open-media URL "${parsed.origin}" (SSRF guard: strictly https:// only).`,
      {
        code: 'PROVIDER_SSRF_BLOCKED',
        provider: 'open-media',
        fatal: true,
        retryable: false
      }
    );
  }

  const host = normalizeHost(parsed.hostname);
  if (isBlockedIpAddress(host) || host === 'localhost' || host.endsWith('.localhost')) {
    throw helpers.createProviderError(
      `Refusing private/loopback/metadata open-media host "${parsed.hostname}" (SSRF guard).`,
      {
        code: 'PROVIDER_SSRF_BLOCKED',
        provider: 'open-media',
        fatal: true,
        retryable: false
      }
    );
  }

  if (!isAllowedOpenMediaHost(host)) {
    throw helpers.createProviderError(
      `Refusing untrusted open-media host "${parsed.hostname}" (only NASA, Wikimedia Commons, and Internet Archive HTTPS hosts are permitted).`,
      {
        code: 'PROVIDER_SSRF_BLOCKED',
        provider: 'open-media',
        fatal: true,
        retryable: false
      }
    );
  }

  return parsed.toString();
}

async function assertSafeResolvedOpenMediaHost(parsedUrl, { dnsLookupFn = null, checkLiveDns = false } = {}) {
  const host = normalizeHost(parsedUrl && parsedUrl.hostname);
  if (!host) {
    throw helpers.createProviderError('Open-media URL missing hostname.', {
      code: 'PROVIDER_SSRF_BLOCKED',
      provider: 'open-media',
      fatal: true,
      retryable: false
    });
  }

  if (typeof dnsLookupFn !== 'function' && !checkLiveDns) {
    return [];
  }

  const lookup = typeof dnsLookupFn === 'function'
    ? dnsLookupFn
    : ((h, opts) => dns.promises.lookup(h, opts));

  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const dnsErrCode = String((err && err.code) || (err && err.cause && err.cause.code) || '').toUpperCase();
    const isTransient = helpers.RETRYABLE_NETWORK_CODES.has(dnsErrCode);
    throw helpers.createProviderError(
      `DNS lookup failed for open-media host "${parsedUrl.hostname}": ${err && err.message ? err.message : String(err)}`,
      {
        code: 'PROVIDER_DNS_ERROR',
        provider: 'open-media',
        fatal: false,
        retryable: isTransient,
        cause: err
      }
    );
  }

  const list = Array.isArray(records) ? records : (records && records.address ? [records] : []);
  for (const rec of list) {
    const addr = stripIpv6Zone(normalizeHost(rec && rec.address));
    if (!addr) continue;
    if (isBlockedIpAddress(addr)) {
      throw helpers.createProviderError(
        `Refusing open-media connection (DNS-rebinding SSRF guard): "${parsedUrl.hostname}" resolved to blocked IP "${addr}".`,
        {
          code: 'PROVIDER_SSRF_BLOCKED',
          provider: 'open-media',
          fatal: true,
          retryable: false
        }
      );
    }
  }
  return list;
}

function stripHtmlTags(raw) {
  return String(raw || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&copy;|&#169;|&#x0*a9;/gi, '©')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strict fail-closed license allowlist classifier.
 *
 * Accepts ONLY explicitly verified open licenses:
 *   - Public Domain (`PD`, `Public domain`, `US Government`, `NASA`, `PDM 1.0`)
 *   - `CC0` / `CC0 1.0`
 *   - `CC-BY` (`CC BY 1.0/2.0/2.5/3.0/4.0`)
 *
 * Rejects missing/unknown licenses, Non-Commercial (`NC`), No-Derivatives (`ND`),
 * ShareAlike (`SA` / `CC-BY-SA`), `Fair use`, `All rights reserved`, and
 * unverified/copyrighted terms.
 *
 * @param {string|null|undefined} rawLicense
 * @param {string|null} [source=null]
 * @returns {{ allowed: boolean, normalized: string|null, reason: string }}
 */
function classifyOpenLicense(rawLicense, source = null) {
  if (rawLicense === undefined || rawLicense === null) {
    return { allowed: false, normalized: null, reason: 'missing_license' };
  }
  const cleaned = stripHtmlTags(rawLicense);
  if (!cleaned) {
    return { allowed: false, normalized: null, reason: 'missing_license' };
  }

  const lower = cleaned.toLowerCase();
  const srcLower = source ? String(source).trim().toLowerCase() : '';

  // 1. Explicit fail-closed rejections (checked BEFORE allow patterns)
  if (
    /\b(?:non[- ]?commercial|nc)\b/i.test(lower) ||
    /(?:^|[\s/_\-])by[- ]?nc(?=$|[\s/_\-.])/i.test(lower) ||
    /(?:^|[\s/_\-])nc[- ]?(?:sa|nd)(?=$|[\s/_\-.])/i.test(lower)
  ) {
    return { allowed: false, normalized: null, reason: 'non_commercial' };
  }

  if (
    /\b(?:no[- ]?deriv(?:ative)?s?|nd)\b/i.test(lower) ||
    /(?:^|[\s/_\-])by[- ]?nd(?=$|[\s/_\-.])/i.test(lower) ||
    /(?:^|[\s/_\-])(?:nc|by)[- ]?nd(?=$|[\s/_\-.])/i.test(lower)
  ) {
    return { allowed: false, normalized: null, reason: 'no_derivatives' };
  }

  if (
    /\bshare[- ]?alike\b/i.test(lower) ||
    /\bsa\b/i.test(lower) ||
    /(?:^|[\s/_\-])(?:by|nc|cc)[- ]?sa(?=$|[\s/_\-.])/i.test(lower) ||
    /creativecommons\.org\/licenses\/[^/\s]*sa(?:\/|$)/i.test(lower)
  ) {
    return { allowed: false, normalized: null, reason: 'share_alike' };
  }

  if (
    /©|\(\s*c\s*\)/i.test(lower) ||
    /\b(?:not|never|outside|non|isn't|isnt|aren't|arent|cannot|can't|cant|may\s+not(?:\s+be)?|might\s+not(?:\s+be)?|no\s+longer)\b(?:\s+(?:be|in|a|an|the|under|verified|confirmed|considered|deemed|part|of|as|for|to)){0,4}\s+(?:public\s*domain|pd\b|pd[- ]|u\.?s\.?\s*(?:federal\s+)?gov(?:ernment)?|nasa(?:\s+public\s+domain)?|cc[\s-]*0|cc[\s-]*by|creative\s+commons)/i.test(lower) ||
    /all\s+rights?\s+reserved/i.test(lower) ||
    /\bfair\s+use\b/i.test(lower) ||
    /\bpermission\s+required\b/i.test(lower) ||
    /\beditorial\s+use\s+only\b/i.test(lower) ||
    /\bin\s+copyright\b/i.test(lower) ||
    /\brestricted\b/i.test(lower) ||
    /\bunknown\b/i.test(lower) ||
    /\bcopyrighted\b/i.test(lower) ||
    /\b(?:pending|unverified|uncertain|disputed)\b/i.test(lower)
  ) {
    return { allowed: false, normalized: null, reason: 'restricted_license' };
  }

  // Reject generic "copyright" unless explicitly stating "no (known) copyright (restrictions)"
  if (/\bcopyright\b/i.test(lower) && !/\bno\s+(?:known\s+)?copyright\b/i.test(lower)) {
    return { allowed: false, normalized: null, reason: 'restricted_license' };
  }

  // 2. Explicit allowlist patterns
  // 2a. CC0 / Public Domain Dedication
  if (
    /\bcc[\s-]*0(?:[\s-]*1\.0)?\b/i.test(lower) ||
    /creativecommons\.org\/publicdomain\/zero\/1\.0/i.test(lower) ||
    /\bpublic\s+domain\s+dedication\b/i.test(lower)
  ) {
    return { allowed: true, normalized: 'CC0 1.0', reason: 'verified_cc0' };
  }

  // 2b. NASA / US Government / Public Domain
  const isNasaPd = (
    /^nasa\s+public\s+domain\.?$/i.test(cleaned) ||
    /\bpd[- ]?usgov[- ]?nasa\b/i.test(lower) ||
    (srcLower === 'nasa' && /^nasa\.?$/i.test(cleaned))
  );
  if (isNasaPd) {
    return { allowed: true, normalized: 'NASA Public Domain', reason: 'verified_public_domain' };
  }

  if (
    /\bpublic\s*domain\b/i.test(lower) ||
    /creativecommons\.org\/publicdomain\/mark\/1\.0/i.test(lower) ||
    /\bpdm[\s-]*1\.0\b/i.test(lower) ||
    /^(?:works?\s+of\s+(?:the\s+)?)?u\.?s\.?\s*(?:federal\s+)?gov(?:ernment)?(?:\s+works?)?(?:\s+public\s+domain)?\.?$/i.test(cleaned) ||
    /^pd\.?$/i.test(cleaned) ||
    /\bpd[- ](?:usgov|us|old|self|author|ineligible|shape|textlogo|art|nasa|gov|1923|1996|expired|user)[a-z0-9-]*\b/i.test(lower) ||
    /\bno\s+(?:known\s+)?copyright(?:\s+restrictions?)?\b/i.test(lower)
  ) {
    const label = (srcLower === 'nasa' || /\bnasa\b/i.test(lower)) ? 'NASA Public Domain' : 'Public Domain';
    return { allowed: true, normalized: label, reason: 'verified_public_domain' };
  }

  // 2c. CC BY
  const ccByUrlMatch = lower.match(/creativecommons\.org\/licenses\/by\/(1\.0|2\.0|2\.5|3\.0|4\.0)(?:\/|$)/i);
  if (ccByUrlMatch) {
    return { allowed: true, normalized: `CC BY ${ccByUrlMatch[1]}`, reason: 'verified_cc_by' };
  }
  const ccByTextMatch = lower.match(/\bcc[\s-]*by(?:[\s-]*(1\.0|2\.0|2\.5|3\.0|4\.0))?\b/i);
  if (ccByTextMatch) {
    const ver = ccByTextMatch[1] ? ` ${ccByTextMatch[1]}` : '';
    return { allowed: true, normalized: `CC BY${ver}`, reason: 'verified_cc_by' };
  }

  return { allowed: false, normalized: null, reason: 'unverified_license' };
}

/**
 * Strip prompt cleanliness guardrails, audio directives, beat timestamps, and aspect-ratio
 * framing boilerplate so open-media keyword search queries contain crisp visual subjects.
 */
function cleanSearchQuery(rawPrompt) {
  let text = String(rawPrompt || '').trim();
  if (!text) return '';

  // Remove AUDIO: ... directives and guardrail blocks
  text = text
    .replace(/\bAUDIO\s*:[\s\S]*$/i, ' ')
    .replace(/\bCLEAN\s+FOOTAGE\s+ONLY\b[^.]*\.?/gi, ' ')
    .replace(/\bSTRICTLY\s+NO\s+(?:VOICE|SPEECH|DIALOGUE|ON-SCREEN\s+TEXT|TEXT|SUBTITLES|CAPTIONS|WATERMARK|LOGO)\b[^.]*\.?/gi, ' ')
    .replace(/\bNO\s+(?:VOICE|SPEECH|DIALOGUE|MUSIC|ON-SCREEN\s+TEXT|TEXT|SUBTITLES|CAPTIONS|WATERMARK|LOGO|TITLE\s+BANNER|TOP\s+HEADER)\b\.?/gi, ' ')
    .replace(/\[\s*\d+(?:\.\d+)?\s*s?\s*[-–—]\s*\d+(?:\.\d+)?\s*s?\s*\]\s*:?/gi, ' ')
    .replace(/\b(?:Widescreen|Vertical|Square|Portrait|Horizontal)\s+(?:16:9|9:16|1:1|4:5)(?:\s+[a-z]+){0,3}\s+framing\s*:?/gi, ' ')
    .replace(/\b(?:16:9|9:16|1:1|4:5)\b/g, ' ')
    .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';
  const words = text.split(' ').filter(Boolean);
  return words.slice(0, 10).join(' ').slice(0, 120).trim();
}

function validateSafeOpenMediaId(rawId, label = 'open_media_id') {
  const str = String(rawId || '').trim();
  if (!str) {
    throw helpers.createProviderError(`Invalid ${label}: must be a non-empty string.`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'open-media',
      fatal: true,
      retryable: false
    });
  }
  if (str.includes('\0') || str.includes('\\') || str.includes('..')) {
    throw helpers.createProviderError(`Unsafe ${label} rejected (null byte or path traversal): "${str.replace(/\0/g, '\\0')}"`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'open-media',
      fatal: true,
      retryable: false
    });
  }
  return str;
}

/**
 * Resolve source order and optional pinned asset ID from `shot.open_media_id` or `model`.
 * Supports:
 *   - Search mode: `auto` (default `['nasa', 'wikimedia', 'archive']`), `nasa`, `wikimedia`, `archive`
 *   - Pinned mode: `nasa:<nasa_id>`, `wikimedia:File:<name>`, `archive:<identifier>` (or `archive:<identifier>/<file>`)
 */
function parseOpenMediaSelector(options = {}) {
  const shot = options.shot && typeof options.shot === 'object' ? options.shot : {};
  const rawPinned = typeof options.openMediaId === 'string' && options.openMediaId.trim()
    ? options.openMediaId.trim()
    : (typeof shot.open_media_id === 'string' && shot.open_media_id.trim() ? shot.open_media_id.trim() : null);

  const rawModelCandidate = (options.modelSpec && options.modelSpec.raw)
    || options.model
    || options.modelId
    || 'auto';
  const rawModel = String(rawModelCandidate || 'auto').trim();

  const parsePrefixedPin = (token, label) => {
    const safe = validateSafeOpenMediaId(token, label);
    const colonIdx = safe.indexOf(':');
    if (colonIdx <= 0) return null;
    const prefix = safe.slice(0, colonIdx).trim().toLowerCase();
    const rest = safe.slice(colonIdx + 1).trim();
    if (!DEFAULT_SOURCE_ORDER.includes(prefix)) return null;
    if (!rest) {
      throw helpers.createProviderError(`Invalid ${label} "${safe}": missing asset identifier after "${prefix}:".`, {
        code: 'PROVIDER_INVALID_INPUT',
        provider: 'open-media',
        fatal: true,
        retryable: false
      });
    }
    return { source: prefix, assetId: rest };
  };

  // 1. Explicit `shot.open_media_id` takes precedence
  if (rawPinned) {
    const parsedPin = parsePrefixedPin(rawPinned, 'open_media_id');
    if (parsedPin) {
      return {
        mode: 'pinned',
        sources: [parsedPin.source],
        pinnedSource: parsedPin.source,
        pinnedId: parsedPin.assetId
      };
    }
    // Allow unprefixed open_media_id ONLY if model explicitly pins a single source
    const lowerModel = rawModel.toLowerCase();
    if (DEFAULT_SOURCE_ORDER.includes(lowerModel)) {
      const safeId = validateSafeOpenMediaId(rawPinned, 'open_media_id');
      return {
        mode: 'pinned',
        sources: [lowerModel],
        pinnedSource: lowerModel,
        pinnedId: safeId
      };
    }
    throw helpers.createProviderError(
      `Invalid open_media_id "${rawPinned}": expected prefix "nasa:<id>", "wikimedia:File:<name>", or "archive:<identifier>".`,
      {
        code: 'PROVIDER_INVALID_INPUT',
        provider: 'open-media',
        fatal: true,
        retryable: false
      }
    );
  }

  // 2. Pinned selector passed via `model` (e.g. `nasa:PIA12345`, `wikimedia:File:Foo.jpg`, `archive:apollo11`)
  const modelPin = parsePrefixedPin(rawModel, 'model');
  if (modelPin) {
    return {
      mode: 'pinned',
      sources: [modelPin.source],
      pinnedSource: modelPin.source,
      pinnedId: modelPin.assetId
    };
  }

  // 3. Source selector (`auto`, `nasa`, `wikimedia`, `archive`)
  const normSource = rawModel.toLowerCase();
  if (!normSource || normSource === 'auto') {
    return {
      mode: 'search',
      sources: [...DEFAULT_SOURCE_ORDER],
      pinnedSource: null,
      pinnedId: null
    };
  }
  if (DEFAULT_SOURCE_ORDER.includes(normSource)) {
    return {
      mode: 'search',
      sources: [normSource],
      pinnedSource: null,
      pinnedId: null
    };
  }

  throw helpers.createProviderError(
    `Unsupported open-media source/model "${rawModel}". Expected "auto", "nasa", "wikimedia", "archive", or a pinned ID ("nasa:<id>", "wikimedia:File:<name>", "archive:<identifier>").`,
    {
      code: 'PROVIDER_CONFIG_ERROR',
      provider: 'open-media',
      fatal: true,
      retryable: false
    }
  );
}

function getOpenMediaConfig(options = {}) {
  const env = options.env || process.env;
  const rawTimeout = options.timeoutMs !== undefined ? options.timeoutMs : env.VIDEOGEN_HTTP_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0
    ? Math.floor(Number(rawTimeout))
    : DEFAULT_TIMEOUT_MS;

  const rawMaxBytes = options.maxMediaBytes !== undefined ? options.maxMediaBytes : env.VIDEOGEN_OPEN_MEDIA_MAX_BYTES;
  const maxMediaBytes = Number.isFinite(Number(rawMaxBytes)) && Number(rawMaxBytes) > 0
    ? Math.floor(Number(rawMaxBytes))
    : DEFAULT_MAX_MEDIA_BYTES;

  const rawRetries = options.maxRetries !== undefined ? options.maxRetries : DEFAULT_MAX_RETRIES;
  const maxRetries = Number.isFinite(Number(rawRetries)) && Number(rawRetries) >= 0
    ? Math.floor(Number(rawRetries))
    : DEFAULT_MAX_RETRIES;

  return { timeoutMs, maxMediaBytes, maxRetries };
}

async function fetchOpenMediaWithRedirects(initialUrl, {
  headers = {},
  signal = undefined,
  maxRedirects = MAX_REDIRECT_HOPS,
  dnsLookupFn = null,
  fetchFn = globalThis.fetch
} = {}) {
  const checkLiveDns = fetchFn === globalThis.fetch;
  let currentUrl = validateOpenMediaUrl(initialUrl);
  await assertSafeResolvedOpenMediaHost(new URL(currentUrl), { dnsLookupFn, checkLiveDns });

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetchFn(currentUrl, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        ...headers
      },
      redirect: 'manual',
      signal
    });

    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return { res, finalUrl: currentUrl };
    }

    const location = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('location')
      : null;
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    if (!location) {
      return { res, finalUrl: currentUrl };
    }
    if (hop === maxRedirects) {
      throw helpers.createProviderError(`Too many redirects (> ${maxRedirects}) while fetching open-media URL.`, {
        code: 'PROVIDER_TOO_MANY_REDIRECTS',
        provider: 'open-media',
        fatal: false,
        retryable: false
      });
    }

    const nextUrl = new URL(location, currentUrl).toString();
    currentUrl = validateOpenMediaUrl(nextUrl);
    await assertSafeResolvedOpenMediaHost(new URL(currentUrl), { dnsLookupFn, checkLiveDns });
  }

  throw helpers.createProviderError(`Too many redirects (> ${maxRedirects}) while fetching open-media URL.`, {
    code: 'PROVIDER_TOO_MANY_REDIRECTS',
    provider: 'open-media',
    fatal: false,
    retryable: false
  });
}

async function openMediaJsonFetch(url, ctx) {
  const safeUrl = validateOpenMediaUrl(url);
  const res = await helpers.fetchWithRetry(
    safeUrl,
    {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': USER_AGENT
      },
      signal: ctx.signal
    },
    {
      maxRetries: ctx.maxRetries,
      timeoutMs: ctx.timeoutMs,
      deadline: ctx.deadline,
      baseDelayMs: ctx.retryBaseDelayMs,
      provider: 'open-media',
      sleepFn: ctx.sleepFn,
      rng: ctx.rng,
      fetchFn: async (targetUrl, reqInit) => {
        const out = await fetchOpenMediaWithRedirects(targetUrl, {
          headers: reqInit.headers,
          signal: reqInit.signal,
          dnsLookupFn: ctx.dnsLookupFn,
          fetchFn: ctx.fetchFn
        });
        return out.res;
      }
    }
  );

  const text = await res.text();
  if (!res.ok) {
    throw helpers.createProviderError(`Open-media API HTTP ${res.status}: ${text.slice(0, 240)}`, {
      code: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_HTTP_ERROR',
      status: res.status,
      provider: 'open-media',
      fatal: false,
      retryable: helpers.isRetryableHttpStatus(res.status)
    });
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    throw helpers.createProviderError(`Open-media API returned invalid JSON from ${safeUrl}`, {
      code: 'PROVIDER_INVALID_JSON',
      provider: 'open-media',
      fatal: false,
      retryable: false,
      cause: err
    });
  }
}

async function openMediaDownloadBuffer(mediaUrl, ctx) {
  const safeUrl = validateOpenMediaUrl(mediaUrl);
  const res = await helpers.fetchWithRetry(
    safeUrl,
    {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
      signal: ctx.signal
    },
    {
      maxRetries: ctx.maxRetries,
      timeoutMs: ctx.timeoutMs,
      deadline: ctx.deadline,
      baseDelayMs: ctx.retryBaseDelayMs,
      provider: 'open-media',
      sleepFn: ctx.sleepFn,
      rng: ctx.rng,
      fetchFn: async (targetUrl, reqInit) => {
        const out = await fetchOpenMediaWithRedirects(targetUrl, {
          headers: reqInit.headers,
          signal: reqInit.signal,
          dnsLookupFn: ctx.dnsLookupFn,
          fetchFn: ctx.fetchFn
        });
        return out.res;
      }
    }
  );

  if (!res.ok) {
    throw helpers.createProviderError(`Open-media download failed (HTTP ${res.status})`, {
      code: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_HTTP_ERROR',
      status: res.status,
      provider: 'open-media',
      fatal: false,
      retryable: helpers.isRetryableHttpStatus(res.status)
    });
  }

  const contentLength = Number((res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0) || 0);
  if (contentLength > ctx.maxMediaBytes) {
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel().catch(() => {});
    }
    throw helpers.createProviderError(
      `Open-media download exceeds max size limit (${contentLength} > ${ctx.maxMediaBytes} bytes).`,
      {
        code: 'PROVIDER_MEDIA_TOO_LARGE',
        provider: 'open-media',
        fatal: false,
        retryable: false
      }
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
      if (total > ctx.maxMediaBytes) {
        await reader.cancel().catch(() => {});
        throw helpers.createProviderError(
          `Open-media download exceeds max size limit (${total} > ${ctx.maxMediaBytes} bytes).`,
          {
            code: 'PROVIDER_MEDIA_TOO_LARGE',
            provider: 'open-media',
            fatal: false,
            retryable: false
          }
        );
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  const arrBuf = await res.arrayBuffer();
  if (arrBuf.byteLength > ctx.maxMediaBytes) {
    throw helpers.createProviderError(
      `Open-media download exceeds max size limit (${arrBuf.byteLength} > ${ctx.maxMediaBytes} bytes).`,
      {
        code: 'PROVIDER_MEDIA_TOO_LARGE',
        provider: 'open-media',
        fatal: false,
        retryable: false
      }
    );
  }
  return Buffer.from(arrBuf);
}

// ============================================================================
// Source Resolvers: NASA, Wikimedia Commons, Internet Archive
// ============================================================================

function normalizeNasaManifestUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = normalizeHost(parsed.hostname);
    const isAllowedNasaHost = host === 'images-assets.nasa.gov'
      || host === 'images-api.nasa.gov'
      || host === 'images.nasa.gov'
      || (host.endsWith('.nasa.gov') && host.length > '.nasa.gov'.length && !net.isIP(stripIpv6Zone(host)));
    if (
      parsed.protocol.toLowerCase() === 'http:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      isAllowedNasaHost
    ) {
      parsed.protocol = 'https:';
      return parsed.toString();
    }
  } catch {}
  return trimmed;
}

function pickNasaAssetUrls(manifestItems, modality) {
  const urls = (Array.isArray(manifestItems) ? manifestItems : [])
    .map(entry => {
      if (typeof entry === 'string') return normalizeNasaManifestUrl(entry);
      return entry && typeof entry.href === 'string' ? normalizeNasaManifestUrl(entry.href) : '';
    })
    .filter(Boolean);

  const ordered = [];
  const addUnique = (u) => {
    if (u && !ordered.includes(u)) ordered.push(u);
  };

  if (modality === 'video') {
    const mp4s = urls.filter(u => /\.mp4(?:$|\?)/i.test(u));
    addUnique(mp4s.find(u => /~large\.mp4(?:$|\?)/i.test(u)));
    addUnique(mp4s.find(u => /~medium\.mp4(?:$|\?)/i.test(u)));
    addUnique(mp4s.find(u => /~small\.mp4(?:$|\?)/i.test(u)));
    addUnique(mp4s.find(u => /~mobile\.mp4(?:$|\?)/i.test(u)));
    addUnique(mp4s.find(u => /~preview\.mp4(?:$|\?)/i.test(u)));
    addUnique(mp4s.find(u => /~orig\.mp4(?:$|\?)/i.test(u)));
    for (const u of mp4s) addUnique(u);
    return ordered;
  }

  const imgs = urls.filter(u => /\.(?:png|jpe?g|webp)(?:$|\?)/i.test(u));
  addUnique(imgs.find(u => /~large\.(?:png|jpe?g|webp)(?:$|\?)/i.test(u)));
  addUnique(imgs.find(u => /~medium\.(?:png|jpe?g|webp)(?:$|\?)/i.test(u)));
  addUnique(imgs.find(u => /~orig\.(?:png|jpe?g|webp)(?:$|\?)/i.test(u)));
  addUnique(imgs.find(u => !/~thumb\./i.test(u)));
  for (const u of imgs) addUnique(u);
  return ordered;
}

async function resolveNasaCandidates({ modality, query, pinnedId, ctx, rejected, sourceErrors = [] }) {
  const mediaType = modality === 'video' ? 'video' : 'image';
  const searchUrl = pinnedId
    ? `https://images-api.nasa.gov/search?nasa_id=${encodeURIComponent(pinnedId)}`
    : `https://images-api.nasa.gov/search?q=${encodeURIComponent(query)}&media_type=${mediaType}&page_size=10`;

  const searchJson = await openMediaJsonFetch(searchUrl, ctx);
  const items = (searchJson && searchJson.collection && Array.isArray(searchJson.collection.items))
    ? searchJson.collection.items
    : [];

  const candidates = [];
  for (const item of items) {
    const meta = Array.isArray(item && item.data) && item.data[0] ? item.data[0] : null;
    if (!meta || !meta.nasa_id) continue;
    if (meta.media_type && meta.media_type !== mediaType) continue;

    const explicitRights = meta.rights || meta.license || null;
    const rawLicense = explicitRights ? String(explicitRights) : 'NASA Public Domain';
    const lic = classifyOpenLicense(rawLicense, 'nasa');
    if (!lic.allowed) {
      rejected.push({ source: 'nasa', asset_id: meta.nasa_id, raw_license: rawLicense, reason: lic.reason });
      continue;
    }

    const assetManifestUrl = (typeof item.href === 'string' && item.href.trim())
      ? normalizeNasaManifestUrl(item.href)
      : `https://images-api.nasa.gov/asset/${encodeURIComponent(meta.nasa_id)}`;
    let manifestJson;
    try {
      manifestJson = await openMediaJsonFetch(assetManifestUrl, ctx);
    } catch (err) {
      if (err && (err.code === 'PROVIDER_SSRF_BLOCKED' || err.fatal === true)) {
        throw err;
      }
      sourceErrors.push({
        source: 'nasa',
        asset_id: String(meta.nasa_id),
        code: err && err.code,
        message: err && err.message ? err.message : String(err)
      });
      continue;
    }
    const manifestItems = Array.isArray(manifestJson)
      ? manifestJson
      : (manifestJson && manifestJson.collection && Array.isArray(manifestJson.collection.items)
        ? manifestJson.collection.items
        : []);

    const assetUrls = pickNasaAssetUrls(manifestItems, modality);
    if (assetUrls.length === 0) continue;

    candidates.push({
      source: 'nasa',
      asset_id: String(meta.nasa_id),
      title: stripHtmlTags(meta.title || meta.nasa_id),
      creator: stripHtmlTags(meta.photographer || meta.secondary_creator || meta.center || 'NASA') || 'NASA',
      license: lic.normalized,
      license_url: NASA_LICENSE_URL,
      source_url: `https://images.nasa.gov/details/${encodeURIComponent(meta.nasa_id)}`,
      media_type: modality,
      download_url: assetUrls[0],
      ...(assetUrls.length > 1 ? { fallback_download_urls: assetUrls.slice(1) } : {})
    });
  }

  return candidates;
}

function classifyWikimediaLicense(extmetadata) {
  const ext = extmetadata && typeof extmetadata === 'object' ? extmetadata : {};
  const shortName = ext.LicenseShortName && ext.LicenseShortName.value ? String(ext.LicenseShortName.value) : '';
  const licenseTag = ext.License && ext.License.value ? String(ext.License.value) : '';
  const usageTerms = ext.UsageTerms && ext.UsageTerms.value ? String(ext.UsageTerms.value) : '';
  const licenseUrl = ext.LicenseUrl && ext.LicenseUrl.value ? String(ext.LicenseUrl.value) : '';

  const textCandidates = [shortName, licenseTag, usageTerms].filter(v => stripHtmlTags(v).length > 0);

  // Defense-in-depth: if ANY metadata field signals NC/ND/SA/restricted, fail closed immediately
  for (const field of [...textCandidates, licenseUrl]) {
    if (!field) continue;
    const probe = classifyOpenLicense(field, 'wikimedia');
    if (!probe.allowed && HARD_REJECT_LICENSE_REASONS.has(probe.reason)) {
      return { ...probe, licenseUrl };
    }
  }

  for (const field of [...textCandidates, licenseUrl]) {
    if (!field) continue;
    const res = classifyOpenLicense(field, 'wikimedia');
    if (res.allowed) {
      return { ...res, licenseUrl };
    }
  }

  return {
    allowed: false,
    normalized: null,
    reason: textCandidates.length === 0 && !licenseUrl ? 'missing_license' : 'unverified_license',
    licenseUrl
  };
}

async function resolveWikimediaCandidates({ modality, query, pinnedId, ctx, rejected }) {
  let apiUrl;
  if (pinnedId) {
    const title = /^file:/i.test(pinnedId) ? pinnedId : `File:${pinnedId}`;
    apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&titles=${encodeURIComponent(title)}&prop=imageinfo&iiprop=url|mime|extmetadata|size`;
  } else {
    const filetypeFilter = modality === 'video' ? 'filetype:video ' : 'filetype:bitmap ';
    const gsrsearch = `${filetypeFilter}${query}`.trim();
    apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch=${encodeURIComponent(gsrsearch)}&prop=imageinfo&iiprop=url|mime|extmetadata|size`;
  }

  const data = await openMediaJsonFetch(apiUrl, ctx);
  const rawPages = data && data.query && data.query.pages ? data.query.pages : [];
  const pages = Array.isArray(rawPages) ? rawPages : Object.values(rawPages);

  const candidates = [];
  for (const page of pages) {
    if (!page || page.missing) continue;
    const info = Array.isArray(page.imageinfo) && page.imageinfo[0] ? page.imageinfo[0] : null;
    if (!info || !info.url) continue;

    const mime = String(info.mime || '').trim().toLowerCase();
    const urlPathExt = (() => {
      try { return path.extname(new URL(info.url).pathname).toLowerCase(); } catch { return ''; }
    })();

    if (modality === 'image') {
      if (mime && !RASTER_IMAGE_MIMES.has(mime) && !RASTER_IMAGE_EXTS.has(urlPathExt)) continue;
    } else {
      if (mime && !VIDEO_MIMES.has(mime) && !VIDEO_EXTS.has(urlPathExt)) continue;
    }

    const ext = info.extmetadata || {};
    const lic = classifyWikimediaLicense(ext);
    if (!lic.allowed) {
      rejected.push({
        source: 'wikimedia',
        asset_id: page.title || 'unknown',
        raw_license: stripHtmlTags((ext.LicenseShortName && ext.LicenseShortName.value) || (ext.LicenseUrl && ext.LicenseUrl.value) || ''),
        reason: lic.reason
      });
      continue;
    }

    const rawTitle = (ext.ObjectName && ext.ObjectName.value) || String(page.title || '').replace(/^File:/i, '');
    const rawCreator = (ext.Artist && ext.Artist.value) || (ext.Credit && ext.Credit.value) || 'Wikimedia Commons contributor';
    const cleanLicenseUrl = lic.licenseUrl && /^https?:\/\//i.test(lic.licenseUrl.trim())
      ? lic.licenseUrl.trim()
      : '';

    candidates.push({
      source: 'wikimedia',
      asset_id: String(page.title || pinnedId || ''),
      title: stripHtmlTags(rawTitle) || String(page.title || ''),
      creator: stripHtmlTags(rawCreator) || 'Wikimedia Commons contributor',
      license: lic.normalized,
      license_url: cleanLicenseUrl,
      source_url: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(String(page.title || ''))}`,
      media_type: modality,
      download_url: String(info.url).trim()
    });
  }

  return candidates;
}

function encodeArchiveFilePath(fileName) {
  const raw = String(fileName || '').replace(/^\/+/, '');
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  const parts = raw.split('/');
  if (parts.some(seg => seg === '' || seg === '.' || seg === '..')) return null;
  return parts.map(seg => encodeURIComponent(seg)).join('/');
}

function pickArchiveFile(files, modality, pinnedFile = null) {
  const list = Array.isArray(files) ? files : [];
  if (pinnedFile) {
    const exact = list.find(f => f && typeof f.name === 'string' && f.name === pinnedFile);
    return exact || null;
  }

  if (modality === 'video') {
    const mp4s = list.filter(f => f && typeof f.name === 'string' && /\.mp4$/i.test(f.name) && !/_thumb/i.test(f.name));
    if (mp4s.length > 0) {
      const h264 = mp4s.find(f => /h\.?264|mpeg4/i.test(String(f.format || '')));
      return h264 || mp4s[0];
    }
    const webms = list.filter(f => f && typeof f.name === 'string' && /\.webm$/i.test(f.name) && !/_thumb/i.test(f.name));
    return webms[0] || null;
  }

  const imgs = list.filter(f => (
    f &&
    typeof f.name === 'string' &&
    /\.(?:jpe?g|png|webp)$/i.test(f.name) &&
    !/(?:__ia_thumb|_thumb)\./i.test(f.name)
  ));
  return imgs[0] || null;
}

function classifyArchiveLicense(meta) {
  const licenseUrl = meta && meta.licenseurl ? String(meta.licenseurl) : '';
  const rights = meta && meta.rights ? String(meta.rights) : '';
  const fields = [licenseUrl, rights].filter(v => stripHtmlTags(v).length > 0);

  for (const field of fields) {
    const probe = classifyOpenLicense(field, 'archive');
    if (!probe.allowed && HARD_REJECT_LICENSE_REASONS.has(probe.reason)) {
      return { ...probe, licenseUrl };
    }
  }
  for (const field of fields) {
    const res = classifyOpenLicense(field, 'archive');
    if (res.allowed) {
      return { ...res, licenseUrl };
    }
  }

  return {
    allowed: false,
    normalized: null,
    reason: fields.length === 0 ? 'missing_license' : 'unverified_license',
    licenseUrl
  };
}

async function resolveArchiveCandidates({ modality, query, pinnedId, ctx, rejected, sourceErrors = [] }) {
  let itemSpecs = [];
  if (pinnedId) {
    const slashIdx = pinnedId.indexOf('/');
    const identifier = slashIdx > 0 ? pinnedId.slice(0, slashIdx) : pinnedId;
    const pinnedFile = slashIdx > 0 ? pinnedId.slice(slashIdx + 1) : null;
    itemSpecs = [{ identifier, pinnedFile }];
  } else {
    const mediaType = modality === 'video' ? 'movies' : 'image';
    const qExpr = `(${query}) AND mediatype:(${mediaType})`;
    const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=licenseurl&fl[]=rights&rows=10&page=1&output=json`;
    const searchJson = await openMediaJsonFetch(searchUrl, ctx);
    const docs = (searchJson && searchJson.response && Array.isArray(searchJson.response.docs))
      ? searchJson.response.docs
      : [];

    for (const doc of docs) {
      if (!doc || !doc.identifier) continue;
      const preCheck = classifyArchiveLicense(doc);
      if (!preCheck.allowed && HARD_REJECT_LICENSE_REASONS.has(preCheck.reason)) {
        rejected.push({
          source: 'archive',
          asset_id: String(doc.identifier),
          raw_license: String(doc.licenseurl || doc.rights || ''),
          reason: preCheck.reason
        });
        continue;
      }
      itemSpecs.push({ identifier: String(doc.identifier), pinnedFile: null });
    }
  }

  const candidates = [];
  for (const spec of itemSpecs) {
    const metaUrl = `https://archive.org/metadata/${encodeURIComponent(spec.identifier)}`;
    let metaJson;
    try {
      metaJson = await openMediaJsonFetch(metaUrl, ctx);
    } catch (err) {
      if (err && (err.code === 'PROVIDER_SSRF_BLOCKED' || err.fatal === true)) {
        throw err;
      }
      sourceErrors.push({
        source: 'archive',
        asset_id: String(spec.identifier),
        code: err && err.code,
        message: err && err.message ? err.message : String(err)
      });
      continue;
    }
    const meta = (metaJson && metaJson.metadata) || {};

    const lic = classifyArchiveLicense(meta);
    if (!lic.allowed) {
      rejected.push({
        source: 'archive',
        asset_id: spec.identifier,
        raw_license: String(meta.licenseurl || meta.rights || ''),
        reason: lic.reason
      });
      continue;
    }

    const chosenFile = pickArchiveFile(metaJson && metaJson.files, modality, spec.pinnedFile);
    if (!chosenFile) continue;

    const encodedFile = encodeArchiveFilePath(chosenFile.name);
    if (!encodedFile) continue;

    const downloadUrl = `https://archive.org/download/${encodeURIComponent(spec.identifier)}/${encodedFile}`;
    const rawCreator = Array.isArray(meta.creator) ? meta.creator.join(', ') : (meta.creator || 'Internet Archive contributor');

    candidates.push({
      source: 'archive',
      asset_id: spec.pinnedFile ? `${spec.identifier}/${chosenFile.name}` : String(spec.identifier),
      title: stripHtmlTags(meta.title || spec.identifier),
      creator: stripHtmlTags(rawCreator) || 'Internet Archive contributor',
      license: lic.normalized,
      license_url: lic.licenseUrl && /^https?:\/\//i.test(lic.licenseUrl.trim()) ? lic.licenseUrl.trim() : '',
      source_url: `https://archive.org/details/${encodeURIComponent(spec.identifier)}`,
      media_type: modality,
      download_url: downloadUrl
    });
  }

  return candidates;
}

// ============================================================================
// Attribution Sidecars & Atomic Media Finalization
// ============================================================================

function getAttributionSidecarPath(assetPath) {
  return `${path.resolve(String(assetPath))}.attribution.json`;
}

function buildAttributionRecord(candidate, fetchedAt = new Date().toISOString()) {
  return {
    provider: 'open-media',
    source: String(candidate.source || ''),
    asset_id: String(candidate.asset_id || ''),
    title: String(candidate.title || ''),
    creator: String(candidate.creator || ''),
    license: String(candidate.license || ''),
    license_url: String(candidate.license_url || ''),
    source_url: String(candidate.source_url || ''),
    media_type: String(candidate.media_type || ''),
    fetched_at: fetchedAt
  };
}

function writeAttributionSidecar(assetPath, record) {
  const sidecarPath = getAttributionSidecarPath(assetPath);
  lifecycle.writeFileAtomically(sidecarPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return sidecarPath;
}

function readAttributionSidecar(assetPath) {
  if (!assetPath) return null;
  const sidecarPath = getAttributionSidecarPath(assetPath);
  if (!fs.existsSync(sidecarPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.provider === 'open-media') {
      return parsed;
    }
  } catch {}
  return null;
}

function removeAttributionSidecar(assetPath) {
  if (!assetPath) return false;
  const sidecarPath = getAttributionSidecarPath(assetPath);
  try {
    if (fs.existsSync(sidecarPath)) {
      fs.unlinkSync(sidecarPath);
      return true;
    }
  } catch {}
  return false;
}

function isExistingFile(filePath) {
  try {
    return Boolean(filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile());
  } catch {
    return false;
  }
}

function resolveShotExtensionsForAttribution(shot, storyboard) {
  if (storyboard && typeof storyboard === 'object') {
    const modality = catalog.inferModality(shot || {}, storyboard);
    return modality === 'image' ? ['.png'] : ['.mp4'];
  }
  const s = shot && typeof shot === 'object' ? shot : {};
  const explicitModality = s.modality || s.type;
  if (typeof explicitModality === 'string') {
    const norm = explicitModality.trim().toLowerCase();
    if (norm === 'image') return ['.png'];
    if (norm === 'video') return ['.mp4'];
  }
  if (!s.flow_prompt && s.image_prompt) return ['.png'];
  return ['.mp4', '.png'];
}

function collectAttributionsFromDir(renderDir, shots = [], options = {}) {
  if (!renderDir || !fs.existsSync(renderDir)) return [];
  const records = [];
  const seenFiles = new Set();
  const storyboard = options && options.storyboard && typeof options.storyboard === 'object'
    ? options.storyboard
    : null;

  const tryReadForShot = (shotId, exts) => {
    for (const ext of exts) {
      const assetPath = path.join(renderDir, `${shotId}${ext}`);
      if (!isExistingFile(assetPath)) continue;
      const sidecar = getAttributionSidecarPath(assetPath);
      if (seenFiles.has(sidecar)) continue;
      const rec = readAttributionSidecar(assetPath);
      if (rec) {
        seenFiles.add(sidecar);
        records.push({ shot_id: shotId, ...rec });
      }
    }
  };

  if (Array.isArray(shots) && shots.length > 0) {
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i] || {};
      const rawId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
      const shotId = config.sanitizeIdentifier(rawId, `shot_${i + 1}`);
      const exts = resolveShotExtensionsForAttribution(s, storyboard);
      tryReadForShot(shotId, exts);
    }
    return records;
  }

  try {
    const entries = fs.readdirSync(renderDir)
      .filter(f => f.endsWith('.attribution.json'))
      .sort();
    for (const file of entries) {
      const baseAsset = file.replace(/\.attribution\.json$/, '');
      const assetPath = path.join(renderDir, baseAsset);
      if (!isExistingFile(assetPath)) continue;
      const fullSidecar = getAttributionSidecarPath(assetPath);
      if (seenFiles.has(fullSidecar)) continue;
      const parsed = readAttributionSidecar(assetPath);
      if (parsed) {
        const shotId = path.basename(baseAsset, path.extname(baseAsset));
        seenFiles.add(fullSidecar);
        records.push({ shot_id: shotId, ...parsed });
      }
    }
  } catch {}

  return records;
}

function getImageDownloadExt(urlStr) {
  try {
    const ext = path.extname(new URL(urlStr).pathname).toLowerCase();
    if (RASTER_IMAGE_EXTS.has(ext)) return ext;
  } catch {}
  return '.img';
}

function isNonMp4VideoUrl(urlStr) {
  try {
    const ext = path.extname(new URL(urlStr).pathname).toLowerCase();
    return ext === '.webm' || ext === '.ogv' || ext === '.ogg' || ext === '.mov';
  } catch {
    return false;
  }
}

async function materializeMediaCandidate(candidate, { outputPath, modality, seenHashes, seenVideoHashes, ctx }) {
  const buf = await openMediaDownloadBuffer(candidate.download_url, ctx);
  if (!buf || buf.length < 32) {
    throw helpers.createProviderError(`Downloaded open-media file is empty or too small (${buf ? buf.length : 0} bytes).`, {
      code: 'PROVIDER_INVALID_MEDIA',
      provider: 'open-media',
      fatal: false,
      retryable: false
    });
  }

  lifecycle.assertSafeWriteTarget(outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const targetExt = path.extname(outputPath).toLowerCase() || (modality === 'video' ? '.mp4' : '.png');
  const tmpExt = modality === 'video'
    ? (isNonMp4VideoUrl(candidate.download_url) ? path.extname(new URL(candidate.download_url).pathname).toLowerCase() : '.mp4')
    : getImageDownloadExt(candidate.download_url);
  const tmpRaw = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.tmp.${process.pid}.${Date.now()}${tmpExt}`
  );
  const tmpNormalized = path.join(
    path.dirname(outputPath),
    `.${path.basename(outputPath)}.norm.${process.pid}.${Date.now()}${modality === 'video' ? '.mp4' : targetExt}`
  );

  try {
    fs.writeFileSync(tmpRaw, buf);
    let finalTmp = tmpRaw;

    if (modality === 'video') {
      const rawProbe = probeVideoStream(tmpRaw, { minBytes: 512 });
      if (!rawProbe.valid) {
        throw helpers.createProviderError(`Downloaded open-media video failed ffprobe validation: ${rawProbe.reason}`, {
          code: 'PROVIDER_INVALID_MEDIA',
          provider: 'open-media',
          fatal: false,
          retryable: false
        });
      }

      if (tmpExt !== '.mp4' && targetExt === '.mp4') {
        lifecycle.runExecFileSync('ffmpeg', [
          '-nostdin', '-y',
          '-i', config.toWinPath(tmpRaw),
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-movflags', '+faststart',
          config.toWinPath(tmpNormalized)
        ], { stdio: ['ignore', 'ignore', 'pipe'], timeoutKind: 'ffmpeg' });
        const normProbe = probeVideoStream(tmpNormalized, { minBytes: 512 });
        if (!normProbe.valid) {
          throw helpers.createProviderError(`Normalized open-media MP4 failed ffprobe validation: ${normProbe.reason}`, {
            code: 'PROVIDER_INVALID_MEDIA',
            provider: 'open-media',
            fatal: false,
            retryable: false
          });
        }
        finalTmp = tmpNormalized;
      }

      const finalProbe = probeVideoStream(finalTmp, { minBytes: 512 });
      const md5 = await helpers.hashFileMd5Stream(finalTmp);
      if (seenVideoHashes && seenVideoHashes.has(md5)) {
        const dupErr = helpers.createProviderError(`Duplicate video MD5 detected (${md5}) for open-media asset "${candidate.asset_id}".`, {
          code: 'OPEN_MEDIA_DUPLICATE_HASH',
          provider: 'open-media',
          fatal: false,
          retryable: false
        });
        throw dupErr;
      }

      fs.renameSync(finalTmp, outputPath);
      if (seenVideoHashes) seenVideoHashes.add(md5);

      const attribution = buildAttributionRecord(candidate);
      const attributionPath = writeAttributionSidecar(outputPath, attribution);

      return {
        path: outputPath,
        md5,
        width: finalProbe.width,
        height: finalProbe.height,
        duration: finalProbe.duration,
        provider: 'open-media',
        source: candidate.source,
        asset_id: candidate.asset_id,
        license: candidate.license,
        attribution,
        attributionPath
      };
    }

    const imgProbe = probeImageStream(tmpRaw);
    if (!imgProbe.valid) {
      throw helpers.createProviderError(`Downloaded open-media image failed ffprobe validation: ${imgProbe.reason}`, {
        code: 'PROVIDER_INVALID_MEDIA',
        provider: 'open-media',
        fatal: false,
        retryable: false
      });
    }

    let finalImgProbe = imgProbe;
    const expectedCodec = TARGET_IMAGE_CODEC_BY_EXT[targetExt] || null;
    const actualCodec = String(imgProbe.codec || '').trim().toLowerCase();
    if (expectedCodec && actualCodec !== expectedCodec) {
      lifecycle.runExecFileSync('ffmpeg', [
        '-nostdin', '-y',
        '-i', config.toWinPath(tmpRaw),
        '-frames:v', '1',
        config.toWinPath(tmpNormalized)
      ], { stdio: ['ignore', 'ignore', 'pipe'], timeoutKind: 'ffmpeg' });
      const normImgProbe = probeImageStream(tmpNormalized);
      if (!normImgProbe.valid || String(normImgProbe.codec || '').trim().toLowerCase() !== expectedCodec) {
        throw helpers.createProviderError(
          `Normalized open-media image failed ffprobe validation: ${normImgProbe.reason || `expected ${expectedCodec}, got ${normImgProbe.codec}`}`,
          {
            code: 'PROVIDER_INVALID_MEDIA',
            provider: 'open-media',
            fatal: false,
            retryable: false
          }
        );
      }
      finalTmp = tmpNormalized;
      finalImgProbe = normImgProbe;
    }

    const md5 = await helpers.hashFileMd5Stream(finalTmp);
    if (seenHashes && seenHashes.has(md5)) {
      throw helpers.createProviderError(`Duplicate image MD5 detected (${md5}) for open-media asset "${candidate.asset_id}".`, {
        code: 'OPEN_MEDIA_DUPLICATE_HASH',
        provider: 'open-media',
        fatal: false,
        retryable: false
      });
    }

    fs.renameSync(finalTmp, outputPath);
    if (seenHashes) seenHashes.add(md5);

    const attribution = buildAttributionRecord(candidate);
    const attributionPath = writeAttributionSidecar(outputPath, attribution);

    return {
      path: outputPath,
      md5,
      width: finalImgProbe.width,
      height: finalImgProbe.height,
      provider: 'open-media',
      source: candidate.source,
      asset_id: candidate.asset_id,
      license: candidate.license,
      attribution,
      attributionPath
    };
  } finally {
    for (const tmp of [tmpRaw, tmpNormalized]) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

async function resolveAndFetchOpenMedia(modality, options = {}) {
  const {
    prompt = '',
    outputPath,
    seenHashes = null,
    seenVideoHashes = null,
    fetchFn = globalThis.fetch,
    dnsLookupFn = null,
    sleepFn = null,
    rng = null,
    retryBaseDelayMs = undefined,
    signal = null
  } = options;

  if (!outputPath) {
    throw helpers.createProviderError(`open-media.${modality === 'video' ? 'generateVideo' : 'generateImage'} requires outputPath.`, {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'open-media',
      fatal: true,
      retryable: false
    });
  }

  const selector = parseOpenMediaSelector(options);
  const query = selector.mode === 'pinned' ? selector.pinnedId : cleanSearchQuery(prompt);
  if (selector.mode === 'search' && !query) {
    throw helpers.createProviderError('open-media search requires a non-empty prompt or pinned shot.open_media_id.', {
      code: 'PROVIDER_INVALID_INPUT',
      provider: 'open-media',
      fatal: false,
      retryable: false
    });
  }

  const cfg = getOpenMediaConfig(options);
  const ctx = {
    timeoutMs: cfg.timeoutMs,
    deadline: Date.now() + cfg.timeoutMs,
    maxMediaBytes: cfg.maxMediaBytes,
    maxRetries: cfg.maxRetries,
    retryBaseDelayMs,
    fetchFn,
    dnsLookupFn,
    sleepFn,
    rng,
    signal
  };

  const rejected = [];
  const sourceErrors = [];
  let duplicateSkipped = 0;

  for (const source of selector.sources) {
    let candidates = [];
    try {
      if (source === 'nasa') {
        candidates = await resolveNasaCandidates({
          modality,
          query,
          pinnedId: selector.mode === 'pinned' ? selector.pinnedId : null,
          ctx,
          rejected,
          sourceErrors
        });
      } else if (source === 'wikimedia') {
        candidates = await resolveWikimediaCandidates({
          modality,
          query,
          pinnedId: selector.mode === 'pinned' ? selector.pinnedId : null,
          ctx,
          rejected
        });
      } else if (source === 'archive') {
        candidates = await resolveArchiveCandidates({
          modality,
          query,
          pinnedId: selector.mode === 'pinned' ? selector.pinnedId : null,
          ctx,
          rejected,
          sourceErrors
        });
      }
    } catch (err) {
      // Fail closed immediately on SSRF or fatal config errors
      if (err && (err.code === 'PROVIDER_SSRF_BLOCKED' || err.fatal === true)) {
        throw err;
      }
      sourceErrors.push({ source, message: err && err.message ? err.message : String(err) });
      continue;
    }

    for (const candidate of candidates) {
      const candidateUrls = [
        candidate.download_url,
        ...(Array.isArray(candidate.fallback_download_urls) ? candidate.fallback_download_urls : [])
      ].filter(Boolean);
      let lastCandidateErr = null;

      for (let urlIdx = 0; urlIdx < candidateUrls.length; urlIdx++) {
        const variant = urlIdx === 0
          ? candidate
          : { ...candidate, download_url: candidateUrls[urlIdx] };
        try {
          return await materializeMediaCandidate(variant, {
            outputPath,
            modality,
            seenHashes,
            seenVideoHashes,
            ctx
          });
        } catch (err) {
          if (err && (err.code === 'PROVIDER_SSRF_BLOCKED' || err.fatal === true)) {
            throw err;
          }
          lastCandidateErr = err;
          if (err && err.code === 'PROVIDER_MEDIA_TOO_LARGE' && urlIdx + 1 < candidateUrls.length) {
            continue;
          }
          break;
        }
      }

      if (lastCandidateErr) {
        if (lastCandidateErr.code === 'OPEN_MEDIA_DUPLICATE_HASH') {
          duplicateSkipped++;
          if (selector.mode === 'pinned') {
            throw lastCandidateErr;
          }
          continue;
        }
        if (lastCandidateErr.code === 'PROVIDER_MEDIA_TOO_LARGE' && selector.mode === 'pinned') {
          throw lastCandidateErr;
        }
        sourceErrors.push({
          source: candidate.source,
          asset_id: candidate.asset_id,
          code: lastCandidateErr.code,
          message: lastCandidateErr.message ? lastCandidateErr.message : String(lastCandidateErr)
        });
      }
    }
  }

  if (rejected.length === 0 && duplicateSkipped === 0 && sourceErrors.length > 0 && sourceErrors.every(e => e.code === 'PROVIDER_MEDIA_TOO_LARGE')) {
    throw helpers.createProviderError(sourceErrors[0].message, {
      code: 'PROVIDER_MEDIA_TOO_LARGE',
      provider: 'open-media',
      fatal: false,
      retryable: false
    });
  }

  const rejSummary = rejected.length > 0
    ? ` Rejected ${rejected.length} candidate(s) due to unverified/restricted license (${rejected.slice(0, 3).map(r => `${r.source}:${r.asset_id}=${r.reason}`).join(', ')}).`
    : '';
  const dupSummary = duplicateSkipped > 0 ? ` Skipped ${duplicateSkipped} duplicate candidate(s).` : '';
  const errSummary = sourceErrors.length > 0
    ? ` Source errors: ${sourceErrors.slice(0, 2).map(e => `${e.source}: ${e.message}`).join('; ')}.`
    : '';

  const err = helpers.createProviderError(
    `No verified open-license ${modality} asset matched for "${query}" across [${selector.sources.join(', ')}].${rejSummary}${dupSummary}${errSummary}`,
    {
      code: 'OPEN_MEDIA_NO_LICENSED_MATCH',
      provider: 'open-media',
      fatal: false,
      retryable: false
    }
  );
  err.rejectedCandidates = rejected;
  err.sourceErrors = sourceErrors;
  throw err;
}

function validateRequest(options = {}) {
  parseOpenMediaSelector(options);
  return true;
}

async function generateImage(options = {}) {
  return await resolveAndFetchOpenMedia('image', options);
}

async function generateVideo(options = {}) {
  return await resolveAndFetchOpenMedia('video', options);
}

async function healthCheck() {
  return {
    id: 'open-media',
    configured: true,
    ready: true,
    status: 'ready',
    detail: 'Zero-config keyless open media (NASA / Wikimedia Commons / Internet Archive)'
  };
}

module.exports = {
  id: 'open-media',
  name: 'Open-Media Stock (NASA / Wikimedia Commons / Internet Archive)',
  requiresBridge: false,
  bridgeTabs: [],
  isPaid: false,
  capabilities: {
    image: true,
    video: true,
    video_ingredients: false,
    character_sheet: false,
    llm: false
  },
  USER_AGENT,
  DEFAULT_SOURCE_ORDER,
  SUPPORTED_SOURCES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_MEDIA_BYTES,
  classifyOpenLicense,
  validateOpenMediaUrl,
  cleanSearchQuery,
  parseOpenMediaSelector,
  getAttributionSidecarPath,
  writeAttributionSidecar,
  readAttributionSidecar,
  removeAttributionSidecar,
  collectAttributionsFromDir,
  validateRequest,
  generateImage,
  generateVideo,
  healthCheck
};

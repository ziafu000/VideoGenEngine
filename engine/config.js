const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * Parse a single .env line supporting \r\n, # comments, optional `export ` prefix,
 * and matching outer double or single quotes.
 * @param {string} rawLine
 * @returns {{ key: string, value: string } | null}
 */
function parseEnvLine(rawLine) {
  if (typeof rawLine !== 'string') return null;
  let line = rawLine.replace(/\r$/, '').trim();
  if (!line || line.startsWith('#')) return null;

  if (/^export\s+/.test(line)) {
    line = line.replace(/^export\s+/, '').trim();
  }

  const m = line.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
  if (!m) return null;

  const key = m[1];
  let val = m[2].trim();

  if (val.length >= 2 && val.startsWith('"')) {
    let endIdx = -1;
    for (let i = 1; i < val.length; i++) {
      if (val[i] === '"') {
        let backslashes = 0;
        for (let j = i - 1; j >= 1 && val[j] === '\\'; j--) {
          backslashes++;
        }
        if (backslashes % 2 === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx !== -1) {
      const trailing = val.slice(endIdx + 1).trim();
      if (trailing === '' || trailing.startsWith('#')) {
        val = val.slice(1, endIdx).replace(/\\(["\\])/g, '$1');
      }
    }
  } else if (val.length >= 2 && val.startsWith("'")) {
    const endIdx = val.indexOf("'", 1);
    if (endIdx !== -1) {
      const trailing = val.slice(endIdx + 1).trim();
      if (trailing === '' || trailing.startsWith('#')) {
        val = val.slice(1, endIdx);
      }
    }
  } else {
    // Strip unquoted inline comment preceded by whitespace (preserving # inside URLs/hex)
    val = val.replace(/\s+#.*$/, '').trim();
  }

  return { key, value: val };
}

const PACKAGE_DIR = path.resolve(__dirname, '..');

function resolveWorkspaceDir(options = {}) {
  const cwd = path.resolve((options && options.cwd) || process.cwd());
  const pkgDir = path.resolve((options && options.packageDir) || PACKAGE_DIR);
  const rel = path.relative(pkgDir, cwd);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    return pkgDir;
  }
  return cwd;
}

const WORKSPACE_DIR = resolveWorkspaceDir();

// Load .env from workspace root (gitignored — contains user-specific paths).
// When invoked outside PACKAGE_DIR (e.g. standalone `npx videogen-engine`), only reads WORKSPACE_DIR/.env.
const envPath = path.join(WORKSPACE_DIR, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
    const parsed = parseEnvLine(line);
    if (parsed && !process.env[parsed.key]) {
      process.env[parsed.key] = parsed.value;
    }
  });
}

// Find available PowerShell executable on Windows/WSL
function getPowerShellCmd() {
  if (process.platform === 'win32') {
    try {
      execFileSync('where.exe', ['pwsh.exe'], { stdio: 'ignore', timeout: 500 });
      return 'pwsh.exe';
    } catch {}
    return 'powershell.exe';
  }

  const stdPath = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  if (fs.existsSync(stdPath)) return stdPath;

  const candidates = [
    'powershell.exe',
    'pwsh.exe',
    'pwsh'
  ];
  for (const c of candidates) {
    try {
      execFileSync('which', [c], { stdio: 'ignore', timeout: 500 });
      return c;
    } catch {}
  }
  return 'powershell.exe';
}

// Dynamically detect OS / Windows username without hardcoded assumptions
function getWinUser() {
  if (process.env.WIN_USERNAME) return process.env.WIN_USERNAME;
  if (process.platform === 'win32') {
    if (process.env.USERNAME) return process.env.USERNAME;
    try { return os.userInfo().username; } catch {}
  }
  if (process.platform === 'darwin' || (process.platform === 'linux' && !fs.existsSync('/mnt/c/Windows'))) {
    if (process.env.USER) return process.env.USER;
    try { return os.userInfo().username; } catch {}
  }
  const ps = getPowerShellCmd();
  try {
    const who = execFileSync(ps, ['-NoProfile', '-Command', '[System.Environment]::UserName'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000
    }).trim();
    if (who && who.length > 0) return who;
  } catch {}
  return process.env.USER || process.env.USERNAME || 'User';
}

const WSL_VIRTUAL_IFACE_RE = /^(?:docker\d*|br-\S*|veth\S*|podman\d*|virbr\d*|cni\d*|flannel\S*|lo)$/i;

function isValidNonLoopbackIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  if (nums[0] === 127 || nums.every((n) => n === 0)) return false;
  return true;
}

/**
 * Parse the primary WSL2 guest IPv4 address from `ip route` output.
 * Prefers an active default-route interface (e.g. `eth0`) and active non-virtual interfaces
 * over `linkdown` routes and container/bridge interfaces (`docker*`, `br-*`, `veth*`, `podman*`, `virbr*`, `cni*`, `flannel*`).
 * @param {string} routeOut
 * @returns {string}
 */
function parseWslGuestIpFromRoutes(routeOut) {
  if (typeof routeOut !== 'string' || !routeOut.trim()) return '';
  const lines = routeOut.split(/\r?\n/);

  const activeDefaultIfaces = [];
  const linkdownDefaultIfaces = [];
  const routes = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const isLinkdown = /\blinkdown\b/i.test(line);
    const defMatch = line.match(/^default\b.*\bdev\s+(\S+)/);
    if (defMatch && defMatch[1]) {
      const target = isLinkdown ? linkdownDefaultIfaces : activeDefaultIfaces;
      if (!target.includes(defMatch[1])) target.push(defMatch[1]);
    }
    const srcMatch = line.match(/\bsrc\s+(\d{1,3}(?:\.\d{1,3}){3})\b/);
    if (!srcMatch || !srcMatch[1]) continue;
    const ip = srcMatch[1];
    if (!isValidNonLoopbackIpv4(ip)) continue;
    const devMatch = line.match(/\bdev\s+(\S+)/);
    routes.push({
      ip,
      iface: devMatch && devMatch[1] ? devMatch[1] : '',
      linkdown: isLinkdown
    });
  }

  if (routes.length === 0) return '';

  for (const iface of activeDefaultIfaces) {
    const activeDefault = routes.find((r) => r.iface === iface && !r.linkdown);
    if (activeDefault) return activeDefault.ip;
  }

  const activeNonVirtual = routes.find((r) => !WSL_VIRTUAL_IFACE_RE.test(r.iface) && !r.linkdown);
  if (activeNonVirtual) return activeNonVirtual.ip;

  for (const iface of [...activeDefaultIfaces, ...linkdownDefaultIfaces]) {
    const anyDefault = routes.find((r) => r.iface === iface);
    if (anyDefault) return anyDefault.ip;
  }

  const anyNonVirtual = routes.find((r) => !WSL_VIRTUAL_IFACE_RE.test(r.iface));
  if (anyNonVirtual) return anyNonVirtual.ip;

  const activeFallback = routes.find((r) => !r.linkdown);
  return (activeFallback || routes[0]).ip;
}

// Determine WSL guest IP on the default route interface
function getWslGuestIp() {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return '';
  }
  try {
    const routeOut = execFileSync('ip', ['route'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000
    });
    return parseWslGuestIpFromRoutes(routeOut);
  } catch {}
  return '';
}
function getWinHost() {
  if (process.env.WIN_HOST) return process.env.WIN_HOST;
  if (process.platform === 'win32' || process.platform === 'darwin' || !fs.existsSync('/mnt/c/Windows')) {
    return '127.0.0.1';
  }
  try {
    const routeOut = execFileSync('ip', ['route'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000
    });
    const defaultLine = routeOut.split(/\r?\n/).find(line => line.startsWith('default '));
    if (defaultLine) {
      const parts = defaultLine.trim().split(/\s+/);
      if (parts[2]) return parts[2];
    }
  } catch {}
  return '127.0.0.1';
}

const DEFAULT_CDP_RENDER_PORT = 9223;
const DEFAULT_CDP_PUBLISH_PORT = 9224;
const DEFAULT_FLOW_JITTER_MIN_MS = 4000;
const DEFAULT_FLOW_JITTER_MAX_MS = 12000;
const DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD = 2;

function trimOrNull(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'number') {
    return (Number.isSafeInteger(raw) && raw >= 0) ? raw : fallback;
  }
  const s = trimOrNull(raw);
  if (s === null) return fallback;
  if (!/^\d+$/.test(s)) return fallback;
  const n = parseInt(s, 10);
  return (Number.isSafeInteger(n) && n >= 0) ? n : fallback;
}

function parsePositiveInt(raw, fallback) {
  const n = parseNonNegativeInt(raw, fallback);
  return (Number.isSafeInteger(n) && n >= 1) ? n : fallback;
}

/**
 * Resolve bounded Flow anti-ban pacing jitter bounds (milliseconds).
 * Defaults to 4000..12000ms. Accepts 0/0 for fast deterministic unit tests,
 * falls back safely on invalid/negative env values, and swaps bounds if min > max.
 * @param {{ env?: NodeJS.ProcessEnv, minMs?: number|string, maxMs?: number|string }} [options]
 * @returns {{ minMs: number, maxMs: number }}
 */
function getFlowJitterConfig(options = {}) {
  const env = (options && options.env) || process.env;
  let minMs = options && options.minMs !== undefined
    ? parseNonNegativeInt(options.minMs, DEFAULT_FLOW_JITTER_MIN_MS)
    : parseNonNegativeInt(env.FLOW_JITTER_MIN_MS, DEFAULT_FLOW_JITTER_MIN_MS);
  let maxMs = options && options.maxMs !== undefined
    ? parseNonNegativeInt(options.maxMs, DEFAULT_FLOW_JITTER_MAX_MS)
    : parseNonNegativeInt(env.FLOW_JITTER_MAX_MS, DEFAULT_FLOW_JITTER_MAX_MS);

  if (minMs > maxMs) {
    [minMs, maxMs] = [maxMs, minMs];
  }

  return { minMs, maxMs };
}

/**
 * Compute a bounded random jitter delay in [minMs, maxMs] inclusive.
 * Supports injectable rng() for deterministic testing.
 * @param {{ env?: NodeJS.ProcessEnv, minMs?: number|string, maxMs?: number|string, rng?: () => number }} [options]
 * @returns {number}
 */
function computeFlowJitterMs(options = {}) {
  const { minMs, maxMs } = getFlowJitterConfig(options);
  if (minMs === maxMs) return minMs;
  const raw = typeof options.rng === 'function' ? Number(options.rng()) : Math.random();
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 0;
  const span = maxMs - minMs;
  const offset = clamped >= 1 ? span : Math.floor(clamped * (span + 1));
  return minMs + offset;
}

/**
 * Sleep for a bounded random jitter interval in [minMs, maxMs].
 * Returns the actual delay in milliseconds (0 when minMs === maxMs === 0).
 * Supports injectable rng() and sleepFn(ms) for fast deterministic unit tests.
 * @param {{ env?: NodeJS.ProcessEnv, minMs?: number|string, maxMs?: number|string, rng?: () => number, sleepFn?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<number>}
 */
async function sleepWithFlowJitter(options = {}) {
  const delayMs = computeFlowJitterMs(options);
  if (delayMs <= 0) return 0;
  const sleepFn = typeof options.sleepFn === 'function'
    ? options.sleepFn
    : ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  await sleepFn(delayMs);
  return delayMs;
}

/**
 * Resolve the consecutive policy-refusal circuit-breaker threshold (default: 2).
 * @param {{ env?: NodeJS.ProcessEnv, threshold?: number|string }} [options]
 * @returns {number}
 */
function getFlowCircuitBreakerThreshold(options = {}) {
  const env = (options && options.env) || process.env;
  if (options && options.threshold !== undefined) {
    return parsePositiveInt(options.threshold, DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD);
  }
  return parsePositiveInt(env.FLOW_CIRCUIT_BREAKER_THRESHOLD, DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD);
}

function parseCdpPort(raw, fallback) {
  const s = trimOrNull(raw);
  if (s === null) return fallback;
  if (!/^\d+$/.test(s)) return NaN;
  const n = parseInt(s, 10);
  return (n >= 1 && n <= 65535) ? n : NaN;
}

function normalizeCdpProfile(rawProfile) {
  const s = trimOrNull(rawProfile);
  if (!s) return null;
  return s.replace(/\s+/g, ' ').toLowerCase();
}

function normalizeCdpPath(rawPath, options = {}) {
  const s = trimOrNull(rawPath);
  if (!s) return null;
  const platform = options.platform || process.platform;
  const homedir = options.homedir || os.homedir();

  // Detect WSL /mnt/<drive>/... and unify with Windows drive paths
  const wslDrive = mntToWinDrivePath(s);
  if (wslDrive) {
    let winNorm = path.win32.normalize(wslDrive);
    if (winNorm.length > 3) winNorm = winNorm.replace(/\\+$/, '');
    return winNorm.toLowerCase();
  }

  // Windows drive path, UNC path, or Windows env-var path ($env:LOCALAPPDATA\..., %LOCALAPPDATA%\...)
  if (/^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s) || /^%[^%]+%/.test(s) || /^\$env:/i.test(s)) {
    let winStr = s.replace(/\//g, '\\');
    if (/^[a-zA-Z]:\\/.test(winStr) || /^\\\\/.test(winStr)) {
      winStr = path.win32.normalize(winStr);
      if (winStr.length > 3) winStr = winStr.replace(/\\+$/, '');
    } else {
      winStr = winStr.replace(/\\{2,}/g, '\\').replace(/\\+$/, '');
    }
    return winStr.toLowerCase();
  }

  // Expand leading ~/ for POSIX paths
  let expanded = s;
  if (expanded === '~') {
    expanded = homedir;
  } else if (/^~[\\/]/.test(expanded)) {
    expanded = path.join(homedir, expanded.slice(2));
  }

  let resolved = path.resolve(expanded);
  if (options.resolveRealpath !== false) {
    try {
      if (fs.existsSync(resolved)) {
        resolved = fs.realpathSync(resolved);
      }
    } catch {}
  }

  const root = path.parse(resolved).root;
  if (resolved.length > root.length) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return (platform === 'win32' || platform === 'darwin') ? resolved.toLowerCase() : resolved;
}

let _cachedWinUser = null;
let _hasCachedWinUser = false;
function getCachedWinUser() {
  if (!_hasCachedWinUser) {
    _cachedWinUser = getWinUser();
    _hasCachedWinUser = true;
  }
  return _cachedWinUser;
}

let _cachedWinHost = null;
let _hasCachedWinHost = false;
function getCachedWinHost() {
  if (!_hasCachedWinHost) {
    _cachedWinHost = getWinHost();
    _hasCachedWinHost = true;
  }
  return _cachedWinHost;
}

/**
 * Resolve the isolated Render CDP context configuration (Google Flow, ElevenLabs).
 * Backward-compatible with legacy CDP_PORT, CHROME_PROFILE_DIR, and CHROME_USER_DATA_DIR.
 */
function getCdpRenderConfig(options = {}) {
  const env = options.env || process.env;
  const host = trimOrNull(env.CDP_RENDER_HOST) || trimOrNull(env.WIN_HOST) || options.defaultHost || getCachedWinHost();
  const hasRenderPort = trimOrNull(env.CDP_RENDER_PORT) !== null;
  const hasLegacyPort = trimOrNull(env.CDP_PORT) !== null;
  const port = hasRenderPort
    ? parseCdpPort(env.CDP_RENDER_PORT, DEFAULT_CDP_RENDER_PORT)
    : (hasLegacyPort ? parseCdpPort(env.CDP_PORT, DEFAULT_CDP_RENDER_PORT) : DEFAULT_CDP_RENDER_PORT);
  const portSource = hasRenderPort ? 'CDP_RENDER_PORT' : (hasLegacyPort ? 'CDP_PORT' : 'default');
  const profile = trimOrNull(env.CDP_RENDER_PROFILE) || trimOrNull(env.CHROME_PROFILE_DIR);
  const userDataDir = trimOrNull(env.CDP_RENDER_USER_DATA_DIR) || trimOrNull(env.CHROME_USER_DATA_DIR);
  return {
    context: 'render',
    host,
    port,
    portSource,
    url: `http://${host}:${port}`,
    profile,
    userDataDir
  };
}

/**
 * Resolve the isolated Publish CDP context configuration (YouTube Studio, Facebook Reels, TikTok Studio).
 * Deliberately never inherits legacy CDP_PORT, CHROME_PROFILE_DIR, or CHROME_USER_DATA_DIR.
 */
function getCdpPublishConfig(options = {}) {
  const env = options.env || process.env;
  const host = trimOrNull(env.CDP_PUBLISH_HOST) || trimOrNull(env.WIN_HOST) || options.defaultHost || getCachedWinHost();
  const hasPublishPort = trimOrNull(env.CDP_PUBLISH_PORT) !== null;
  const port = hasPublishPort
    ? parseCdpPort(env.CDP_PUBLISH_PORT, DEFAULT_CDP_PUBLISH_PORT)
    : DEFAULT_CDP_PUBLISH_PORT;
  const portSource = hasPublishPort ? 'CDP_PUBLISH_PORT' : 'default';
  const profile = trimOrNull(env.CDP_PUBLISH_PROFILE);
  const userDataDir = trimOrNull(env.CDP_PUBLISH_USER_DATA_DIR);
  return {
    context: 'publish',
    host,
    port,
    portSource,
    url: `http://${host}:${port}`,
    profile,
    userDataDir
  };
}

let _initialRenderCdp = null;
function getInitialRenderCdp() {
  if (!_initialRenderCdp) {
    const cfg = getCdpRenderConfig();
    const port = Number.isInteger(cfg.port) ? cfg.port : DEFAULT_CDP_RENDER_PORT;
    _initialRenderCdp = {
      host: cfg.host,
      port,
      url: `http://${cfg.host}:${port}`,
      profile: cfg.profile,
      userDataDir: cfg.userDataDir
    };
  }
  return _initialRenderCdp;
}

let _initialPublishCdp = null;
function getInitialPublishCdp() {
  if (!_initialPublishCdp) {
    const cfg = getCdpPublishConfig();
    const port = Number.isInteger(cfg.port) ? cfg.port : DEFAULT_CDP_PUBLISH_PORT;
    _initialPublishCdp = {
      host: cfg.host,
      port,
      url: `http://${cfg.host}:${port}`,
      profile: cfg.profile,
      userDataDir: cfg.userDataDir
    };
  }
  return _initialPublishCdp;
}

const PROJECT_DIR = WORKSPACE_DIR;
const RENDERS_DIR = path.join(PROJECT_DIR, 'renders');
const AUDIO_DIR = path.join(PROJECT_DIR, 'audio');
const OUTPUT_DIR = path.join(PROJECT_DIR, 'output');
const STORYBOARDS_DIR = path.join(PROJECT_DIR, 'storyboards');
const ASSETS_DIR = path.join(PROJECT_DIR, 'assets');

// Inside a repo checkout (WORKSPACE_DIR === PACKAGE_DIR), ensure default workspace dirs exist on startup.
// Outside PACKAGE_DIR (standalone `npx videogen-engine`), avoid polluting CWD on read-only commands;
// write commands create their target subdirectories on demand.
if (path.resolve(WORKSPACE_DIR) === path.resolve(PACKAGE_DIR)) {
  [RENDERS_DIR, AUDIO_DIR, OUTPUT_DIR, STORYBOARDS_DIR, ASSETS_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  });
}

// Resolve candidate download directories (env override, D:\Downloads on WSL, C:\Users\<user>\Downloads, or native ~/Downloads)
function resolveDownloadDirs(options = {}) {
  const envDir = options.envDir !== undefined ? options.envDir : process.env.WIN_DOWNLOADS_DIR;
  const platform = options.platform !== undefined ? options.platform : process.platform;
  const homedir = options.homedir !== undefined ? options.homedir : os.homedir();
  const existsFn = typeof options.existsFn === 'function' ? options.existsFn : (p) => fs.existsSync(p);
  const existingOnly = options.existingOnly !== false;

  const rawCandidates = [];
  if (envDir && String(envDir).trim()) {
    rawCandidates.push(String(envDir).trim());
  }

  const isWslLike = platform !== 'win32' && platform !== 'darwin' && (existsFn('/mnt/c/Users') || existsFn('/mnt/d'));
  if (isWslLike) {
    const winUser = options.winUser !== undefined ? options.winUser : getCachedWinUser();
    rawCandidates.push('/mnt/d/Downloads');
    if (winUser) {
      rawCandidates.push(`/mnt/c/Users/${winUser}/Downloads`);
    }
  } else {
    rawCandidates.push(path.join(homedir, 'Downloads'));
  }

  const seen = new Set();
  const deduped = [];
  for (const c of rawCandidates) {
    const normalized = String(c).replace(/[\\/]+$/, '') || c;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      deduped.push(normalized);
    }
  }

  if (!existingOnly) return deduped;
  const existing = deduped.filter(d => {
    try { return Boolean(existsFn(d)); } catch { return false; }
  });
  return existing.length > 0 ? existing : deduped.slice(0, 1);
}

let _cachedDownloadDirs = null;
function getCachedDownloadDirs() {
  if (!_cachedDownloadDirs) {
    _cachedDownloadDirs = resolveDownloadDirs();
  }
  return _cachedDownloadDirs;
}

function getDefaultDownloadsDir() {
  const dirs = getCachedDownloadDirs();
  return dirs[0] || (
    (process.platform === 'win32' || process.platform === 'darwin' || !fs.existsSync('/mnt/c/Users'))
      ? path.join(os.homedir(), 'Downloads')
      : `/mnt/c/Users/${getCachedWinUser()}/Downloads`
  );
}

/**
 * Determine whether rendered outputs should be copied to the local/Windows Downloads directory.
 * Opt-in only (default OFF) to avoid unexpected side effects on headless servers and test runners.
 * @param {object} [options={}]
 * @returns {boolean}
 */
function shouldSyncDownloads(options = {}) {
  const raw = (options && options.env !== undefined)
    ? options.env.VIDEOGEN_SYNC_DOWNLOADS
    : process.env.VIDEOGEN_SYNC_DOWNLOADS;
  return raw === '1' || raw === 'true';
}
const DEST_ORIGINAL = process.env.DEST_ORIGINAL || null;
const DEST_FINAL = process.env.DEST_FINAL || null;
// Dynamic channel lookup from gitignored environment variables (zero hardcoded channel IDs)
function getConfiguredYoutubeChannels(env = process.env) {
  const map = {};
  const rawJson = env && env.YOUTUBE_CHANNELS_JSON;
  if (rawJson && typeof rawJson === 'string') {
    try {
      let raw = rawJson.trim();
      if (raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1, -1).trim();
      if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1).trim();
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            const norm = String(k).toLowerCase().replace(/[\s-]+/g, '_');
            map[norm] = v.trim();
          }
        }
      }
    } catch {}
  }
  return map;
}

const customChannels = getConfiguredYoutubeChannels(process.env);

const YOUTUBE_STUDIO_URL = process.env.YOUTUBE_STUDIO_URL || 'https://studio.youtube.com';

function resolveChannelUrl(channelIdOrName) {
  if (!channelIdOrName) return null;
  if (channelIdOrName.startsWith('http://') || channelIdOrName.startsWith('https://')) {
    return channelIdOrName;
  }
  const normalized = String(channelIdOrName).toLowerCase().replace(/[\s-]+/g, '_');
  const matchedId = customChannels[normalized] || channelIdOrName;
  if (matchedId.startsWith('http://') || matchedId.startsWith('https://')) {
    return matchedId;
  }
  return `https://studio.youtube.com/channel/${matchedId}`;
}
const FACEBOOK_ASSET_ID = process.env.FACEBOOK_ASSET_ID || null;
const FACEBOOK_BUSINESS_ID = process.env.FACEBOOK_BUSINESS_ID || null;
const FACEBOOK_REELS_URL = process.env.FACEBOOK_REELS_URL ||
  (FACEBOOK_ASSET_ID ? `https://business.facebook.com/latest/reels_composer/?asset_id=${FACEBOOK_ASSET_ID}${FACEBOOK_BUSINESS_ID ? `&business_id=${FACEBOOK_BUSINESS_ID}` : ''}&ref=biz_web_home_create_reel&context_ref=HOME` : 'https://business.facebook.com/latest/reels_composer');
const TIKTOK_LOCALE = (process.env.TIKTOK_LOCALE && process.env.TIKTOK_LOCALE.trim()) || 'en';
const TTS_PROVIDER = process.env.TTS_PROVIDER || 'vieneu';
const VIENEU_DEFAULT_VENV = process.platform === 'win32'
  ? path.join(os.homedir(), 'ai', 'vieneu', '.venv', 'Scripts', 'python.exe')
  : path.join(os.homedir(), 'ai/vieneu/.venv/bin/python');
const DEFAULT_PYTHON_CMD = process.platform === 'win32' ? 'python' : 'python3';

const TTS_PYTHON_ENV_KEYS = Object.freeze({
  'vieneu': 'VIENEU_PYTHON',
  'f5-tts': 'F5_PYTHON',
  'f5': 'F5_PYTHON',
  'f5tts': 'F5_PYTHON',
  'chatterbox': 'CHATTERBOX_PYTHON',
  'omnivoice': 'OMNIVOICE_PYTHON',
  'qwen3-tts': 'QWEN3_TTS_PYTHON',
  'kokoro': 'KOKORO_PYTHON'
});

/**
 * Resolve the Python executable for a local TTS engine.
 * Priority: <ENGINE>_PYTHON > VIDEOGEN_TTS_PYTHON > legacy VIENEU_PYTHON (for f5-tts) > default venv > system python.
 * @param {string} [providerId='vieneu']
 * @param {{ env?: NodeJS.ProcessEnv, existsFn?: (p: string) => boolean, platform?: string }} [options]
 * @returns {string}
 */
function resolveTtsPython(providerId = 'vieneu', options = {}) {
  const env = (options && options.env) || process.env;
  const existsFn = (options && typeof options.existsFn === 'function') ? options.existsFn : (p) => fs.existsSync(p);
  const platform = (options && options.platform) || process.platform;
  const fallbackCmd = platform === 'win32' ? 'python' : 'python3';
  const norm = String(providerId || 'vieneu').trim().toLowerCase();
  const specificKey = TTS_PYTHON_ENV_KEYS[norm] || null;

  if (specificKey && trimOrNull(env[specificKey])) {
    return trimOrNull(env[specificKey]);
  }
  if (trimOrNull(env.VIDEOGEN_TTS_PYTHON)) {
    return trimOrNull(env.VIDEOGEN_TTS_PYTHON);
  }
  // Backward compatibility: legacy installs configured VIENEU_PYTHON for both vieneu and f5-tts
  if ((norm === 'f5-tts' || norm === 'f5' || norm === 'f5tts') && trimOrNull(env.VIENEU_PYTHON)) {
    return trimOrNull(env.VIENEU_PYTHON);
  }
  if ((norm === 'vieneu' || norm === 'f5-tts' || norm === 'f5' || norm === 'f5tts') && existsFn(VIENEU_DEFAULT_VENV)) {
    return VIENEU_DEFAULT_VENV;
  }
  return fallbackCmd;
}

const VIDEOGEN_TTS_PYTHON = trimOrNull(process.env.VIDEOGEN_TTS_PYTHON);
const VIENEU_PYTHON = resolveTtsPython('vieneu');

// Cache toWinPath results to reduce expensive wslpath subprocess invocations (PERF-04)
const winPathCache = new Map();
const createdWinTempCopies = new Set();
const MAX_WINPATH_CACHE = 1000;
let _winTempCleanupRegistered = false;
let _winTempCopyCounter = 0;

function cleanupWinTempCopies() {
  for (const tempFile of Array.from(createdWinTempCopies)) {
    try {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    } catch {}
    createdWinTempCopies.delete(tempFile);
  }
}

function registerWinTempCopy(tempFilePath) {
  if (!tempFilePath) return;
  createdWinTempCopies.add(tempFilePath);
  if (!_winTempCleanupRegistered) {
    _winTempCleanupRegistered = true;
    process.once('exit', cleanupWinTempCopies);
  }
}

let _cachedIsFfmpegElf = null;
function getIsFfmpegElf() {
  if (_cachedIsFfmpegElf !== null) return _cachedIsFfmpegElf;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    _cachedIsFfmpegElf = false;
    return false;
  }
  try {
    const ffBin = execFileSync('which', ['ffmpeg'], { encoding: 'utf8', timeout: 1000 }).trim();
    if (ffBin && fs.existsSync(ffBin)) {
      const fd = fs.openSync(fs.realpathSync(ffBin), 'r');
      const buf = Buffer.alloc(4);
      fs.readSync(fd, buf, 0, 4, 0);
      fs.closeSync(fd);
      _cachedIsFfmpegElf = buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
      return _cachedIsFfmpegElf;
    }
  } catch {}
  _cachedIsFfmpegElf = false;
  return false;
}

function statFileSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  } catch {}
  return null;
}

// Robust cross-platform path conversion (Native Windows / macOS / Linux / WSL)
function toWinPath(p, options = {}) {
  if (!p) return p;
  const forceWin = Boolean(options && options.forceWin);
  const rawStr = String(p);
  const rawMntMatch = rawStr.match(/^\/mnt\/([a-zA-Z])\/(.*)/);
  if (rawMntMatch && process.platform === 'win32') {
    const drive = rawMntMatch[1].toUpperCase();
    const rest = rawMntMatch[2].replace(/\//g, '\\');
    return `${drive}:\\${rest}`;
  }

  const stack = new Error().stack || '';
  const directCaller = stack.split('\n')[2] || '';
  const isBrowserCaller = forceWin || (!/compositor\.js/.test(directCaller) && /youtube_uploader|facebook_uploader|tiktok_uploader|flow\.js/.test(stack));
  const abs = path.resolve(p);
  const cacheKey = `${isBrowserCaller ? 'W:' : 'F:'}${abs}`;
  const currentStat = statFileSafe(abs);

  if (winPathCache.has(cacheKey)) {
    const entry = winPathCache.get(cacheKey);
    const sameFile = Boolean(
      currentStat &&
      entry.isDirectory === currentStat.isDirectory &&
      entry.size === currentStat.size &&
      entry.mtimeMs === currentStat.mtimeMs &&
      (!entry.tempCopyPath || fs.existsSync(entry.tempCopyPath))
    );
    if (sameFile) {
      return entry.result;
    }
    if (entry.tempCopyPath) {
      try { if (fs.existsSync(entry.tempCopyPath)) fs.unlinkSync(entry.tempCopyPath); } catch {}
      createdWinTempCopies.delete(entry.tempCopyPath);
    }
    winPathCache.delete(cacheKey);
  }

  const setCache = (result, tempCopyPath = null) => {
    if (!currentStat) return;
    if (winPathCache.size >= MAX_WINPATH_CACHE) {
      const firstKey = winPathCache.keys().next().value;
      const evicted = winPathCache.get(firstKey);
      if (evicted && evicted.tempCopyPath) {
        try { if (fs.existsSync(evicted.tempCopyPath)) fs.unlinkSync(evicted.tempCopyPath); } catch {}
        createdWinTempCopies.delete(evicted.tempCopyPath);
      }
      winPathCache.delete(firstKey);
    }
    winPathCache.set(cacheKey, {
      result,
      tempCopyPath,
      isDirectory: currentStat.isDirectory,
      size: currentStat.size,
      mtimeMs: currentStat.mtimeMs
    });
  };

  if (process.platform === 'win32') {
    const winNorm = path.win32.normalize(abs);
    setCache(winNorm);
    return winNorm;
  }

  if (process.platform === 'darwin') {
    setCache(abs);
    return abs;
  }

  // Resolve symlinks if path or its parent directory is a symlink (WSL / Windows compatibility)
  let resolvedAbs = abs;
  try {
    if (fs.existsSync(abs)) {
      resolvedAbs = fs.realpathSync(abs);
    } else {
      const parent = path.dirname(abs);
      if (fs.existsSync(parent)) {
        resolvedAbs = path.join(fs.realpathSync(parent), path.basename(abs));
      }
    }
  } catch {}

  let result = resolvedAbs;
  let tempCopyPath = null;
  const isFfmpegElf = getIsFfmpegElf();
  const match = resolvedAbs.match(/^\/mnt\/([a-zA-Z])\/(.*)/);
  if (match && (!isFfmpegElf || isBrowserCaller || !fs.existsSync(resolvedAbs))) {
    const drive = match[1].toUpperCase();
    const rest = match[2].replace(/\//g, '\\');
    result = `${drive}:\\${rest}`;
  } else if (!match && (!isFfmpegElf || isBrowserCaller) && (fs.existsSync('/mnt/c/Windows') || process.env.WSL_DISTRO_NAME)) {
    // Linux internal path fallback (e.g. WSL home dir):
    // Prefer direct WSL UNC path accessible by Windows apps (//wsl.localhost/...)
    let uncSuccess = false;
    try {
      const unc = execFileSync('wslpath', ['-m', resolvedAbs], { encoding: 'utf8', timeout: 5000 }).trim();
      if (unc) {
        result = unc;
        uncSuccess = true;
      }
    } catch {}

    if (!uncSuccess) {
      const winUser = getCachedWinUser();
      const winTempDir = (options && options.winTempDir) || `/mnt/c/Users/${winUser}/AppData/Local/Temp`;
      if (fs.existsSync(winTempDir) && fs.existsSync(resolvedAbs)) {
        try {
          if (!fs.statSync(resolvedAbs).isDirectory()) {
            const destName = `vg_${process.pid}_${Date.now()}_${++_winTempCopyCounter}_${path.basename(resolvedAbs)}`;
            const dest = path.join(winTempDir, destName);
            fs.copyFileSync(resolvedAbs, dest);
            tempCopyPath = dest;
            registerWinTempCopy(dest);
            result = (options && options.winTempDir)
              ? dest
              : `C:\\Users\\${winUser}\\AppData\\Local\\Temp\\${destName}`;
          }
        } catch {}
      }
    }
  }

  setCache(result, tempCopyPath);
  return result;
}

/**
 * Sanitize an identifier (shot ID, episode ID, series ID) to prevent directory traversal (A14)
 * Only allows alphanumeric, underscore, and hyphen characters.
 * @param {string} id
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeIdentifier(id, fallback = 'default') {
  if (!id || typeof id !== 'string') return fallback;
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Verify whether a target path is safely contained within an allowed base directory (A14)
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isPathContained(baseDir, targetPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

const CHROME_DEVTOOLS_AXI_SESSION = process.env.CHROME_DEVTOOLS_AXI_SESSION || null;

// Convert a WSL drive mount path (/mnt/<drive>/...) to a Windows drive path (<DRIVE>:\\...).
// Returns null when the path is not under a /mnt/<drive> mount.
function mntToWinDrivePath(p) {
  if (!p || typeof p !== 'string') return null;
  const match = p.replace(/\\/g, '/').match(/^\/mnt\/([a-zA-Z])(?:\/(.*))?$/);
  if (!match) return null;
  const drive = match[1].toUpperCase();
  const rest = (match[2] || '').replace(/\/+$/, '').replace(/\//g, '\\');
  return `${drive}:\\${rest}`;
}

// Resolve where a Linux-internal file must be staged so Windows Chrome can read it.
// The staging directory is the configured downloads dir (WIN_DOWNLOADS_DIR by default);
// returns null when that directory is not on a Windows drive mount.
function resolveUploadStaging(absPath, downloadsDir = configExports.WIN_DOWNLOADS_DIR) {
  if (!absPath || !downloadsDir) return null;
  const winDir = mntToWinDrivePath(path.posix.resolve(String(downloadsDir).replace(/\\/g, '/')));
  if (!winDir) return null;
  const destName = path.basename(absPath);
  return {
    copyTo: path.posix.join(String(downloadsDir).replace(/\\/g, '/'), destName),
    winPath: winDir.endsWith('\\') ? `${winDir}${destName}` : `${winDir}\\${destName}`
  };
}

// Convert a path so that Windows Chrome (via CDP DOM.setFileInputFiles) can always access it.
// In WSL, files living on the Linux filesystem are staged into WIN_DOWNLOADS_DIR first.
function toWinUploadPath(p, options = {}) {
  if (!p) return p;
  if (process.platform === 'win32' || process.platform === 'darwin') return toWinPath(p);
  const abs = path.resolve(p);
  const direct = mntToWinDrivePath(abs);
  if (direct) return direct;

  const isWsl = options.isWsl !== undefined
    ? Boolean(options.isWsl)
    : (fs.existsSync('/mnt/c/Windows') || Boolean(process.env.WSL_DISTRO_NAME));
  if (isWsl) {
    const staging = resolveUploadStaging(abs, options.downloadsDir || configExports.WIN_DOWNLOADS_DIR);
    if (staging) {
      try {
        if (!fs.existsSync(staging.copyTo) || fs.statSync(staging.copyTo).size !== fs.statSync(abs).size) {
          fs.mkdirSync(path.dirname(staging.copyTo), { recursive: true });
          fs.copyFileSync(abs, staging.copyTo);
        }
        return staging.winPath;
      } catch {}
    }
  }
  return toWinPath(p);
}

const STAGING_DIR_PREFIX = 'videogen-upload-';

// Like toWinUploadPath, but a staged copy goes into a fresh directory of its own: it can never
// overwrite an existing file, and the returned stagedPath (null when nothing was copied) is
// safe to delete with removeStagedUpload once Chrome has finished reading it.
function stageUploadFile(p, options = {}) {
  if (!p) return { winPath: p, stagedPath: null };
  const platform = options.platform || process.platform;
  const abs = path.resolve(p);
  if (platform === 'win32') {
    return { winPath: mntToWinDrivePath(p) || path.win32.normalize(abs), stagedPath: null };
  }
  if (platform === 'darwin') {
    return { winPath: abs, stagedPath: null };
  }
  const direct = mntToWinDrivePath(abs);
  if (direct) return { winPath: direct, stagedPath: null };

  const isWsl = options.isWsl !== undefined
    ? Boolean(options.isWsl)
    : (fs.existsSync('/mnt/c/Windows') || Boolean(process.env.WSL_DISTRO_NAME));
  if (!isWsl) return { winPath: abs, stagedPath: null };

  const resolveStaging = options.resolveStaging || resolveUploadStaging;
  const downloadsDir = options.downloadsDir || configExports.WIN_DOWNLOADS_DIR;
  if (resolveStaging(abs, downloadsDir)) {
    let dir = null;
    let copyTo = null;
    try {
      fs.mkdirSync(downloadsDir, { recursive: true });
      dir = fs.mkdtempSync(path.join(downloadsDir, STAGING_DIR_PREFIX));
      const staging = resolveStaging(abs, dir);
      if (!staging || !staging.copyTo || !staging.winPath) {
        throw new Error(`Invalid upload staging target for ${abs}`);
      }
      copyTo = staging.copyTo;
      fs.copyFileSync(abs, copyTo);
      return { winPath: staging.winPath, stagedPath: copyTo };
    } catch (err) {
      if (copyTo) removeStagedUpload(copyTo, abs);
      if (dir) { try { fs.rmdirSync(dir); } catch {} }
      throw err;
    }
  }
  return { winPath: toWinPath(p), stagedPath: null };
}

// Delete one staged copy made by stageUploadFile, and its then-empty staging directory.
// Refuses anything outside such a directory and anything that resolves to the source file.
function removeStagedUpload(stagedPath, sourcePath) {
  if (!stagedPath) return false;
  const resolvedStaged = path.resolve(stagedPath);
  if (sourcePath && resolvedStaged === path.resolve(sourcePath)) return false;
  const dir = path.dirname(resolvedStaged);
  if (!path.basename(dir).startsWith(STAGING_DIR_PREFIX)) return false;

  let sourceReal = null;
  if (sourcePath) {
    try {
      sourceReal = fs.realpathSync(path.resolve(sourcePath));
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
  }

  let removed = false;
  try {
    const realDir = fs.realpathSync(dir);
    const stagedReal = fs.realpathSync(resolvedStaged);
    if (path.dirname(stagedReal) !== realDir) return false;
    if (sourceReal && stagedReal === sourceReal) return false;
    fs.unlinkSync(resolvedStaged);
    removed = true;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[!] Could not remove staged copy ${resolvedStaged}: ${err.message}`);
  }
  try { fs.rmdirSync(dir); } catch {} // non-recursive: only succeeds when empty
  return removed;
}

const INITIAL_FLOW_JITTER = getFlowJitterConfig();
const FLOW_JITTER_MIN_MS = INITIAL_FLOW_JITTER.minMs;
const FLOW_JITTER_MAX_MS = INITIAL_FLOW_JITTER.maxMs;
const FLOW_CIRCUIT_BREAKER_THRESHOLD = getFlowCircuitBreakerThreshold();

function resolveStoryboardFile(storyboardArg, projectDir = null) {
  const raw = String(storyboardArg || '').trim();
  if (!raw) return null;
  const baseProjectDir = projectDir || configExports.PROJECT_DIR;
  const pkgDir = configExports.PACKAGE_DIR || PACKAGE_DIR;
  const sbDir = (projectDir && path.resolve(projectDir) !== path.resolve(configExports.PROJECT_DIR))
    ? path.join(projectDir, 'storyboards')
    : configExports.STORYBOARDS_DIR;

  const candidates = [
    path.resolve(raw),
    path.join(baseProjectDir, raw),
    path.join(sbDir, raw),
    path.join(sbDir, path.basename(raw)),
    path.join(baseProjectDir, 'examples', 'storyboards', path.basename(raw)),
    path.join(baseProjectDir, 'examples', 'storyboards', raw)
  ];

  // Fallback to read-only shipped examples inside PACKAGE_DIR when running from an external workspace
  if (path.resolve(baseProjectDir) !== path.resolve(pkgDir)) {
    if (/^examples[\\/]/i.test(raw)) {
      candidates.push(path.join(pkgDir, raw));
    }
    candidates.push(
      path.join(pkgDir, 'examples', 'storyboards', path.basename(raw)),
      path.join(pkgDir, 'examples', 'storyboards', raw)
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c) && !fs.statSync(c).isDirectory()) return c;
    if (fs.existsSync(c + '.json') && !fs.statSync(c + '.json').isDirectory()) return c + '.json';
  }
  return null;
}

function defineLazyProperty(obj, key, compute) {
  let computed = false;
  let value;
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      if (!computed) {
        value = compute();
        computed = true;
      }
      return value;
    },
    set(nextVal) {
      value = nextVal;
      computed = true;
    }
  });
}

const configExports = {
  stageUploadFile,
  removeStagedUpload,
  cleanupWinTempCopies,
  DEFAULT_CDP_RENDER_PORT,
  DEFAULT_CDP_PUBLISH_PORT,
  DEFAULT_FLOW_JITTER_MIN_MS,
  DEFAULT_FLOW_JITTER_MAX_MS,
  DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD,
  FLOW_JITTER_MIN_MS,
  FLOW_JITTER_MAX_MS,
  FLOW_CIRCUIT_BREAKER_THRESHOLD,
  getFlowJitterConfig,
  computeFlowJitterMs,
  sleepWithFlowJitter,
  getFlowCircuitBreakerThreshold,
  parseCdpPort,
  normalizeCdpPath,
  normalizeCdpProfile,
  getCdpRenderConfig,
  getCdpPublishConfig,
  CHROME_DEVTOOLS_AXI_SESSION,
  toWinUploadPath,
  mntToWinDrivePath,
  resolveUploadStaging,
  PACKAGE_DIR,
  WORKSPACE_DIR,
  resolveWorkspaceDir,
  PROJECT_DIR,
  RENDERS_DIR,
  AUDIO_DIR,
  OUTPUT_DIR,
  STORYBOARDS_DIR,
  ASSETS_DIR,
  resolveDownloadDirs,
  shouldSyncDownloads,
  DEST_ORIGINAL,
  DEST_FINAL,
  YOUTUBE_STUDIO_URL,
  getConfiguredYoutubeChannels,
  resolveChannelUrl,
  FACEBOOK_ASSET_ID,
  FACEBOOK_BUSINESS_ID,
  FACEBOOK_REELS_URL,
  TIKTOK_LOCALE,
  TTS_PROVIDER,
  VIDEOGEN_TTS_PYTHON,
  VIENEU_PYTHON,
  resolveTtsPython,
  TTS_PYTHON_ENV_KEYS,
  getPowerShellCmd,
  getWinHost,
  getWslGuestIp,
  parseWslGuestIpFromRoutes,
  toWinPath,
  parseEnvLine,
  resolveStoryboardFile,
  sanitizeIdentifier,
  isPathContained
};

// Lazy-evaluated host/OS/CDP/Downloads properties so offline CLI commands (--help, validate, tests)
// never spawn synchronous powershell.exe / ip route / which ffmpeg subprocesses at module import time.
defineLazyProperty(configExports, 'WIN_USER', () => getCachedWinUser());
defineLazyProperty(configExports, 'WIN_HOST', () => getCachedWinHost());
defineLazyProperty(configExports, 'CDP_RENDER_HOST', () => getInitialRenderCdp().host);
defineLazyProperty(configExports, 'CDP_RENDER_PORT', () => getInitialRenderCdp().port);
defineLazyProperty(configExports, 'CDP_RENDER_URL', () => getInitialRenderCdp().url);
defineLazyProperty(configExports, 'CDP_RENDER_PROFILE', () => getInitialRenderCdp().profile);
defineLazyProperty(configExports, 'CDP_RENDER_USER_DATA_DIR', () => getInitialRenderCdp().userDataDir);
defineLazyProperty(configExports, 'CDP_PORT', () => getInitialRenderCdp().port);
defineLazyProperty(configExports, 'CDP_URL', () => getInitialRenderCdp().url);
defineLazyProperty(configExports, 'CDP_PUBLISH_HOST', () => getInitialPublishCdp().host);
defineLazyProperty(configExports, 'CDP_PUBLISH_PORT', () => getInitialPublishCdp().port);
defineLazyProperty(configExports, 'CDP_PUBLISH_URL', () => getInitialPublishCdp().url);
defineLazyProperty(configExports, 'CDP_PUBLISH_PROFILE', () => getInitialPublishCdp().profile);
defineLazyProperty(configExports, 'CDP_PUBLISH_USER_DATA_DIR', () => getInitialPublishCdp().userDataDir);
defineLazyProperty(configExports, '_INITIAL_CDP_URL', () => getInitialRenderCdp().url);
defineLazyProperty(configExports, '_INITIAL_CDP_RENDER_URL', () => getInitialRenderCdp().url);
defineLazyProperty(configExports, '_INITIAL_CDP_PUBLISH_URL', () => getInitialPublishCdp().url);
defineLazyProperty(configExports, 'WIN_DOWNLOAD_CANDIDATE_DIRS', () => getCachedDownloadDirs());
defineLazyProperty(configExports, 'WIN_DOWNLOADS_DIR', () => getDefaultDownloadsDir());

module.exports = configExports;

/**
 * engine/lifecycle.js: Centralized subprocess, CDP, per-storyboard atomic lockfile,
 * scratch directory, atomic I/O, streaming hash, and OS signal lifecycle management
 * (zero runtime npm dependencies).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const config = require('./config');

const DEFAULT_TIMEOUTS = Object.freeze({
  VIDEOGEN_FFMPEG_TIMEOUT_MS: 600000,
  VIDEOGEN_FFPROBE_TIMEOUT_MS: 30000,
  VIDEOGEN_TTS_TIMEOUT_MS: 600000,
  VIDEOGEN_HYPERFRAMES_TIMEOUT_MS: 600000,
  VIDEOGEN_HTTP_TIMEOUT_MS: 15000,
  VIDEOGEN_LOCK_STALE_MS: 3600000
});

const DEFAULT_SHUTDOWN_GRACE_MS = 500;
const DEFAULT_LOCK_STALE_MS = DEFAULT_TIMEOUTS.VIDEOGEN_LOCK_STALE_MS;
const DEFAULT_LOCK_CORRUPT_GRACE_MS = 2000;
const DEFAULT_RECLAIM_GUARD_STALE_MS = 10000;
const RECLAIM_GUARD_RETRY_WAIT_MS = 20;
const MAX_LOCK_ACQUIRE_ATTEMPTS = 5;

const trackedChildren = new Set();
const registeredTempDirs = new Set();
const activeStoryboardLocks = new Map();

let handlersInstalled = false;
let exitLockHandlerInstalled = false;
let shuttingDown = false;
let sigintListener = null;
let sigtermListener = null;
let tmpCounter = 0;

/**
 * Parse a positive finite integer timeout from an environment variable with fallback default.
 * Reads process.env dynamically so runtime/test overrides take effect immediately.
 * @param {string} envKey
 * @param {number} defaultMs
 * @returns {number}
 */
function getTimeoutMs(envKey, defaultMs) {
  const raw = process.env[envKey];
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return defaultMs;
}

function getFfmpegTimeoutMs() {
  return getTimeoutMs('VIDEOGEN_FFMPEG_TIMEOUT_MS', DEFAULT_TIMEOUTS.VIDEOGEN_FFMPEG_TIMEOUT_MS);
}

function getFfprobeTimeoutMs() {
  return getTimeoutMs('VIDEOGEN_FFPROBE_TIMEOUT_MS', DEFAULT_TIMEOUTS.VIDEOGEN_FFPROBE_TIMEOUT_MS);
}

function getTtsTimeoutMs() {
  return getTimeoutMs('VIDEOGEN_TTS_TIMEOUT_MS', DEFAULT_TIMEOUTS.VIDEOGEN_TTS_TIMEOUT_MS);
}

function getHyperframesTimeoutMs() {
  return getTimeoutMs('VIDEOGEN_HYPERFRAMES_TIMEOUT_MS', DEFAULT_TIMEOUTS.VIDEOGEN_HYPERFRAMES_TIMEOUT_MS);
}

function getHttpTimeoutMs() {
  return getTimeoutMs('VIDEOGEN_HTTP_TIMEOUT_MS', DEFAULT_TIMEOUTS.VIDEOGEN_HTTP_TIMEOUT_MS);
}

function inferDefaultTimeoutMs(bin, timeoutKind = null) {
  const kind = timeoutKind ? String(timeoutKind).trim().toLowerCase() : '';
  if (kind === 'ffprobe') return getFfprobeTimeoutMs();
  if (kind === 'ffmpeg') return getFfmpegTimeoutMs();
  if (kind === 'tts') return getTtsTimeoutMs();
  if (kind === 'hyperframes') return getHyperframesTimeoutMs();
  if (kind === 'http') return getHttpTimeoutMs();

  const base = path.basename(String(bin || '')).toLowerCase();
  if (base.includes('ffprobe')) return getFfprobeTimeoutMs();
  if (base.includes('ffmpeg')) return getFfmpegTimeoutMs();
  if (base.includes('python')) return getTtsTimeoutMs();
  if (base === 'npx' || base === 'npx.cmd' || base.includes('hyperframes')) return getHyperframesTimeoutMs();
  if (base === 'curl' || base === 'curl.exe') return Math.max(130000, getHttpTimeoutMs());
  return getFfmpegTimeoutMs();
}

/**
 * Execute a subprocess synchronously with a guaranteed bounded timeout.
 * @param {string} bin
 * @param {string[]} [args=[]]
 * @param {object} [opts={}]
 */
function runExecFileSync(bin, args = [], opts = {}) {
  const { timeoutKind, ...rest } = opts || {};
  const timeout = (typeof rest.timeout === 'number' && Number.isFinite(rest.timeout) && rest.timeout > 0)
    ? rest.timeout
    : inferDefaultTimeoutMs(bin, timeoutKind);

  return execFileSync(bin, args, {
    ...rest,
    timeout,
    killSignal: rest.killSignal || 'SIGTERM'
  });
}

/**
 * Execute spawnSync with a guaranteed bounded timeout.
 * @param {string} bin
 * @param {string[]} [args=[]]
 * @param {object} [opts={}]
 */
function runSpawnSync(bin, args = [], opts = {}) {
  const { timeoutKind, ...rest } = opts || {};
  const timeout = (typeof rest.timeout === 'number' && Number.isFinite(rest.timeout) && rest.timeout > 0)
    ? rest.timeout
    : inferDefaultTimeoutMs(bin, timeoutKind);

  return spawnSync(bin, args, {
    ...rest,
    timeout,
    killSignal: rest.killSignal || 'SIGTERM'
  });
}

/**
 * Track an asynchronous ChildProcess (spawn/fork) so SIGINT/SIGTERM terminates it cleanly.
 * Automatically untracks once the child exits or fails to spawn.
 * @param {import('child_process').ChildProcess} child
 */
function trackChildProcess(child) {
  if (!child || typeof child !== 'object') return child;
  trackedChildren.add(child);
  const cleanup = () => {
    trackedChildren.delete(child);
  };
  if (typeof child.once === 'function') {
    child.once('exit', cleanup);
    child.once('close', cleanup);
    child.once('error', cleanup);
  }
  return child;
}

function untrackChildProcess(child) {
  trackedChildren.delete(child);
}

function getTrackedChildrenCount() {
  return trackedChildren.size;
}

/**
 * Register a per-invocation temporary/scratch directory for automatic cleanup on SIGINT/SIGTERM.
 * @param {string} dirPath
 * @returns {string}
 */
function registerTempDir(dirPath) {
  if (!dirPath) return dirPath;
  const resolved = path.resolve(dirPath);
  registeredTempDirs.add(resolved);
  return resolved;
}

function unregisterTempDir(dirPath) {
  if (!dirPath) return;
  registeredTempDirs.delete(path.resolve(dirPath));
}

function getRegisteredTempDirs() {
  return Array.from(registeredTempDirs);
}

function cleanupTempDirs() {
  for (const dir of Array.from(registeredTempDirs)) {
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {}
    if (!fs.existsSync(dir)) {
      registeredTempDirs.delete(dir);
    }
  }
}

function isChildAlive(child) {
  if (!child) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode !== null && child.signalCode !== undefined) return false;
  if (!child.pid) return false;
  try {
    process.kill(child.pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function closeAllCdpClientsSafe() {
  try {
    const cdp = require('./cdp');
    if (cdp && typeof cdp.closeAllClients === 'function') {
      cdp.closeAllClients();
    }
  } catch {}
}

function performSignalShutdown(signal, options = {}) {
  if (shuttingDown) return;
  shuttingDown = true;

  const exitCode = signal === 'SIGINT' ? 130 : (signal === 'SIGTERM' ? 143 : 1);
  const graceMs = (typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs >= 0)
    ? options.graceMs
    : getTimeoutMs('VIDEOGEN_SHUTDOWN_GRACE_MS', DEFAULT_SHUTDOWN_GRACE_MS);

  closeAllCdpClientsSafe();

  const liveChildren = Array.from(trackedChildren).filter(isChildAlive);
  for (const child of liveChildren) {
    try {
      child.kill('SIGTERM');
    } catch {}
  }

  if (liveChildren.length === 0) {
    cleanupTempDirs();
    releaseAllStoryboardLocks();
    process.exit(exitCode);
    return;
  }

  let finished = false;
  const finalize = () => {
    if (finished) return;
    finished = true;
    for (const child of liveChildren) {
      if (isChildAlive(child)) {
        try {
          child.kill('SIGKILL');
        } catch {}
        if (child.pid) {
          try {
            process.kill(child.pid, 'SIGKILL');
          } catch {}
        }
      }
    }
    cleanupTempDirs();
    releaseAllStoryboardLocks();
    process.exit(exitCode);
  };

  let remaining = liveChildren.length;
  const onChildDone = () => {
    remaining--;
    if (remaining <= 0) {
      clearTimeout(graceTimer);
      finalize();
    }
  };

  for (const child of liveChildren) {
    if (!isChildAlive(child)) {
      remaining--;
    } else if (typeof child.once === 'function') {
      child.once('exit', onChildDone);
    }
  }

  if (remaining <= 0) {
    finalize();
    return;
  }

  const graceTimer = setTimeout(finalize, graceMs);
}

/**
 * Idempotently install SIGINT and SIGTERM handlers once per process.
 * On signal: sends SIGTERM (then SIGKILL after grace window) to tracked children,
 * closes all pooled CDP clients, removes registered temp dirs, and exits 130 / 143.
 */
function installSignalHandlers(options = {}) {
  if (handlersInstalled) return false;
  handlersInstalled = true;
  sigintListener = () => performSignalShutdown('SIGINT', options);
  sigtermListener = () => performSignalShutdown('SIGTERM', options);
  process.on('SIGINT', sigintListener);
  process.on('SIGTERM', sigtermListener);
  return true;
}

/**
 * Verify that targetPath is not an escaping symlink (and stays inside baseDir if provided).
 * Rejects any symlink at targetPath pointing outside its parent directory (or baseDir).
 */
function assertSafeWriteTarget(targetPath, options = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('Invalid target path for atomic write');
  }
  const resolvedTarget = path.resolve(targetPath);
  const parentDir = path.dirname(resolvedTarget);

  if (options.baseDir) {
    const resolvedBase = path.resolve(options.baseDir);
    if (!config.isPathContained(resolvedBase, resolvedTarget)) {
      throw new Error(`Refusing atomic write outside base directory: ${targetPath}`);
    }
  }

  let realParent = parentDir;
  if (fs.existsSync(parentDir)) {
    realParent = fs.realpathSync(parentDir);
    if (options.baseDir && fs.existsSync(path.resolve(options.baseDir))) {
      const realBase = fs.realpathSync(path.resolve(options.baseDir));
      if (!config.isPathContained(realBase, realParent)) {
        throw new Error(`Refusing atomic write via symlinked parent escaping base directory: ${targetPath}`);
      }
    }
  }

  let stat = null;
  try {
    stat = fs.lstatSync(resolvedTarget);
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }

  if (stat && stat.isSymbolicLink()) {
    const rawLink = fs.readlinkSync(resolvedTarget);
    const resolvedLink = path.resolve(realParent, rawLink);
    const containmentRoot = (options.baseDir && fs.existsSync(path.resolve(options.baseDir)))
      ? fs.realpathSync(path.resolve(options.baseDir))
      : realParent;

    if (!config.isPathContained(containmentRoot, resolvedLink)) {
      throw new Error(`Refusing atomic write to escaping symlink: ${targetPath} -> ${rawLink}`);
    }
    try {
      const realLink = fs.realpathSync(resolvedTarget);
      if (!config.isPathContained(containmentRoot, realLink)) {
        throw new Error(`Refusing atomic write to escaping symlink: ${targetPath} -> ${realLink}`);
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
  }

  return resolvedTarget;
}

/**
 * Atomically write data to targetPath via a same-directory temporary file
 * (`<targetPath>.tmp.<pid>.<ts>`) followed by `fs.renameSync`.
 * Rejects escaping symlinks and always cleans up the temp file on failure.
 * @param {string} targetPath
 * @param {string|Buffer|Uint8Array} data
 * @param {object|string} [options]
 */
function writeFileAtomically(targetPath, data, options = {}) {
  const opts = typeof options === 'string' ? { encoding: options } : (options || {});
  const resolvedTarget = assertSafeWriteTarget(targetPath, opts);
  const parentDir = path.dirname(resolvedTarget);

  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
    // Re-verify after parent creation in case an ancestor was a symlink
    assertSafeWriteTarget(resolvedTarget, opts);
  }

  const ts = Date.now();
  let tmpPath = `${resolvedTarget}.tmp.${process.pid}.${ts}`;
  if (fs.existsSync(tmpPath)) {
    tmpCounter = (tmpCounter + 1) % 1000000;
    tmpPath = `${resolvedTarget}.tmp.${process.pid}.${ts}.${tmpCounter}`;
  }

  const writeOpts = {};
  if (opts.encoding !== undefined) writeOpts.encoding = opts.encoding;
  if (opts.mode !== undefined) writeOpts.mode = opts.mode;

  try {
    fs.writeFileSync(tmpPath, data, writeOpts);
    fs.renameSync(tmpPath, resolvedTarget);
    return resolvedTarget;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Compute lowercase hex SHA-256 digest of a file using O(1) streaming RAM.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
function hashFileSha256Stream(filePath) {
  return new Promise((resolve, reject) => {
    if (!filePath || typeof filePath !== 'string') {
      reject(new Error('hashFileSha256Stream requires a valid file path'));
      return;
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Compute lowercase hex MD5 digest of a file using O(1) streaming RAM.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
function hashFileMd5Stream(filePath) {
  return new Promise((resolve, reject) => {
    if (!filePath || typeof filePath !== 'string') {
      reject(new Error('hashFileMd5Stream requires a valid file path'));
      return;
    }
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Compute lowercase hex MD5 digest of a file synchronously using a fixed-size chunk buffer (O(1) RAM).
 * Suitable for synchronous callers (e.g. cache fingerprinting, static cut verification) on large media files.
 * @param {string} filePath
 * @param {number} [chunkSize=65536]
 * @returns {string}
 */
function hashFileMd5ChunkedSync(filePath, chunkSize = 65536) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('hashFileMd5ChunkedSync requires a valid file path');
  }
  const size = (typeof chunkSize === 'number' && Number.isFinite(chunkSize) && chunkSize >= 1024)
    ? Math.floor(chunkSize)
    : 65536;
  const hash = crypto.createHash('md5');
  const buf = Buffer.allocUnsafe(size);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, size, null)) > 0) {
      hash.update(bytesRead === size ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function getLockStaleMs(options = {}) {
  if (typeof options.staleMs === 'number' && Number.isFinite(options.staleMs) && options.staleMs > 0) {
    return Math.floor(options.staleMs);
  }
  const env = (options && options.env) ? options.env : process.env;
  const raw = env.VIDEOGEN_LOCK_STALE_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_LOCK_STALE_MS;
}

function getLockDir(options = {}) {
  if (options && options.lockDir) {
    return path.resolve(options.lockDir);
  }
  return path.join(config.RENDERS_DIR, '.locks');
}

/**
 * Derive a consistent, sanitized storyboard lock identifier across run, loop, render, voice, and assemble.
 */
function resolveStoryboardLockId(sb, sbPath = '') {
  if (typeof sb === 'string' && !sbPath) {
    return config.sanitizeIdentifier(path.basename(sb, '.json'), 'episode');
  }
  const baseName = sbPath ? path.basename(String(sbPath), '.json') : '';
  const rawId = (sb && typeof sb === 'object'
    ? (sb.series_id || (sb.project && sb.project.id ? sb.project.id : '') || sb.project_name)
    : '') || baseName || 'episode';
  return config.sanitizeIdentifier(String(rawId), 'episode');
}

function getStoryboardLockPath(storyboardId, options = {}) {
  const safeId = config.sanitizeIdentifier(String(storyboardId || ''), 'storyboard');
  const lockDir = getLockDir(options);
  const lockPath = path.resolve(lockDir, `${safeId}.lock`);
  if (!config.isPathContained(lockDir, lockPath)) {
    throw new Error(`Unsafe storyboard lock path outside lock directory: ${lockPath}`);
  }
  return { safeId, lockDir, lockPath };
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
  } catch {}
}

function tryCreateLockFile(filePath, payload) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'wx', 0o600);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return false;
    }
    throw err;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch (writeErr) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(filePath); } catch {}
    throw writeErr;
  }
  try { fs.closeSync(fd); } catch {}
  return true;
}

function releaseOwnedFile(filePath, token, pid, hostname) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const disk = JSON.parse(raw);
    if (
      disk &&
      disk.token === token &&
      disk.pid === pid &&
      disk.hostname === hostname
    ) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
  }
  return false;
}

function acquireReclaimGuard(guardPath, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const staleMs = (typeof options.reclaimGuardStaleMs === 'number' && Number.isFinite(options.reclaimGuardStaleMs) && options.reclaimGuardStaleMs > 0)
    ? Math.floor(options.reclaimGuardStaleMs)
    : DEFAULT_RECLAIM_GUARD_STALE_MS;
  const hostname = options.hostname || os.hostname();
  const checkPidAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = crypto.randomUUID();
    const payload = {
      pid: process.pid,
      hostname,
      token,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + staleMs).toISOString()
    };
    if (tryCreateLockFile(guardPath, payload)) {
      return { guardPath, token, pid: process.pid, hostname };
    }

    const inspected = inspectStoryboardLock(guardPath, {
      ...options,
      now,
      staleMs,
      hostname,
      isPidAlive: checkPidAlive
    });
    if (!inspected.exists) {
      continue;
    }
    if (!inspected.reclaimable) {
      return null;
    }
    try {
      const currentRaw = fs.readFileSync(guardPath, 'utf8');
      if (currentRaw === inspected.raw) {
        fs.unlinkSync(guardPath);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }
  return null;
}

function ensureExitLockHandler() {
  if (exitLockHandlerInstalled) return;
  exitLockHandlerInstalled = true;
  process.once('exit', () => {
    releaseAllStoryboardLocks();
  });
}

function inspectStoryboardLock(lockPath, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const staleMs = getLockStaleMs(options);
  const corruptGraceMs = (typeof options.corruptGraceMs === 'number' && Number.isFinite(options.corruptGraceMs) && options.corruptGraceMs >= 0)
    ? options.corruptGraceMs
    : DEFAULT_LOCK_CORRUPT_GRACE_MS;
  const currentHostname = options.hostname || os.hostname();
  const checkPidAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;

  let stat;
  let raw;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, reclaimable: false, reason: 'missing', raw: null, data: null };
    }
    throw err;
  }

  let data = null;
  let validShape = false;
  try {
    data = JSON.parse(raw);
    validShape = Boolean(
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      Number.isInteger(data.pid) &&
      data.pid > 0 &&
      typeof data.hostname === 'string' &&
      data.hostname.length > 0
    );
  } catch {}

  if (!validShape) {
    const ageMs = Math.max(0, now - stat.mtimeMs);
    if (ageMs >= corruptGraceMs) {
      return {
        exists: true,
        reclaimable: true,
        reason: 'corrupt_past_grace',
        raw,
        data: null,
        ageMs,
        corruptGraceMs
      };
    }
    return {
      exists: true,
      reclaimable: false,
      reason: 'corrupt_within_grace',
      raw,
      data: null,
      ageMs,
      corruptGraceMs
    };
  }

  const expiresAtMs = typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
  const acquiredAtMs = typeof data.acquiredAt === 'string' ? Date.parse(data.acquiredAt) : stat.mtimeMs;
  const expiredByField = Number.isFinite(expiresAtMs) && now >= expiresAtMs;
  const expiredByTtl = Number.isFinite(acquiredAtMs) && (now - acquiredAtMs) >= staleMs;

  if (data.hostname === currentHostname) {
    const alive = Boolean(checkPidAlive(data.pid));
    if (!alive) {
      return {
        exists: true,
        reclaimable: true,
        reason: 'dead_pid',
        raw,
        data
      };
    }
  }

  if (expiredByField || expiredByTtl) {
    return {
      exists: true,
      reclaimable: true,
      reason: 'expired',
      raw,
      data
    };
  }

  return {
    exists: true,
    reclaimable: false,
    reason: 'active',
    raw,
    data
  };
}

function buildStoryboardLockedError(storyboardId, lockPath, inspection) {
  let msg;
  if (inspection && inspection.data) {
    const { pid, hostname, acquiredAt, expiresAt } = inspection.data;
    msg =
      `Storyboard "${storyboardId}" is currently locked by PID ${pid} on host "${hostname}" ` +
      `(lockfile: ${lockPath}${acquiredAt ? `, acquiredAt: ${acquiredAt}` : ''}${expiresAt ? `, expiresAt: ${expiresAt}` : ''}). ` +
      `Wait for the active process to finish or remove the lockfile if confirmed stale.`;
  } else if (inspection && inspection.reason === 'corrupt_within_grace') {
    msg =
      `Storyboard "${storyboardId}" lockfile is currently being initialized or unreadable within the ` +
      `${inspection.corruptGraceMs}ms grace window (lockfile: ${lockPath}). Retry shortly.`;
  } else {
    msg = `Storyboard "${storyboardId}" is currently locked (lockfile: ${lockPath}).`;
  }
  const err = new Error(msg);
  err.code = 'STORYBOARD_LOCKED';
  err.storyboardId = storyboardId;
  err.lockPath = lockPath;
  err.holder = inspection && inspection.data ? inspection.data : null;
  return err;
}

function createLockHandle(entry, { reentrant = false } = {}) {
  let released = false;
  return {
    lockPath: entry.lockPath,
    storyboardId: entry.storyboardId,
    pid: entry.pid,
    hostname: entry.hostname,
    token: entry.token,
    acquiredAt: entry.acquiredAt,
    expiresAt: entry.expiresAt,
    reentrant,
    owned: Boolean(entry.owned),
    release() {
      if (released) return false;
      released = true;
      if (!entry.owned) {
        return false;
      }
      return releaseStoryboardLock(entry);
    }
  };
}

/**
 * Atomically acquire a per-storyboard lockfile via fs.openSync(lockPath, 'wx').
 * Supports:
 * - Same-process nested re-entrancy via reference counting
 * - Safe stale lock reclamation (dead PID on same host, expired TTL, or corrupt past grace window)
 */
function acquireStoryboardLock(storyboardId, options = {}) {
  const { safeId, lockDir, lockPath } = getStoryboardLockPath(storyboardId, options);
  const currentHostname = options.hostname || os.hostname();
  const staleMs = getLockStaleMs(options);
  const checkPidAlive = typeof options.isPidAlive === 'function' ? options.isPidAlive : isPidAlive;

  // 1. Same-process re-entrancy
  const existingLocal = activeStoryboardLocks.get(lockPath);
  if (existingLocal && existingLocal.owned) {
    existingLocal.refCount++;
    return createLockHandle(existingLocal, { reentrant: true });
  }

  fs.mkdirSync(lockDir, { recursive: true });
  ensureExitLockHandler();

  const registerOwnedLock = (payload) => {
    const entry = {
      ...payload,
      lockPath,
      owned: true,
      refCount: 1
    };
    activeStoryboardLocks.set(lockPath, entry);
    return createLockHandle(entry, { reentrant: false });
  };

  const reclaimGuardPath = `${lockPath}.reclaim`;
  let lastInspection = null;
  for (let attempt = 0; attempt < MAX_LOCK_ACQUIRE_ATTEMPTS; attempt++) {
    const attemptNow = typeof options.now === 'number' ? options.now : Date.now();
    const token = crypto.randomUUID();
    const acquiredAt = new Date(attemptNow).toISOString();
    const expiresAt = new Date(attemptNow + staleMs).toISOString();
    const payload = {
      pid: process.pid,
      hostname: currentHostname,
      storyboardId: safeId,
      token,
      acquiredAt,
      expiresAt
    };

    if (tryCreateLockFile(lockPath, payload)) {
      return registerOwnedLock(payload);
    }

    // Lockfile already exists -> inspect for staleness or active ownership
    const inspected = inspectStoryboardLock(lockPath, {
      ...options,
      now: attemptNow,
      staleMs,
      hostname: currentHostname,
      isPidAlive: checkPidAlive
    });
    lastInspection = inspected;

    if (!inspected.exists) {
      continue;
    }

    if (!inspected.reclaimable) {
      throw buildStoryboardLockedError(safeId, lockPath, inspected);
    }

    const guard = acquireReclaimGuard(reclaimGuardPath, {
      ...options,
      now: attemptNow,
      hostname: currentHostname,
      isPidAlive: checkPidAlive
    });
    if (!guard) {
      sleepSync(RECLAIM_GUARD_RETRY_WAIT_MS);
      continue;
    }

    try {
      const reinspected = inspectStoryboardLock(lockPath, {
        ...options,
        now: attemptNow,
        staleMs,
        hostname: currentHostname,
        isPidAlive: checkPidAlive
      });
      lastInspection = reinspected;

      if (reinspected.exists && !reinspected.reclaimable) {
        throw buildStoryboardLockedError(safeId, lockPath, reinspected);
      }

      if (reinspected.exists) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
            throw unlinkErr;
          }
        }
      }

      if (tryCreateLockFile(lockPath, payload)) {
        return registerOwnedLock(payload);
      }
    } finally {
      releaseOwnedFile(guard.guardPath, guard.token, guard.pid, guard.hostname);
    }
  }

  throw buildStoryboardLockedError(safeId, lockPath, lastInspection);
}

/**
 * Ownership-safe release of a storyboard lockfile.
 * Verifies on-disk { token, pid, hostname } before unlinking so a process never deletes another process's lock.
 */
function releaseStoryboardLock(handleOrEntry, options = {}) {
  if (!handleOrEntry) return false;
  const lockPath = typeof handleOrEntry === 'string'
    ? path.resolve(handleOrEntry)
    : handleOrEntry.lockPath;
  if (!lockPath) return false;

  const entry = activeStoryboardLocks.get(lockPath);
  if (!entry || !entry.owned) {
    return false;
  }

  if (!options.force && entry.refCount > 1) {
    entry.refCount--;
    return false;
  }

  activeStoryboardLocks.delete(lockPath);
  return releaseOwnedFile(lockPath, entry.token, entry.pid, entry.hostname);
}

function releaseAllStoryboardLocks() {
  const entries = Array.from(activeStoryboardLocks.values());
  let count = 0;
  for (const entry of entries) {
    if (releaseStoryboardLock(entry, { force: true })) {
      count++;
    }
  }
  return count;
}

async function withStoryboardLock(storyboardId, fn, options = {}) {
  const handle = acquireStoryboardLock(storyboardId, options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}

module.exports = {
  DEFAULT_TIMEOUTS,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_CORRUPT_GRACE_MS,
  getTimeoutMs,
  getFfmpegTimeoutMs,
  getFfprobeTimeoutMs,
  getTtsTimeoutMs,
  getHyperframesTimeoutMs,
  getHttpTimeoutMs,
  getLockStaleMs,
  getLockDir,
  resolveStoryboardLockId,
  getStoryboardLockPath,
  isPidAlive,
  inspectStoryboardLock,
  acquireStoryboardLock,
  releaseStoryboardLock,
  releaseAllStoryboardLocks,
  withStoryboardLock,
  runExecFileSync,
  runSpawnSync,
  trackChildProcess,
  untrackChildProcess,
  getTrackedChildrenCount,
  registerTempDir,
  unregisterTempDir,
  getRegisteredTempDirs,
  cleanupTempDirs,
  installSignalHandlers,
  assertSafeWriteTarget,
  writeFileAtomically,
  hashFileSha256Stream,
  hashFileMd5Stream,
  hashFileMd5ChunkedSync
};

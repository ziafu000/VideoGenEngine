/**
 * engine/lifecycle.js: Centralized subprocess, CDP, scratch directory, atomic I/O,
 * streaming hash, and OS signal lifecycle management (zero runtime npm dependencies).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const config = require('./config');

const DEFAULT_TIMEOUTS = Object.freeze({
  VIDEOGEN_FFMPEG_TIMEOUT_MS: 600000,
  VIDEOGEN_FFPROBE_TIMEOUT_MS: 30000,
  VIDEOGEN_TTS_TIMEOUT_MS: 600000,
  VIDEOGEN_HYPERFRAMES_TIMEOUT_MS: 600000,
  VIDEOGEN_HTTP_TIMEOUT_MS: 15000
});

const DEFAULT_SHUTDOWN_GRACE_MS = 500;

const trackedChildren = new Set();
const registeredTempDirs = new Set();

let handlersInstalled = false;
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

module.exports = {
  DEFAULT_TIMEOUTS,
  getTimeoutMs,
  getFfmpegTimeoutMs,
  getFfprobeTimeoutMs,
  getTtsTimeoutMs,
  getHyperframesTimeoutMs,
  getHttpTimeoutMs,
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
  hashFileSha256Stream
};

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const { listPages } = require('./cdp');

async function runDoctor() {
  console.log(`\n============================================================`);
  console.log(`  VIDEOGEN ENGINE — SYSTEM HEALTH & SECURITY PREFLIGHT`);
  console.log(`============================================================\n`);

  let allOk = true;

  // 1. Node.js Version Check
  const nodeVer = process.version;
  const major = parseInt(nodeVer.slice(1).split('.')[0], 10);
  if (major >= 20) {
    console.log(`  [✓] Node.js Runtime: ${nodeVer} (Supported >= 20.0.0)`);
  } else {
    console.log(`  [✗] Node.js Runtime: ${nodeVer} (Requires >= 20.0.0)`);
    allOk = false;
  }

  // 2. FFmpeg & FFprobe Check
  try {
    const ffmpegVer = lifecycle.runExecFileSync('ffmpeg', ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeoutKind: 'ffprobe' }).split('\n')[0];
    console.log(`  [✓] FFmpeg: ${ffmpegVer.split(' Copyright')[0]}`);
  } catch {
    console.log(`  [✗] FFmpeg: 'ffmpeg' executable not found on PATH.`);
    allOk = false;
  }

  try {
    const ffprobeVer = lifecycle.runExecFileSync('ffprobe', ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeoutKind: 'ffprobe' }).split('\n')[0];
    console.log(`  [✓] FFprobe: ${ffprobeVer.split(' Copyright')[0]}`);
  } catch {
    console.log(`  [✗] FFprobe: 'ffprobe' executable not found on PATH.`);
    allOk = false;
  }

  // 3. Environment & User Detection
  const platformLabel = process.platform === 'win32'
    ? 'Windows Native (win32)'
    : process.platform === 'darwin'
      ? 'macOS (darwin)'
      : (fs.existsSync('/mnt/c/Windows') || process.env.WSL_DISTRO_NAME ? 'Linux WSL2' : 'Linux Native');
  console.log(`  [✓] Platform: ${platformLabel}`);
  console.log(`  [✓] OS / Windows User: ${config.WIN_USER} (Auto-detected)`);
  console.log(`  [✓] Host IP (CDP Target): ${config.WIN_HOST}`);
  if (config.shouldSyncDownloads()) {
    console.log(`  [✓] Downloads Sync: Enabled (${config.WIN_DOWNLOADS_DIR})`);
    if (fs.existsSync(config.WIN_DOWNLOADS_DIR)) {
      console.log(`      └─ Status: Exists and accessible`);
    } else {
      console.log(`      └─ [!] Warning: Downloads directory does not exist (${config.WIN_DOWNLOADS_DIR})`);
    }
  } else {
    console.log(`  [i] Downloads Sync: Disabled (default; set VIDEOGEN_SYNC_DOWNLOADS=1 to enable)`);
  }

  // 4. PowerShell / OS Shell Check
  if (process.platform === 'darwin') {
    console.log(`  [✓] System Shell: ${process.env.SHELL || '/bin/zsh'}`);
  } else {
    const psCmd = config.getPowerShellCmd();
    console.log(`  [✓] Shell / PowerShell Executable: ${psCmd}`);
  }

  // 5. Chrome DevTools Protocol Bridge Check
  try {
    const bridge = require('./bridge');
    await bridge.isBridgeRunning();
    const res = await fetch(`${config.CDP_URL}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = await res.json();
      console.log(`  [✓] CDP Bridge (${config.CDP_URL}): ONLINE (${data.Browser || 'Chrome'})`);

      // 6. Check Active Tabs
      const pages = await listPages();
      const pageUrls = pages.filter(p => p.type === 'page').map(p => p.url);

      const hasFlow = pageUrls.some(u => u.includes('flow.google.com'));
      const hasEleven = pageUrls.some(u => u.includes('elevenlabs.io'));

      console.log(`  [${hasFlow ? '✓' : '!'}] Google Flow Tab: ${hasFlow ? 'Open' : 'Not open (auto-opened when needed)'}`);
      console.log(`  [${hasEleven ? '✓' : '!'}] ElevenLabs Tab: ${hasEleven ? 'Open' : 'Not open (auto-opened when needed)'}`);
    } else {
      console.log(`  [!] CDP Bridge (${config.CDP_URL}): HTTP status ${res.status}`);
    }
  } catch {
    console.log(`  [!] CDP Bridge (${config.CDP_URL}): OFFLINE (bridge not running or Chrome closed; optional for headless workflows)`);
    console.log(`      └─ Hint: Run './videogen bridge' when using optional CDP adapters`);
  }

  // 7. TypeSafe Jev AI Key Check
  const tsKey = process.env.TYPESAFE_API_KEY;
  if (tsKey && tsKey.trim().length > 0) {
    const masked = tsKey.slice(0, 4) + '...' + tsKey.slice(-4);
    console.log(`  [✓] TypeSafe AI Key (Jev Decider): Configured (${masked})`);
  } else {
    console.log(`  [i] TypeSafe AI Key: Not configured (using heuristic DOM fallback)`);
  }

  // 8. Quota Preflight Audit (quota-axi)
  try {
    const { spawnSync } = require('child_process');
    const res = spawnSync('quota-axi', ['--provider', 'elevenlabs', '--json'], {
      encoding: 'utf8',
      timeout: 5000
    });
    if (res.stdout) {
      try {
        const data = JSON.parse(res.stdout);
        const p = data.providers?.find(item => item.provider === 'elevenlabs');
        if (p) {
          if (p.notSetUp || p.state?.status === 'auth_required') {
            console.log(`  [i] Quota Preflight (ElevenLabs via quota-axi): CLI API key not configured`);
            console.log(`      └─ Mode: Use local VieNeu / F5-TTS or optional ElevenLabs CDP session`);
          } else {
            const avail = p.quotaSemantics?.effectiveAvailability?.[0];
            const win = p.windows?.[0];
            const pct = avail?.effectivePercentRemaining ?? win?.percentRemaining ?? null;
            const resetsAt = win?.resetsAt || 'N/A';
            if (pct !== null && pct <= 0) {
              console.log(`  [!] Quota Preflight (ElevenLabs): Quota exhausted (0%)! Resets at: ${resetsAt}`);
              console.log(`      └─ Hint: Switch voice.provider to "f5-tts" or "vieneu"`);
            } else if (pct !== null) {
              console.log(`  [✓] Quota Preflight (ElevenLabs): ~${pct}% quota remaining (Resets: ${resetsAt})`);
            } else {
              console.log(`  [✓] Quota Preflight (ElevenLabs): Status ${p.state?.status || 'Active'}`);
            }
          }
        } else {
          console.log(`  [i] Quota Preflight: ElevenLabs not listed in quota-axi`);
        }
      } catch {
        console.log(`  [i] Quota Preflight: Could not parse JSON output from quota-axi`);
      }
    } else {
      console.log(`  [i] Quota Preflight: quota-axi not installed (preflight skipped)`);
    }
  } catch {
    console.log(`  [i] Quota Preflight: quota-axi not installed (preflight skipped)`);
  }

  // 9. Optional 3D Base Reference Engine Capabilities (Blender + Forma — never fails allOk)
  checkOptional3DCapabilities();

  // 9b. Optional Unified Provider Registry Diagnostics (google-flow CDP + gateway env — never fails allOk when gateway is unconfigured)
  await checkOptionalProviders();

  // 10. Open-Source IP Security & Gitignore Hygiene
  const secOk = await runSecurityChecks(config.PROJECT_DIR);
  if (!secOk) {
    allOk = false;
  }

  console.log(`\n============================================================`);
  if (allOk) {
    console.log(`  ✓ SYSTEM HEALTH & ZERO-LEAK PREFLIGHT PASSED!`);
  } else {
    console.log(`  ✗ RESOLVE THE ERRORS ABOVE BEFORE CONTINUING.`);
  }
  console.log(`============================================================\n`);
  return allOk;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BINARY_EXTENSIONS = new Set([
  '.mp4', '.mov', '.mkv', '.avi', '.webm', '.gif', '.webp',
  '.png', '.jpg', '.jpeg', '.ico', '.bmp', '.tif', '.tiff',
  '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac',
  '.glb', '.gltf', '.blend', '.fbx', '.obj',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.sqlite', '.db'
]);

function isBinaryFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const probe = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    return probe.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function isBlockedEnvFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const base = path.posix.basename(norm);
  const isEnv = base === '.env' || base.startsWith('.env.') || base.endsWith('.env');
  return isEnv && base !== '.env.example';
}

function isBlockedPrivateDirPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.posix.basename(norm) === '.gitkeep') return false;
  return /^(?:assets|audio|output|renders|storyboards)\//.test(norm);
}

/**
 * Build Zero-Leak regex patterns using structural rules and optional custom tokens from local .env.
 * Strictly contains zero hardcoded private channel/personal identifiers in tracked code.
 */
function buildLeakPatterns(projectDir = config.PROJECT_DIR) {
  const patterns = [
    {
      name: 'YouTube Channel ID',
      regex: /(?:^|[^a-zA-Z0-9_-])UC[a-zA-Z0-9_-]{22}(?:$|[^a-zA-Z0-9_-])/i
    },
    {
      name: 'API Key / Secret Token Pattern',
      regex: /(?:^|[^a-zA-Z0-9_-])(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-proj-[a-zA-Z0-9_-]{20,}|sk-or-v1-[a-f0-9]{32,}|sk-[a-zA-Z0-9]{20,}|vck_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16})(?:$|[^a-zA-Z0-9_-])/
    },
    {
      name: 'Private Key Block (PEM)',
      regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
    },
    {
      name: 'Private Local Home Path',
      regex: /(?:^|[^a-zA-Z0-9_.:-])(?:\/home\/|\/Users\/|\/mnt\/[a-zA-Z]\/Users\/|[a-zA-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))(?!(?:your[_a-z0-9-]*|user|username|example|sample|demo|test|testuser|synthetic|alice|bob|placeholder|default|public|guest|runner|runneradmin)(?:$|[^a-zA-Z0-9._-]))[a-zA-Z0-9._-]+/i
    }
  ];

  const customTokens = new Set();
  const isPlaceholderToken = (tok) => /^YOUR_[A-Z0-9_]+$/i.test(tok) || /^your[-_]/i.test(tok) || /^(?:example|sample|placeholder)$/i.test(tok);
  const stripOuterQuotes = (raw) => {
    const t = String(raw || '').trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
    }
    return t;
  };
  const addSingleToken = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= 3 && !isPlaceholderToken(tok)) {
      customTokens.add(tok);
    }
  };
  const addTokensFromList = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = stripOuterQuotes(raw);
    for (const part of cleaned.split(/[|,]/)) {
      const tok = part.trim();
      if (tok && tok.length >= 3 && !isPlaceholderToken(tok)) {
        customTokens.add(tok);
      }
    }
  };
  const addTokensFromChannelsJson = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    try {
      const parsed = JSON.parse(stripOuterQuotes(raw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [alias, chId] of Object.entries(parsed)) {
          addSingleToken(alias);
          if (typeof chId === 'string') addSingleToken(chId);
        }
      }
    } catch {}
  };

  addTokensFromList(process.env.ZERO_LEAK_BLOCKLIST);
  addTokensFromList(process.env.PRIVATE_BLOCKLIST);
  addTokensFromList(process.env.LEAK_BLOCKLIST);
  addSingleToken(process.env.YOUTUBE_CHANNEL_ID);
  addTokensFromChannelsJson(process.env.YOUTUBE_CHANNELS_JSON);
  addSingleToken(process.env.VIDEOGEN_GATEWAY_API_KEY);
  addSingleToken(process.env.TYPESAFE_API_KEY);
  addSingleToken(process.env.FACEBOOK_ASSET_ID);
  addSingleToken(process.env.FACEBOOK_BUSINESS_ID);

  // Also parse local .env directly if present in projectDir
  const envFile = path.join(projectDir, '.env');
  if (fs.existsSync(envFile)) {
    try {
      const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const parsed = config.parseEnvLine(line);
        if (!parsed) continue;
        const { key, value: val } = parsed;
        if (key === 'YOUTUBE_CHANNELS_JSON') {
          addTokensFromChannelsJson(val);
        } else if (key === 'ZERO_LEAK_BLOCKLIST' || key === 'PRIVATE_BLOCKLIST' || key === 'LEAK_BLOCKLIST') {
          addTokensFromList(val);
        } else if (
          key === 'YOUTUBE_CHANNEL_ID' ||
          key === 'VIDEOGEN_GATEWAY_API_KEY' ||
          key === 'TYPESAFE_API_KEY' ||
          key === 'FACEBOOK_ASSET_ID' ||
          key === 'FACEBOOK_BUSINESS_ID'
        ) {
          addSingleToken(val);
        }
      }
    } catch {}
  }

  if (customTokens.size > 0) {
    const joined = Array.from(customTokens).map(escapeRegex).join('|');
    patterns.push({
      name: 'Custom Private Token (.env Blocklist)',
      regex: new RegExp(`(${joined})`, 'i')
    });
  }

  return patterns;
}

async function runSecurityChecks(projectDir = config.PROJECT_DIR) {
  let secOk = true;
  console.log(`\n--- OPEN-SOURCE SECURITY & ZERO-LEAK AUDIT ---`);
  try {
    // 10a. Check and enforce git core.hooksPath (.githooks/pre-commit)
    const hookFile = path.join(projectDir, '.githooks', 'pre-commit');
    let hooksPath = '';
    try {
      hooksPath = lifecycle.runExecFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
        encoding: 'utf8',
        cwd: projectDir,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeoutKind: 'ffprobe'
      }).trim();
    } catch {}

    if (hooksPath !== '.githooks') {
      try {
        lifecycle.runExecFileSync('git', ['config', '--local', 'core.hooksPath', '.githooks'], {
          cwd: projectDir,
          stdio: ['ignore', 'pipe', 'ignore'],
          timeoutKind: 'ffprobe'
        });
        hooksPath = lifecycle.runExecFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
          encoding: 'utf8',
          cwd: projectDir,
          stdio: ['ignore', 'pipe', 'ignore'],
          timeoutKind: 'ffprobe'
        }).trim();
      } catch {}
    }

    if (fs.existsSync(hookFile)) {
      try {
        const mode = fs.statSync(hookFile).mode;
        if ((mode & 0o111) === 0) {
          fs.chmodSync(hookFile, 0o755);
        }
      } catch {}
    }

    const hookExecOk = fs.existsSync(hookFile) && ((fs.statSync(hookFile).mode & 0o111) !== 0);
    if (hooksPath === '.githooks' && hookExecOk) {
      console.log(`  [✓] Git Pre-Commit Hook (core.hooksPath): Active (.githooks/pre-commit)`);
    } else {
      console.log(`  [✗] SECURITY ERROR: Git Pre-Commit Hook is not active (core.hooksPath=${hooksPath || 'unset'})`);
      secOk = false;
    }

    const trackedFiles = lifecycle.runExecFileSync('git', ['ls-files'], {
      encoding: 'utf8',
      cwd: projectDir,
      timeoutKind: 'ffprobe'
    })
      .split('\n')
      .map(f => f.trim())
      .filter(Boolean);

    const envTracked = trackedFiles.filter(isBlockedEnvFile);
    if (envTracked.length === 0) {
      console.log(`  [✓] Environment Secrets (.env*): Protected (not tracked in Git)`);
    } else {
      console.log(`  [✗] SECURITY ERROR: Secret env files are tracked by Git: ${envTracked.join(', ')}`);
      secOk = false;
    }

    const sbTracked = trackedFiles.filter(f => isBlockedPrivateDirPath(f) && f.replace(/\\/g, '/').startsWith('storyboards/'));
    if (sbTracked.length === 0) {
      console.log(`  [✓] Private Storyboards (storyboards/*): Isolated (not tracked in Git)`);
    } else {
      console.log(`  [✗] SECURITY ERROR: Private storyboard files are tracked by Git: ${sbTracked.join(', ')}`);
      secOk = false;
    }

    const privateAssetsTracked = trackedFiles.filter(f =>
      isBlockedPrivateDirPath(f) && !f.replace(/\\/g, '/').startsWith('storyboards/')
    );
    if (privateAssetsTracked.length === 0) {
      console.log(`  [✓] Private Workspaces (assets/*, audio/*, output/*, renders/*): Clean`);
    } else {
      console.log(`  [✗] SECURITY ERROR: Private workspace/media files are tracked by Git: ${privateAssetsTracked.slice(0, 5).join(', ')}${privateAssetsTracked.length > 5 ? '...' : ''}`);
      secOk = false;
    }

    // Automated Regex Scan for Private Identifiers / IP Leaks (includes .env.example; skips binary files)
    const leakPatterns = buildLeakPatterns(projectDir);

    const foundLeaks = [];
    for (const file of trackedFiles) {
      if (!file || file === 'engine/doctor.js' || file === '.githooks/pre-commit') continue;
      const fullPath = path.join(projectDir, file);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        if (isBinaryFile(fullPath)) continue;
        const content = fs.readFileSync(fullPath, 'utf8');
        for (const lp of leakPatterns) {
          if (lp.regex.test(content)) {
            foundLeaks.push({ file, type: lp.name });
          }
        }
      }
    }

    if (foundLeaks.length === 0) {
      console.log(`  [✓] Zero-Leak Audit: Clean (no channel IDs, API keys, or private paths found)`);
    } else {
      console.log(`  [✗] SECURITY ERROR: Sensitive data detected in tracked files:`);
      for (const l of foundLeaks) {
        console.log(`      └─ File: ${l.file} (Type: ${l.type})`);
      }
      secOk = false;
    }
  } catch (err) {
    console.log(`  [✗] Could not verify Git security status: ${err.message}`);
    secOk = false;
  }
  return secOk;
}

function checkOptional3DCapabilities(options = {}) {
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  let blender = null;
  let formaRunner = null;

  try {
    const previz = options.previzModule || require('./previz');
    blender = previz.findBlenderBinary();
  } catch {}

  if (blender) {
    log(`  [✓] Blender 3D Previz: ${blender.version} (${blender.bin})`);
  } else {
    log(`  [i] Blender 3D Previz: Not installed (optional — install Blender 4.2+ LTS for ./videogen previz)`);
  }

  try {
    const forma = options.formaModule || require('./forma');
    formaRunner = forma.findFormaRunner({ allowNpxFallback: true });
  } catch {}

  if (formaRunner && !formaRunner.isFallback) {
    log(`  [✓] Forma 3D Engine: ${formaRunner.version} (${formaRunner.label})`);
  } else if (formaRunner && formaRunner.isFallback) {
    log(`  [i] Forma 3D Engine: Not installed globally — fallback ready (${formaRunner.label})`);
  } else {
    log(`  [i] Forma 3D Engine: Not installed (optional — run npm install -g forma-3d for ./videogen asset3d)`);
  }

  return { blender, forma: formaRunner };
}

async function checkOptionalProviders(options = {}) {
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  let health = {};
  try {
    const providers = options.providersModule || require('./providers');
    health = await providers.healthCheck({ env: options.env || process.env });
    const flowH = health['google-flow'];
    if (flowH) {
      const icon = flowH.ready ? '✓' : '!';
      log(`  [${icon}] Provider google-flow (CDP): ${flowH.detail}`);
    }
    const gwH = health.gateway;
    if (gwH) {
      if (gwH.configured && gwH.ready) {
        log(`  [✓] Provider gateway (HTTP): ${gwH.detail}`);
      } else if (gwH.configured && !gwH.ready) {
        log(`  [!] Provider gateway (HTTP): Invalid configuration (${gwH.detail})`);
      } else {
        log(`  [i] Provider gateway (HTTP): Not configured (optional — set VIDEOGEN_GATEWAY_URL in .env for LiteLLM / Vercel AI Gateway / OpenRouter)`);
      }
    }
  } catch (err) {
    log(`  [i] Providers check skipped: ${err.message}`);
  }
  return health;
}

module.exports = {
  runDoctor,
  runSecurityChecks,
  buildLeakPatterns,
  escapeRegex,
  isBinaryFile,
  isBlockedEnvFile,
  isBlockedPrivateDirPath,
  BINARY_EXTENSIONS,
  checkOptional3DCapabilities,
  checkOptionalProviders
};



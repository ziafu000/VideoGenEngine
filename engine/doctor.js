const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const { listPages, verifyCdpIsolation, resolveCdpUrl } = require('./cdp');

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
  console.log(`  [✓] OS / Windows User: ${config.WIN_USER ? '<configured> (Auto-detected)' : 'Unset'}`);
  console.log(`  [✓] Host IP (CDP Target): ${maskHostValue(config.WIN_HOST)}`);
  if (config.shouldSyncDownloads()) {
    const maskedDlDir = maskPathValue(config.WIN_DOWNLOADS_DIR);
    console.log(`  [✓] Downloads Sync: Enabled (${maskedDlDir})`);
    if (fs.existsSync(config.WIN_DOWNLOADS_DIR)) {
      console.log(`      └─ Status: Exists and accessible`);
    } else {
      console.log(`      └─ [!] Warning: Downloads directory does not exist (${maskedDlDir})`);
    }
  } else {
    console.log(`  [i] Downloads Sync: Disabled (default; set VIDEOGEN_SYNC_DOWNLOADS=1 to enable)`);
  }

  // 4. PowerShell / OS Shell Check
  if (process.platform === 'darwin') {
    console.log(`  [✓] System Shell: ${maskPathValue(process.env.SHELL || '/bin/zsh')}`);
  } else {
    const psCmd = config.getPowerShellCmd();
    console.log(`  [✓] Shell / PowerShell Executable: ${psCmd}`);
  }

  // 5. Chrome DevTools Protocol Bridges (Isolated Render vs. Publish Contexts)
  let renderOnline = false;
  let renderPages = [];
  const renderUrl = resolveCdpUrl({ context: 'render' });
  const publishUrl = resolveCdpUrl({ context: 'publish' });

  try {
    const bridge = require('./bridge');
    await bridge.isBridgeRunning({ context: 'render' });
    const activeRenderUrl = resolveCdpUrl({ context: 'render' });
    const res = await fetch(`${activeRenderUrl}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = await res.json();
      console.log(`  [✓] CDP Render Bridge (${maskUrlValue(activeRenderUrl)}): ONLINE (${data.Browser || 'Chrome'})`);

      // 6. Check Active Tabs on Render Endpoint
      renderPages = await listPages({ context: 'render', cdpUrl: activeRenderUrl });
      renderOnline = Array.isArray(renderPages);
      const pageUrls = renderPages.filter(p => p.type === 'page').map(p => p.url);

      const hasFlow = pageUrls.some(u => u.includes('flow.google.com'));
      const hasEleven = pageUrls.some(u => u.includes('elevenlabs.io'));

      console.log(`  [${hasFlow ? '✓' : '!'}] Google Flow Tab: ${hasFlow ? 'Open' : 'Not open (auto-opened when needed)'}`);
      console.log(`  [${hasEleven ? '✓' : '!'}] ElevenLabs Tab: ${hasEleven ? 'Open' : 'Not open (auto-opened when needed)'}`);
    } else {
      console.log(`  [!] CDP Render Bridge (${maskUrlValue(activeRenderUrl)}): HTTP status ${res.status}`);
    }
  } catch {
    renderOnline = false;
    renderPages = [];
    console.log(`  [!] CDP Render Bridge (${maskUrlValue(renderUrl)}): OFFLINE (bridge not running or Chrome closed; optional for headless workflows)`);
    console.log(`      └─ Hint: Run './videogen bridge' when using optional CDP adapters`);
  }

  try {
    const pubRes = await fetch(`${publishUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (pubRes.ok) {
      const pubData = await pubRes.json();
      console.log(`  [✓] CDP Publish Bridge (${maskUrlValue(publishUrl)}): ONLINE (${pubData.Browser || 'Chrome'})`);
    } else {
      console.log(`  [!] CDP Publish Bridge (${maskUrlValue(publishUrl)}): HTTP status ${pubRes.status}`);
    }
  } catch {
    console.log(`  [i] CDP Publish Bridge (${maskUrlValue(publishUrl)}): OFFLINE (optional; start a separate Chrome instance for CDP uploads)`);
  }

  // 5b. Fail-Closed CDP Render vs. Publish Context Isolation Preflight
  const cdpIso = await checkCdpIsolation({
    checkRenderTargets: renderOnline,
    listRenderPages: renderOnline ? async () => renderPages : undefined
  });
  if (!cdpIso.ok) {
    allOk = false;
  }

  // 5c. Flow Anti-Ban Pacing & Circuit Breaker Guardrails
  checkFlowGuardrails();

  // 7. TypeSafe Jev AI Key Check
  const tsKey = process.env.TYPESAFE_API_KEY;
  if (tsKey && tsKey.trim().length > 0) {
    const masked = maskSecretValue(tsKey);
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

function maskSecretValue(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function isLoopbackHostName(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function maskHostBare(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) return 'Unset';
  if (isLoopbackHostName(host)) return host;
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (ipv4Match) {
    return `${ipv4Match[1]}.${ipv4Match[2]}.*.*`;
  }
  return '<redacted-host>';
}

function maskHostValue(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) return 'Unset';
  if (isLoopbackHostName(host)) {
    return `${host} (loopback)`;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (ipv4Match) {
    return `${ipv4Match[1]}.${ipv4Match[2]}.*.* (redacted)`;
  }
  return '<configured>';
}

function maskUrlValue(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return str;
  try {
    const parsed = new URL(str);
    if (isLoopbackHostName(parsed.hostname)) {
      return str;
    }
    const maskedHost = maskHostBare(parsed.hostname);
    const portPart = parsed.port ? `:${parsed.port}` : '';
    const suffix = (parsed.pathname === '/' && !str.endsWith('/') && !parsed.search && !parsed.hash)
      ? ''
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${parsed.protocol}//${maskedHost}${portPart}${suffix}`;
  } catch {
    return str.replace(/(https?:\/\/)([^/\s:]+)/i, (_, proto, host) => `${proto}${maskHostBare(host)}`);
  }
}

function maskPathValue(rawPath) {
  const str = String(rawPath || '');
  if (!str) return str;
  return str.replace(
    /((?:\/(?:home|Users)\/|\/mnt\/[a-zA-Z]\/Users\/|[a-zA-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)))([^\\/\s"'`]+)/gi,
    '$1<user>'
  );
}

function redactDoctorText(rawText) {
  const str = String(rawText || '');
  if (!str) return str;
  const maskedUrls = str.replace(/https?:\/\/[^\s),"'`]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      const isHttp = parsed.protocol === 'http:';
      const isIpHost = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.hostname) || parsed.hostname.includes(':');
      if (isHttp || isIpHost) {
        return maskUrlValue(match);
      }
      return match;
    } catch {
      return maskUrlValue(match);
    }
  });
  return maskPathValue(maskedUrls);
}

function ciWord(word) {
  return String(word).replace(/[a-zA-Z]/g, (ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`);
}

function buildProviderApiAssignRegex() {
  const placeholder = [
    '\\$\\{[^}]+\\}',
    '<[^>]+>',
    `${ciWord('your')}[-_a-zA-Z0-9]*`,
    `${ciWord('example')}[-_a-zA-Z0-9]*`,
    `${ciWord('sample')}[-_a-zA-Z0-9]*`,
    `${ciWord('placeholder')}[-_a-zA-Z0-9]*`,
    ciWord('changeme'),
    `${ciWord('replace')}[-_]?${ciWord('me')}`,
    ciWord('redacted'),
    ciWord('none'),
    ciWord('null'),
    ciWord('undefined'),
    ciWord('false'),
    ciWord('true'),
    `${ciWord('process')}\\.${ciWord('env')}\\.[a-zA-Z0-9_]+`,
    `${ciWord('env')}\\.[a-zA-Z0-9_]+`,
    `${ciWord('os')}\\.${ciWord('environ')}[^\\s"'#,;]*`
  ].join('|');

  const keyExpr = '(?:^|[^A-Z0-9_])(?:GEMINI_API_KEY|GOOGLE_API_KEY|ELEVENLABS_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)["\']?[ \\t]*[:=][ \\t]*';
  const dqVal = `"(?!(?:${placeholder})(?:"|$))[A-Za-z0-9._\\/+=-]{6,}(?:"|$)`;
  const sqVal = `'(?!(?:${placeholder})(?:'|$))[A-Za-z0-9._\\/+=-]{6,}(?:'|$)`;
  const unqVal = `(?![ \\t"'#,;])(?!(?:${placeholder})(?:$|[\\s"'#,;]))[A-Za-z0-9._\\/+=-]{6,}(?:$|[\\s"'#,;])`;
  return new RegExp(`${keyExpr}(?:${dqVal}|${sqVal}|${unqVal})`, 'm');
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
  return /^(?:assets|audio|output|renders|storyboards|scripts|backup)\//.test(norm);
}

function isBlockedPrivateCreatorFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const base = path.posix.basename(norm);
  if (base === 'voice_profiles.json' || base === 'voice_profiles.local.json') {
    return true;
  }
  if (/^local_.*\.(?:js|py)$/i.test(base)) {
    return true;
  }
  return false;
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
      name: 'Google OAuth Token',
      regex: /(?:^|[^a-zA-Z0-9_-])(?:ya29\.[0-9A-Za-z._-]+|1\/\/[0-9A-Za-z._-]{10,})(?:$|[^a-zA-Z0-9_-])/
    },
    {
      name: 'Browser Session Cookie',
      regex: /(?:^|[^A-Za-z0-9_])(?:[S]APISID=|__[S]ecure-3PSID=)|(?:^|[^A-Za-z0-9_-])[Cc]ookie:[ \t]*[^\r\n]*SID=/
    },
    {
      name: 'Provider API Key Assignment',
      regex: buildProviderApiAssignRegex()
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
  const isPlaceholderToken = (tok) => /^YOUR_[A-Z0-9_]+$/i.test(tok) || /^your[-_]/i.test(tok) || /^(?:example|sample|placeholder)$/i.test(tok) || /^\$\{[^}]+\}$/.test(tok) || /^<[^>]+>$/.test(tok);
  const isGenericCdpProfileToken = (tok) => (
    /^(?:default|guest|system|profile(?:\s+\d+)?|person(?:\s+\d+)?|render|publish|render[-_ ]?profile|publish[-_ ]?profile|automation(?:[-_ ]?profile)?|your[_a-z0-9-]*|example.*|sample.*|placeholder.*|test.*|demo.*)$/i.test(tok)
  );
  const isGenericCdpPathToken = (tok) => (
    tok.length < 6 ||
    /^\/path\/to\//i.test(tok) ||
    /^(?:\$env:LOCALAPPDATA|%LOCALAPPDATA%)[\\/]+Google[\\/]+Chrome[\\/]+(?:DailyData|User Data)$/i.test(tok) ||
    /^(?:chrome-(?:render|publish)-user-data|YOUR_[A-Z0-9_]+|example|sample|placeholder)$/i.test(tok)
  );
  const stripOuterQuotes = (raw) => {
    const t = String(raw || '').trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
    }
    return t;
  };
  const addSingleToken = (raw, minLen = 3) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= minLen && !isPlaceholderToken(tok)) {
      customTokens.add(tok);
    }
  };
  const addCdpProfileToken = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= 4 && !isPlaceholderToken(tok) && !isGenericCdpProfileToken(tok)) {
      customTokens.add(tok);
    }
  };
  const addCdpPathToken = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const tok = stripOuterQuotes(raw);
    if (tok && tok.length >= 6 && !isPlaceholderToken(tok) && !isGenericCdpPathToken(tok)) {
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
          addSingleToken(alias, 4);
          if (typeof chId === 'string') addSingleToken(chId, 4);
        }
      }
    } catch {}
  };

  const singleSecretEnvKeys = [
    'YOUTUBE_CHANNEL_ID',
    'VIDEOGEN_GATEWAY_API_KEY',
    'TYPESAFE_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'ELEVENLABS_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'FACEBOOK_ASSET_ID',
    'FACEBOOK_BUSINESS_ID'
  ];

  addTokensFromList(process.env.ZERO_LEAK_BLOCKLIST);
  addTokensFromList(process.env.PRIVATE_BLOCKLIST);
  addTokensFromList(process.env.LEAK_BLOCKLIST);
  addTokensFromChannelsJson(process.env.YOUTUBE_CHANNELS_JSON);
  for (const key of singleSecretEnvKeys) {
    addSingleToken(process.env[key]);
  }
  addCdpProfileToken(process.env.CDP_RENDER_PROFILE);
  addCdpProfileToken(process.env.CDP_PUBLISH_PROFILE);
  addCdpProfileToken(process.env.CHROME_PROFILE_DIR);
  addCdpPathToken(process.env.CDP_RENDER_USER_DATA_DIR);
  addCdpPathToken(process.env.CDP_PUBLISH_USER_DATA_DIR);
  addCdpPathToken(process.env.CHROME_USER_DATA_DIR);

  const singleSecretKeySet = new Set(singleSecretEnvKeys);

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
        } else if (singleSecretKeySet.has(key)) {
          addSingleToken(val);
        } else if (
          key === 'CDP_RENDER_PROFILE' ||
          key === 'CDP_PUBLISH_PROFILE' ||
          key === 'CHROME_PROFILE_DIR'
        ) {
          addCdpProfileToken(val);
        } else if (
          key === 'CDP_RENDER_USER_DATA_DIR' ||
          key === 'CDP_PUBLISH_USER_DATA_DIR' ||
          key === 'CHROME_USER_DATA_DIR'
        ) {
          addCdpPathToken(val);
        }
      }
    } catch {}
  }

  if (customTokens.size > 0) {
    const joined = Array.from(customTokens).map(escapeRegex).join('|');
    patterns.push({
      name: 'Custom Private Token (.env Blocklist)',
      regex: new RegExp(`(?:^|[^a-zA-Z0-9_])(?:${joined})(?:$|[^a-zA-Z0-9_])`, 'i')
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
      (isBlockedPrivateDirPath(f) && !f.replace(/\\/g, '/').startsWith('storyboards/')) ||
      isBlockedPrivateCreatorFile(f)
    );
    if (privateAssetsTracked.length === 0) {
      console.log(`  [✓] Private Workspaces & Creator Files (assets/*, audio/*, output/*, renders/*, scripts/*, backup/*, voice_profiles*.json, local_*.{js,py}): Clean`);
    } else {
      console.log(`  [✗] SECURITY ERROR: Private workspace/creator files are tracked by Git: ${privateAssetsTracked.slice(0, 5).join(', ')}${privateAssetsTracked.length > 5 ? '...' : ''}`);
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
    log(`  [✓] Blender 3D Previz: ${blender.version} (${maskPathValue(blender.bin)})`);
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
      log(`  [${icon}] Provider google-flow (CDP): ${redactDoctorText(flowH.detail)}`);
    }
    const gwH = health.gateway;
    if (gwH) {
      if (gwH.configured && gwH.ready) {
        log(`  [✓] Provider gateway (HTTP): ${redactDoctorText(gwH.detail)}`);
      } else if (gwH.configured && !gwH.ready) {
        log(`  [!] Provider gateway (HTTP): Invalid configuration (${redactDoctorText(gwH.detail)})`);
      } else {
        log(`  [i] Provider gateway (HTTP): Not configured (optional — set VIDEOGEN_GATEWAY_URL in .env for LiteLLM / Vercel AI Gateway / OpenRouter)`);
      }
    }
    const geminiH = health.gemini;
    if (geminiH) {
      if (geminiH.configured && geminiH.ready) {
        log(`  [✓] Provider gemini (Headless API): ${redactDoctorText(geminiH.detail)}`);
      } else if (geminiH.configured && !geminiH.ready) {
        log(`  [!] Provider gemini (Headless API): Invalid configuration (${redactDoctorText(geminiH.detail)})`);
      } else {
        log(`  [i] Provider gemini (Headless API): Not configured (optional — set GEMINI_API_KEY in .env for Gemini Omni 1.2 Flash / Nano Banana 3 / Helium)`);
      }
    }
  } catch (err) {
    log(`  [i] Providers check skipped: ${err.message}`);
  }
  return health;
}

async function checkCdpIsolation(options = {}) {
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  const result = await verifyCdpIsolation(options);
  if (result.ok) {
    log(`  [✓] CDP Context Isolation: Isolated (render=${maskUrlValue(result.render.url)}, publish=${maskUrlValue(result.publish.url)})`);
  } else {
    log(`  [✗] CDP Context Isolation: FAILED`);
    for (const v of result.violations) {
      log(`      └─ [${v.code}] ${redactDoctorText(v.message)}`);
    }
    log(`      └─ Hint: Configure distinct CDP_RENDER_* and CDP_PUBLISH_* ports, profiles, and user-data-dirs in .env`);
  }
  return result;
}

function checkFlowGuardrails(options = {}) {
  const env = (options && options.env) || process.env;
  const silent = Boolean(options.silent);
  const log = silent ? () => {} : (msg) => console.log(msg);
  const warnings = [];

  const rawMin = env.FLOW_JITTER_MIN_MS;
  const rawMax = env.FLOW_JITTER_MAX_MS;
  const rawThreshold = env.FLOW_CIRCUIT_BREAKER_THRESHOLD;

  const isNonNegIntStr = (v) => /^\d+$/.test(String(v).trim());
  const isPosIntStr = (v) => /^\d+$/.test(String(v).trim()) && parseInt(String(v).trim(), 10) >= 1;

  if (rawMin !== undefined && String(rawMin).trim() !== '' && !isNonNegIntStr(rawMin)) {
    warnings.push(`FLOW_JITTER_MIN_MS="${rawMin}" is not a non-negative integer; using default ${config.DEFAULT_FLOW_JITTER_MIN_MS}ms`);
  }
  if (rawMax !== undefined && String(rawMax).trim() !== '' && !isNonNegIntStr(rawMax)) {
    warnings.push(`FLOW_JITTER_MAX_MS="${rawMax}" is not a non-negative integer; using default ${config.DEFAULT_FLOW_JITTER_MAX_MS}ms`);
  }
  if (
    rawMin !== undefined && String(rawMin).trim() !== '' && isNonNegIntStr(rawMin) &&
    rawMax !== undefined && String(rawMax).trim() !== '' && isNonNegIntStr(rawMax) &&
    parseInt(String(rawMin).trim(), 10) > parseInt(String(rawMax).trim(), 10)
  ) {
    warnings.push(`FLOW_JITTER_MIN_MS (${rawMin}) exceeds FLOW_JITTER_MAX_MS (${rawMax}); bounds will be auto-swapped`);
  }
  if (rawThreshold !== undefined && String(rawThreshold).trim() !== '' && !isPosIntStr(rawThreshold)) {
    warnings.push(`FLOW_CIRCUIT_BREAKER_THRESHOLD="${rawThreshold}" must be a positive integer >= 1; using default ${config.DEFAULT_FLOW_CIRCUIT_BREAKER_THRESHOLD}`);
  }

  const { minMs, maxMs } = config.getFlowJitterConfig({ env });
  const threshold = config.getFlowCircuitBreakerThreshold({ env });

  if (warnings.length === 0) {
    log(`  [✓] Flow Anti-Ban Guardrails: Jitter ${minMs}-${maxMs}ms | Circuit Breaker threshold=${threshold} (fail-closed)`);
  } else {
    log(`  [!] Flow Anti-Ban Guardrails: Effective Jitter ${minMs}-${maxMs}ms | Circuit Breaker threshold=${threshold}`);
    for (const w of warnings) {
      log(`      └─ Warning: ${w}`);
    }
  }

  return {
    ok: warnings.length === 0,
    warnings,
    minMs,
    maxMs,
    threshold
  };
}

module.exports = {
  runDoctor,
  runSecurityChecks,
  checkCdpIsolation,
  checkFlowGuardrails,
  buildLeakPatterns,
  escapeRegex,
  maskSecretValue,
  maskHostValue,
  maskUrlValue,
  maskPathValue,
  redactDoctorText,
  isBinaryFile,
  isBlockedEnvFile,
  isBlockedPrivateDirPath,
  isBlockedPrivateCreatorFile,
  BINARY_EXTENSIONS,
  checkOptional3DCapabilities,
  checkOptionalProviders
};



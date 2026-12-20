/**
 * Unit & Integration Tests for PR 1: Anti-Ban CDP Context Isolation & Per-Storyboard Atomic Lockfile
 *
 * Covers:
 * - Render vs. Publish CDP config resolution & backward compatibility with CDP_PORT / CHROME_*
 * - Fail-closed isolation preflight in engine/cdp.js, engine/doctor.js, and YouTube/Facebook/TikTok uploaders
 * - Per-storyboard atomic lockfile (fs.openSync 'wx'), concurrent refusal, same-process re-entrancy,
 *   dead-PID/EPERM/expired-TTL/corrupt-grace reclaim, atomic reclaim guard, concurrent reclaim race safety,
 *   ownership-safe release, SIGINT/SIGTERM/exit cleanup, and CLI wrapping for run/loop/render/voice/assemble
 * - .env.example placeholders and Zero-Leak parity in engine/doctor.js & .githooks/pre-commit (Node + POSIX awk)
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const config = require('../engine/config');
const bridge = require('../engine/bridge');
const cdp = require('../engine/cdp');
const lifecycle = require('../engine/lifecycle');
const doctor = require('../engine/doctor');
const youtubeUploader = require('../engine/youtube_uploader');
const facebookUploader = require('../engine/facebook_uploader');
const tiktokUploader = require('../engine/tiktok_uploader');
const pipelineLoop = require('../engine/pipeline_loop');

console.log('=== RUNNING ANTI-BAN CDP ISOLATION & ATOMIC LOCKFILE TEST SUITE ===\n');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-antiban-lock-'));

function createMockCdpServer(pages) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push({ method: req.method, url: req.url });
      if (req.url === '/json/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(pages));
        return;
      }
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'MockChrome/1.0' }));
        return;
      }
      if (req.url.startsWith('/json/activate/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise(r => server.close(() => r()))
      });
    });
  });
}

function spawnHoldLockChild(storyboardId, lockDir, extraEnv = {}) {
  const lifecyclePath = path.resolve(__dirname, '..', 'engine', 'lifecycle.js');
  const script = `
    const lifecycle = require(${JSON.stringify(lifecyclePath)});
    lifecycle.installSignalHandlers({ graceMs: 200 });
    const handle = lifecycle.acquireStoryboardLock(${JSON.stringify(storyboardId)}, {
      lockDir: ${JSON.stringify(lockDir)}
    });
    console.log('LOCKED:' + JSON.stringify({ pid: process.pid, token: handle.token, lockPath: handle.lockPath }));
    setInterval(() => {}, 1000);
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Timed out waiting for lock holder child. out=${out} err=${err}`));
    }, 6000);

    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const idx = out.indexOf('LOCKED:');
      if (idx !== -1) {
        const line = out.slice(idx + 'LOCKED:'.length).split(/\r?\n/)[0];
        if (line && line.endsWith('}')) {
          clearTimeout(timer);
          resolve({ child, info: JSON.parse(line), getStderr: () => err });
        }
      }
    });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!out.includes('LOCKED:')) {
        reject(new Error(`Lock holder exited early with code ${code}: ${err}`));
      }
    });
  });
}

function getDeadPid() {
  const res = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const deadPid = parseInt(String(res.stdout || '').trim(), 10);
  assert.ok(Number.isInteger(deadPid) && deadPid > 0, 'Must capture an exited child PID');
  return deadPid;
}

async function testCdpConfigResolution() {
  console.log('Test 1: CDP render vs. publish config resolution & backward compatibility...');

  // 1a. Pure defaults
  const defRender = config.getCdpRenderConfig({ env: {}, defaultHost: '127.0.0.1' });
  const defPublish = config.getCdpPublishConfig({ env: {}, defaultHost: '127.0.0.1' });
  assert.strictEqual(defRender.port, 9223);
  assert.strictEqual(defRender.url, 'http://127.0.0.1:9223');
  assert.strictEqual(defRender.profile, null);
  assert.strictEqual(defRender.userDataDir, null);
  assert.strictEqual(defPublish.port, 9224);
  assert.strictEqual(defPublish.url, 'http://127.0.0.1:9224');
  assert.strictEqual(defPublish.profile, null);
  assert.strictEqual(defPublish.userDataDir, null);

  // 1b. Backward compatibility: legacy CDP_PORT & CHROME_* flow into render ONLY, never publish
  const legacyEnv = {
    WIN_HOST: '127.0.0.1',
    CDP_PORT: '9333',
    CHROME_PROFILE_DIR: 'Profile 5',
    CHROME_USER_DATA_DIR: '/tmp/legacy-render-data'
  };
  const legRender = config.getCdpRenderConfig({ env: legacyEnv });
  const legPublish = config.getCdpPublishConfig({ env: legacyEnv });
  assert.strictEqual(legRender.port, 9333);
  assert.strictEqual(legRender.portSource, 'CDP_PORT');
  assert.strictEqual(legRender.profile, 'Profile 5');
  assert.strictEqual(legRender.userDataDir, '/tmp/legacy-render-data');
  assert.strictEqual(legPublish.port, 9224, 'Publish port must stay isolated from legacy CDP_PORT');
  assert.strictEqual(legPublish.profile, null, 'Publish profile must not inherit CHROME_PROFILE_DIR');
  assert.strictEqual(legPublish.userDataDir, null, 'Publish userDataDir must not inherit CHROME_USER_DATA_DIR');

  // 1c. CDP_RENDER_* overrides legacy CDP_PORT / CHROME_*
  const explicitEnv = {
    WIN_HOST: '127.0.0.1',
    CDP_PORT: '9333',
    CHROME_PROFILE_DIR: 'LegacyProfile',
    CHROME_USER_DATA_DIR: '/tmp/legacy',
    CDP_RENDER_HOST: 'localhost',
    CDP_RENDER_PORT: '9401',
    CDP_RENDER_PROFILE: 'RenderProfile',
    CDP_RENDER_USER_DATA_DIR: '/tmp/render-dir',
    CDP_PUBLISH_HOST: '127.0.0.1',
    CDP_PUBLISH_PORT: '9402',
    CDP_PUBLISH_PROFILE: 'PublishProfile',
    CDP_PUBLISH_USER_DATA_DIR: '/tmp/publish-dir'
  };
  const expRender = config.getCdpRenderConfig({ env: explicitEnv });
  const expPublish = config.getCdpPublishConfig({ env: explicitEnv });
  assert.strictEqual(expRender.host, 'localhost');
  assert.strictEqual(expRender.port, 9401);
  assert.strictEqual(expRender.portSource, 'CDP_RENDER_PORT');
  assert.strictEqual(expRender.profile, 'RenderProfile');
  assert.strictEqual(expRender.userDataDir, '/tmp/render-dir');
  assert.strictEqual(expPublish.host, '127.0.0.1');
  assert.strictEqual(expPublish.port, 9402);
  assert.strictEqual(expPublish.profile, 'PublishProfile');
  assert.strictEqual(expPublish.userDataDir, '/tmp/publish-dir');

  // 1d. Path and profile normalization (Windows vs WSL, trailing slashes, symlinks)
  assert.strictEqual(
    config.normalizeCdpPath('/mnt/c/Chrome/Data/'),
    config.normalizeCdpPath('C:\\Chrome\\Data')
  );
  assert.strictEqual(
    config.normalizeCdpPath('C:/Chrome/Data//sub/..'),
    config.normalizeCdpPath('c:\\chrome\\data')
  );
  assert.strictEqual(
    config.normalizeCdpProfile('  Profile   2 '),
    config.normalizeCdpProfile('profile 2')
  );

  // Symlink equivalence detection
  const realDir = path.join(tmpRoot, 'real-user-data');
  const linkDir = path.join(tmpRoot, 'link-user-data');
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir);
  assert.strictEqual(
    config.normalizeCdpPath(realDir),
    config.normalizeCdpPath(linkDir),
    'Symlinked userDataDir must normalize to the same canonical path'
  );

  // 1e. Invalid ports fail closed
  const badPortCheck = cdp.validateCdpIsolationConfig({
    env: { CDP_RENDER_PORT: 'not-a-port', CDP_PUBLISH_PORT: '9224' }
  });
  assert.strictEqual(badPortCheck.ok, false);
  assert.ok(badPortCheck.violations.some(v => v.code === 'CDP_INVALID_RENDER_PORT'));

  // 1f. Bridge launch port & WSL2/win32 PowerShell port resolution and options.env handling
  assert.deepStrictEqual(
    bridge.resolveRenderBridgePorts({ platform: 'darwin', env: { WIN_HOST: '127.0.0.1' } }),
    { isWsl: false, launchPort: 9222, proxyListenPort: null },
    'Default render port on macOS/Linux Native/win32 with non-9222 publish port must launch Chrome on 9222 with no proxy'
  );
  assert.deepStrictEqual(
    bridge.resolveRenderBridgePorts({ platform: 'linux', isWsl: false, env: { WIN_HOST: '127.0.0.1', CDP_RENDER_PORT: '9225' } }),
    { isWsl: false, launchPort: 9225, proxyListenPort: null },
    'Explicit CDP_RENDER_PORT on native platform must be used directly as launch port'
  );
  assert.deepStrictEqual(
    bridge.resolveRenderBridgePorts({ platform: 'win32', env: { WIN_HOST: '127.0.0.1', CDP_PORT: '9333' } }),
    { isWsl: false, launchPort: 9333, proxyListenPort: null },
    'Explicit legacy CDP_PORT on win32 must be used directly as launch port with no proxy'
  );
  assert.deepStrictEqual(
    bridge.resolveRenderBridgePorts({ platform: 'darwin', env: { WIN_HOST: '127.0.0.1', CDP_PUBLISH_PORT: '9222' } }),
    { isWsl: false, launchPort: 9223, proxyListenPort: null },
    'When CDP_PUBLISH_PORT=9222 on native platform, render launch port must stay on 9223 instead of colliding with publish'
  );

  // WSL2 port resolution must keep proxyListenPort === renderPort and launchPort distinct from both proxyListenPort and publishPort
  assert.deepStrictEqual(
    bridge.resolveRenderBridgePorts({ platform: 'linux', isWsl: true, env: { WIN_HOST: '172.20.0.1' } }),
    { isWsl: true, launchPort: 9222, proxyListenPort: 9223 }
  );
  const wslPublish9222 = bridge.resolveRenderBridgePorts({
    platform: 'linux',
    isWsl: true,
    env: { WIN_HOST: '172.20.0.1', CDP_PUBLISH_PORT: '9222' }
  });
  assert.strictEqual(wslPublish9222.isWsl, true);
  assert.strictEqual(wslPublish9222.proxyListenPort, 9223);
  assert.notStrictEqual(wslPublish9222.launchPort, 9222, 'WSL2 render target port must never collide with CDP_PUBLISH_PORT=9222');
  assert.notStrictEqual(wslPublish9222.launchPort, 9223, 'WSL2 render target port must not collide with proxyListenPort=9223');

  const wslCustomRender = bridge.resolveRenderBridgePorts({
    platform: 'linux',
    isWsl: true,
    env: { WIN_HOST: '172.20.0.1', CDP_RENDER_PORT: '9225', CDP_PUBLISH_PORT: '9223' }
  });
  assert.deepStrictEqual(wslCustomRender, { isWsl: true, launchPort: 9222, proxyListenPort: 9225 });

  // Generated PowerShell command contracts: native win32 skips cdp_proxy.js completely; WSL2 sets explicit CDP_PORT & CDP_TARGET_PORT
  const win32Ps = bridge.buildWindowsBridgePowerShell({
    platform: 'win32',
    winUser: 'TestUser',
    env: { WIN_HOST: '127.0.0.1', CDP_RENDER_PORT: '9225', CDP_PUBLISH_PORT: '9223' }
  });
  assert.ok(win32Ps.includes('--remote-debugging-port=9225'), 'win32 PowerShell must launch Chrome on resolved render port 9225');
  assert.ok(!win32Ps.includes('cdp_proxy'), 'win32 PowerShell must skip cdp_proxy.js completely');

  const wslPsPublish9222 = bridge.buildWindowsBridgePowerShell({
    platform: 'linux',
    isWsl: true,
    winUser: 'TestUser',
    wslGuestIp: '172.20.0.2',
    env: { WIN_HOST: '172.20.0.1', CDP_PUBLISH_PORT: '9222' }
  });
  assert.ok(wslPsPublish9222.includes(`-LocalPort ${wslPublish9222.proxyListenPort}`), 'WSL2 PowerShell must check proxyListenPort');
  assert.ok(wslPsPublish9222.includes(`$env:CDP_PORT = '${wslPublish9222.proxyListenPort}'`), 'WSL2 PowerShell must set CDP_PORT');
  assert.ok(wslPsPublish9222.includes(`$env:CDP_TARGET_PORT = '${wslPublish9222.launchPort}'`), 'WSL2 PowerShell must set CDP_TARGET_PORT to render launchPort');
  assert.ok(!wslPsPublish9222.includes("$env:CDP_TARGET_PORT = '9222'"), 'WSL2 PowerShell must never target publish port 9222');

  const wslPsCustomRender = bridge.buildWindowsBridgePowerShell({
    platform: 'linux',
    isWsl: true,
    winUser: 'TestUser',
    wslGuestIp: '172.20.0.2',
    env: { WIN_HOST: '172.20.0.1', CDP_RENDER_PORT: '9225', CDP_PUBLISH_PORT: '9223' }
  });
  assert.ok(wslPsCustomRender.includes('-LocalPort 9225'), 'WSL2 PowerShell must inspect custom proxyListenPort 9225');
  assert.ok(!wslPsCustomRender.includes('-LocalPort 9223'), 'WSL2 PowerShell must not inspect hardcoded 9223 when CDP_RENDER_PORT=9225');
  assert.ok(wslPsCustomRender.includes("$env:CDP_PORT = '9225'"));
  assert.ok(wslPsCustomRender.includes("$env:CDP_TARGET_PORT = '9222'"));

  const probedBridgeUrls = [];
  const runningExplicit = await bridge.isBridgeRunning({
    context: 'render',
    env: { WIN_HOST: '127.0.0.1', CDP_RENDER_PORT: '9455' },
    fetchFn: async (url) => {
      probedBridgeUrls.push(String(url));
      return { ok: false, status: 500 };
    }
  });
  assert.strictEqual(runningExplicit, false);
  assert.deepStrictEqual(
    probedBridgeUrls,
    ['http://127.0.0.1:9455/json/version'],
    'isBridgeRunning must respect explicit CDP_RENDER_PORT from options.env without probing 9222'
  );

  // ensureBridge must use resolveCdpUrl(options) rather than module-load config.CDP_URL for tab open/list
  const ensureBridgeUrls = [];
  await bridge.ensureBridge({
    tabs: ['flow'],
    env: { WIN_HOST: '127.0.0.1', CDP_RENDER_PORT: '9466' },
    fetchFn: async (url) => {
      const u = String(url);
      ensureBridgeUrls.push(u);
      if (u.endsWith('/json/version')) return { ok: true, status: 200, json: async () => ({ Browser: 'Mock' }) };
      if (u.endsWith('/json/list')) return { ok: true, status: 200, json: async () => [{ id: 't1', type: 'page', title: 'Flow', url: 'https://flow.google.com' }] };
      throw new Error(`Unexpected URL: ${u}`);
    }
  });
  assert.ok(ensureBridgeUrls.every(u => u.startsWith('http://127.0.0.1:9466/')), `ensureBridge must use resolved env URL, got: ${ensureBridgeUrls.join(', ')}`);

  console.log('  [PASS] CDP render/publish config resolution and normalization verified.\n');
}

async function testCdpIsolationPreflightAndUploaders() {
  console.log('Test 2: CDP isolation preflight (shared port/profile/dir, render publish routes, doctor & uploaders)...');

  // 2a. Isolated config + clean render tabs -> PASS
  const isolatedEnv = {
    WIN_HOST: '127.0.0.1',
    CDP_RENDER_PORT: '9501',
    CDP_RENDER_PROFILE: 'RenderProfile',
    CDP_RENDER_USER_DATA_DIR: path.join(tmpRoot, 'render-profile-dir'),
    CDP_PUBLISH_PORT: '9502',
    CDP_PUBLISH_PROFILE: 'PublishProfile',
    CDP_PUBLISH_USER_DATA_DIR: path.join(tmpRoot, 'publish-profile-dir')
  };
  const passIso = await cdp.verifyCdpIsolation({
    env: isolatedEnv,
    listRenderPages: async () => [
      { type: 'page', url: 'https://flow.google.com/project/123', title: 'Google Flow' },
      { type: 'page', url: 'https://elevenlabs.io/app/speech-synthesis', title: 'ElevenLabs' },
      { type: 'page', url: 'https://flow.google.com/?next=https://studio.youtube.com', title: 'Spoof Query' },
      { type: 'page', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Regular YouTube' }
    ]
  });
  assert.strictEqual(passIso.ok, true, `Isolated setup must pass, got: ${passIso.message}`);

  const docPass = await doctor.checkCdpIsolation({
    silent: true,
    env: isolatedEnv,
    listRenderPages: async () => [{ type: 'page', url: 'https://flow.google.com', title: 'Flow' }]
  });
  assert.strictEqual(docPass.ok, true);

  // 2b. Shared port -> FAIL CLOSED (both explicit & legacy CDP_PORT=9224 colliding with default 9224)
  for (const envCase of [
    { CDP_RENDER_PORT: '9223', CDP_PUBLISH_PORT: '9223' },
    { CDP_PORT: '9224' }
  ]) {
    const res = await cdp.verifyCdpIsolation({ env: envCase, checkRenderTargets: false });
    assert.strictEqual(res.ok, false);
    assert.ok(res.violations.some(v => v.code === 'CDP_SHARED_PORT'));
    assert.match(res.message, /CDP_RENDER_PORT/);
    assert.match(res.message, /CDP_PUBLISH_PORT/);
  }

  // 2b-ii. Static port collision MUST still fail closed even if runtime CDP_RENDER_URL was mutated to 9222
  const prevRenderUrl = config.CDP_RENDER_URL;
  const prevCdpUrl = config.CDP_URL;
  const prevPublishPortEnv = process.env.CDP_PUBLISH_PORT;
  const prevRenderPortEnv = process.env.CDP_RENDER_PORT;
  const prevLegacyPortEnv = process.env.CDP_PORT;
  try {
    delete process.env.CDP_RENDER_PORT;
    delete process.env.CDP_PORT;
    process.env.CDP_PUBLISH_PORT = '9223';
    config.CDP_RENDER_URL = 'http://127.0.0.1:9222';
    config.CDP_URL = 'http://127.0.0.1:9222';
    const staticCollision = cdp.validateCdpIsolationConfig();
    assert.strictEqual(staticCollision.ok, false, 'Static 9223 collision must fail closed despite runtime 9222 fallback');
    assert.ok(staticCollision.violations.some(v => v.code === 'CDP_SHARED_PORT'));
  } finally {
    config.CDP_RENDER_URL = prevRenderUrl;
    config.CDP_URL = prevCdpUrl;
    if (prevPublishPortEnv === undefined) delete process.env.CDP_PUBLISH_PORT;
    else process.env.CDP_PUBLISH_PORT = prevPublishPortEnv;
    if (prevRenderPortEnv === undefined) delete process.env.CDP_RENDER_PORT;
    else process.env.CDP_RENDER_PORT = prevRenderPortEnv;
    if (prevLegacyPortEnv === undefined) delete process.env.CDP_PORT;
    else process.env.CDP_PORT = prevLegacyPortEnv;
  }

  // 2b-iii. Native 127.0.0.1:9222 fallback probe catches publish routes when default 9223 is unreachable
  const fallbackProbed = [];
  const native9222Fail = await cdp.verifyCdpIsolation({
    env: { WIN_HOST: '127.0.0.1' },
    fetchFn: async (url) => {
      const u = String(url);
      fallbackProbed.push(u);
      if (u.startsWith('http://127.0.0.1:9223/')) {
        throw new Error('ECONNREFUSED');
      }
      if (u === 'http://127.0.0.1:9222/json/list') {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: 'n1', type: 'page', url: 'https://studio.youtube.com/channel/UC_NATIVE_9222', title: 'YouTube Studio' }
          ]
        };
      }
      throw new Error(`Unexpected URL: ${u}`);
    }
  });
  assert.strictEqual(native9222Fail.ok, false, 'Native 9222 fallback hosting YouTube Studio must fail closed');
  assert.ok(native9222Fail.violations.some(v => v.code === 'CDP_RENDER_HOSTS_PUBLISH_ROUTES'));
  assert.deepStrictEqual(fallbackProbed, ['http://127.0.0.1:9223/json/list', 'http://127.0.0.1:9222/json/list']);

  // When CDP_PUBLISH_PORT=9222, 9222 is the publish port and must NOT be probed as render fallback
  const publish9222Probed = [];
  const publish9222Pass = await cdp.verifyCdpIsolation({
    env: { WIN_HOST: '127.0.0.1', CDP_PUBLISH_PORT: '9222' },
    fetchFn: async (url) => {
      publish9222Probed.push(String(url));
      throw new Error('ECONNREFUSED');
    }
  });
  assert.strictEqual(publish9222Pass.ok, true);
  assert.deepStrictEqual(publish9222Probed, ['http://127.0.0.1:9223/json/list']);

  // 2c. Shared userDataDir (including WSL vs Windows and symlink alias) -> FAIL CLOSED
  const realDir = path.join(tmpRoot, 'real-user-data');
  const linkDir = path.join(tmpRoot, 'link-user-data');
  const sharedDirRes = await cdp.verifyCdpIsolation({
    env: {
      CDP_RENDER_PORT: '9501',
      CDP_PUBLISH_PORT: '9502',
      CDP_RENDER_USER_DATA_DIR: realDir,
      CDP_PUBLISH_USER_DATA_DIR: linkDir
    },
    checkRenderTargets: false
  });
  assert.strictEqual(sharedDirRes.ok, false);
  assert.ok(sharedDirRes.violations.some(v => v.code === 'CDP_SHARED_USER_DATA_DIR'));

  const wslSharedDirRes = await cdp.verifyCdpIsolation({
    env: {
      CDP_RENDER_PORT: '9501',
      CDP_PUBLISH_PORT: '9502',
      CHROME_USER_DATA_DIR: 'C:\\Chrome\\SharedData\\',
      CDP_PUBLISH_USER_DATA_DIR: '/mnt/c/Chrome/SharedData'
    },
    checkRenderTargets: false
  });
  assert.strictEqual(wslSharedDirRes.ok, false);
  assert.ok(wslSharedDirRes.violations.some(v => v.code === 'CDP_SHARED_USER_DATA_DIR'));

  // 2d. Shared normalized profile -> FAIL CLOSED
  const sharedProfileRes = await cdp.verifyCdpIsolation({
    env: {
      CDP_RENDER_PORT: '9501',
      CDP_PUBLISH_PORT: '9502',
      CHROME_PROFILE_DIR: 'Profile 5',
      CDP_PUBLISH_PROFILE: '  profile   5 '
    },
    checkRenderTargets: false
  });
  assert.strictEqual(sharedProfileRes.ok, false);
  assert.ok(sharedProfileRes.violations.some(v => v.code === 'CDP_SHARED_PROFILE'));

  // 2e. Render CDP endpoint hosting publish routes (live loopback HTTP mock server) -> FAIL CLOSED
  const publishRouteUrls = [
    'https://studio.youtube.com/channel/CHANNEL_EXAMPLE',
    'https://business.facebook.com/latest/reels_composer',
    'https://www.facebook.com/reels/create',
    'https://www.tiktok.com/tiktokstudio/upload?lang=en'
  ];
  for (const pubUrl of publishRouteUrls) {
    const mockRender = await createMockCdpServer([
      { id: 'tab1', type: 'page', url: 'https://flow.google.com', title: 'Flow' },
      { id: 'tab2', type: 'page', url: pubUrl, title: 'Publish Route' }
    ]);
    try {
      const routeIso = await cdp.verifyCdpIsolation({
        env: {
          WIN_HOST: '127.0.0.1',
          CDP_RENDER_PORT: String(mockRender.port),
          CDP_PUBLISH_PORT: String(mockRender.port + 1)
        }
      });
      assert.strictEqual(routeIso.ok, false, `Render hosting ${pubUrl} must fail closed`);
      assert.ok(routeIso.violations.some(v => v.code === 'CDP_RENDER_HOSTS_PUBLISH_ROUTES'));
      assert.strictEqual(routeIso.renderEndpointReachable, true);
      assert.strictEqual(routeIso.renderPublishRoutes.length, 1);

      // Doctor must also fail closed on the same render server
      const docFail = await doctor.checkCdpIsolation({
        silent: true,
        env: {
          WIN_HOST: '127.0.0.1',
          CDP_RENDER_PORT: String(mockRender.port),
          CDP_PUBLISH_PORT: String(mockRender.port + 1)
        }
      });
      assert.strictEqual(docFail.ok, false);
    } finally {
      await mockRender.close();
    }
  }

  // 2e-ii. CLI `./videogen doctor` exits non-zero on shared port AND when render hosts publish routes
  const videogenBin = path.join(config.PROJECT_DIR, 'videogen');
  const cliDocSharedPort = spawnSync(process.execPath, [videogenBin, 'doctor'], {
    env: { ...process.env, WIN_HOST: '127.0.0.1', CDP_RENDER_PORT: '9223', CDP_PUBLISH_PORT: '9223' },
    encoding: 'utf8',
    timeout: 20000
  });
  assert.notStrictEqual(cliDocSharedPort.status, 0, 'CLI doctor must exit non-zero on shared render/publish port');
  assert.match(cliDocSharedPort.stdout, /CDP_SHARED_PORT/);

  const mockDoctorRender = await createMockCdpServer([
    { id: 'r-yt', type: 'page', url: 'https://studio.youtube.com/channel/CHANNEL_EXAMPLE', title: 'YouTube Studio' }
  ]);
  try {
    const cliDocRenderRoutes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [videogenBin, 'doctor'], {
        env: {
          ...process.env,
          WIN_HOST: '127.0.0.1',
          CDP_RENDER_HOST: '127.0.0.1',
          CDP_RENDER_PORT: String(mockDoctorRender.port),
          CDP_PUBLISH_HOST: '127.0.0.1',
          CDP_PUBLISH_PORT: String(mockDoctorRender.port + 1)
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error('CLI doctor timed out against mock render CDP server'));
      }, 20000);
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.on('error', err => { clearTimeout(timer); reject(err); });
      child.on('exit', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });
    assert.notStrictEqual(cliDocRenderRoutes.status, 0, 'CLI doctor must exit non-zero when render endpoint hosts publish routes');
    assert.match(cliDocRenderRoutes.stdout, /CDP_RENDER_HOSTS_PUBLISH_ROUTES/);
  } finally {
    await mockDoctorRender.close();
  }

  // 2f. Uploaders route to publish CDP context by default AND fail closed on isolation violation
  const mockRenderClean = await createMockCdpServer([
    { id: 'r1', type: 'page', url: 'https://flow.google.com', title: 'Flow', webSocketDebuggerUrl: 'ws://127.0.0.1/render' }
  ]);
  const mockPublish = await createMockCdpServer([
    { id: 'p-yt', type: 'page', url: 'https://studio.youtube.com/channel/UC_TEST_PUB', title: 'YT Studio', webSocketDebuggerUrl: 'ws://127.0.0.1/pub-yt' },
    { id: 'p-fb', type: 'page', url: 'https://business.facebook.com/latest/reels_composer', title: 'FB Reels', webSocketDebuggerUrl: 'ws://127.0.0.1/pub-fb' }
  ]);
  try {
    const routingEnv = {
      WIN_HOST: '127.0.0.1',
      CDP_RENDER_PORT: String(mockRenderClean.port),
      CDP_PUBLISH_PORT: String(mockPublish.port)
    };

    // YouTube getStudioTab routes to publish server
    const ytTab = await youtubeUploader.getStudioTab(null, { isolationOptions: { env: routingEnv } });
    assert.strictEqual(ytTab.id, 'p-yt');
    assert.ok(mockPublish.requests.some(r => r.url === '/json/list'), 'YouTube must query publish CDP endpoint');

    // Facebook getFacebookTab routes to publish server
    const fbTab = await facebookUploader.getFacebookTab({ isolationOptions: { env: routingEnv } });
    assert.strictEqual(fbTab.id, 'p-fb');

    // Dummy video file for uploader preflight failure tests
    const dummyVideo = path.join(tmpRoot, 'dummy_upload.mp4');
    fs.writeFileSync(dummyVideo, 'synthetic-bytes');

    const badEnv = {
      WIN_HOST: '127.0.0.1',
      CDP_RENDER_PORT: String(mockRenderClean.port),
      CDP_PUBLISH_PORT: String(mockRenderClean.port)
    };

    // YouTube runUpload fails closed BEFORE openTab/stageUpload
    let ytOpenCalled = false;
    await assert.rejects(
      () => youtubeUploader.runUpload(
        { video: dummyVideo, title: 'Test' },
        {
          isolationOptions: { env: badEnv, checkRenderTargets: false },
          openTab: async () => { ytOpenCalled = true; return {}; }
        }
      ),
      (err) => err && err.code === 'CDP_ISOLATION_VIOLATION'
    );
    assert.strictEqual(ytOpenCalled, false, 'YouTube runUpload must fail closed before opening CDP tab');

    // Facebook uploadReel fails closed BEFORE openTab/stageUpload
    let fbOpenCalled = false;
    await assert.rejects(
      () => facebookUploader.uploadReel(
        { videoPath: dummyVideo, caption: 'Test' },
        {
          isolationOptions: { env: badEnv, checkRenderTargets: false },
          openTab: async () => { fbOpenCalled = true; return {}; }
        }
      ),
      (err) => err && err.code === 'CDP_ISOLATION_VIOLATION'
    );
    assert.strictEqual(fbOpenCalled, false, 'Facebook uploadReel must fail closed before opening CDP tab');

    // TikTok uploadSingleShortToTikTok fails closed BEFORE getClient, and passes { context: 'publish' } when isolated
    let ttClientCalled = false;
    await assert.rejects(
      () => tiktokUploader.uploadSingleShortToTikTok(
        { videoPath: dummyVideo, caption: 'Test' },
        {
          isolationOptions: { env: badEnv, checkRenderTargets: false },
          getClient: async () => { ttClientCalled = true; return {}; }
        }
      ),
      (err) => err && err.code === 'CDP_ISOLATION_VIOLATION'
    );
    assert.strictEqual(ttClientCalled, false, 'TikTok uploader must fail closed before acquiring CDP client');

    let capturedTtContext = null;
    await assert.rejects(
      () => tiktokUploader.uploadSingleShortToTikTok(
        { videoPath: dummyVideo, caption: 'Test' },
        {
          isolationOptions: { env: routingEnv },
          stageUpload: (file) => ({ winPath: file, stagedPath: null }),
          getClient: async (pattern, opts) => {
            capturedTtContext = opts && opts.context;
            throw new Error('STOP_AFTER_CONTEXT_CAPTURE');
          }
        }
      ),
      /STOP_AFTER_CONTEXT_CAPTURE/
    );
    assert.strictEqual(capturedTtContext, 'publish', 'TikTok uploader must request publish CDP context');
  } finally {
    await mockRenderClean.close();
    await mockPublish.close();
  }

  console.log('  [PASS] CDP isolation preflight, doctor checks, and uploader publish routing verified.\n');
}

async function testStoryboardAtomicLockfile() {
  console.log('Test 3: Per-storyboard atomic lockfile (acquisition, collision, re-entrancy, reclaim, ownership, signals)...');

  const lockDir = path.join(tmpRoot, 'locks');
  fs.mkdirSync(lockDir, { recursive: true });

  // 3a. Basic acquisition, JSON payload fields, VIDEOGEN_LOCK_STALE_MS, and clean release
  const prevStaleEnv = process.env.VIDEOGEN_LOCK_STALE_MS;
  try {
    process.env.VIDEOGEN_LOCK_STALE_MS = '123456';
    assert.strictEqual(lifecycle.getLockStaleMs(), 123456);

    const handle = lifecycle.acquireStoryboardLock('ep_basic', { lockDir });
    assert.ok(fs.existsSync(handle.lockPath), 'Lockfile must exist on disk');
    const disk = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8'));
    assert.strictEqual(disk.pid, process.pid);
    assert.strictEqual(disk.hostname, os.hostname());
    assert.strictEqual(disk.storyboardId, 'ep_basic');
    assert.ok(typeof disk.acquiredAt === 'string' && !Number.isNaN(Date.parse(disk.acquiredAt)));
    assert.ok(typeof disk.expiresAt === 'string' && !Number.isNaN(Date.parse(disk.expiresAt)));
    assert.strictEqual(Date.parse(disk.expiresAt) - Date.parse(disk.acquiredAt), 123456);

    assert.strictEqual(handle.release(), true);
    assert.strictEqual(fs.existsSync(handle.lockPath), false, 'Release must remove owned lockfile');
    assert.strictEqual(handle.release(), false, 'Second release call must be idempotent no-op');
  } finally {
    if (prevStaleEnv === undefined) delete process.env.VIDEOGEN_LOCK_STALE_MS;
    else process.env.VIDEOGEN_LOCK_STALE_MS = prevStaleEnv;
  }

  // 3b. Same-process re-entrancy via withStoryboardLock
  let outerPath = null;
  await lifecycle.withStoryboardLock('ep_reentrant', async (outer) => {
    outerPath = outer.lockPath;
    assert.strictEqual(outer.reentrant, false);
    await lifecycle.withStoryboardLock('ep_reentrant', async (inner) => {
      assert.strictEqual(inner.reentrant, true);
      assert.strictEqual(inner.lockPath, outer.lockPath);
    }, { lockDir });
    assert.strictEqual(fs.existsSync(outerPath), true, 'Inner release must not unlink outer lockfile');
  }, { lockDir });
  assert.strictEqual(fs.existsSync(outerPath), false, 'Outer release must unlink lockfile');

  // 3c. Independent concurrent process refusal
  const lifecyclePath = path.resolve(__dirname, '..', 'engine', 'lifecycle.js');
  await lifecycle.withStoryboardLock('ep_concurrent_refusal', async (parentHandle) => {
    const indepFail = spawnSync(process.execPath, ['-e', `
      const lifecycle = require(${JSON.stringify(lifecyclePath)});
      try {
        lifecycle.acquireStoryboardLock('ep_concurrent_refusal', { lockDir: ${JSON.stringify(lockDir)} });
        process.exit(0);
      } catch (err) {
        console.error(err.code + ':' + err.message);
        process.exit(7);
      }
    `], { env: { ...process.env }, encoding: 'utf8' });
    assert.strictEqual(indepFail.status, 7, 'Independent concurrent process must fail closed');
    assert.ok(indepFail.stderr.includes('STORYBOARD_LOCKED'));
    assert.ok(indepFail.stderr.includes('ep_concurrent_refusal'));
    assert.ok(indepFail.stderr.includes(String(process.pid)));
    assert.ok(indepFail.stderr.includes(os.hostname()));
    assert.ok(indepFail.stderr.includes(parentHandle.lockPath));
  }, { lockDir });

  // 3d. Dead-PID stale reclaim (same hostname), EPERM treated as alive, remote host not reclaimed before expiry
  const deadPid = getDeadPid();
  const deadLockPath = lifecycle.getStoryboardLockPath('ep_dead_pid', { lockDir }).lockPath;
  fs.writeFileSync(deadLockPath, JSON.stringify({
    pid: deadPid,
    hostname: os.hostname(),
    storyboardId: 'ep_dead_pid',
    token: 'stale-dead-token',
    acquiredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  }), 'utf8');
  const reclaimedDead = lifecycle.acquireStoryboardLock('ep_dead_pid', { lockDir });
  assert.strictEqual(reclaimedDead.pid, process.pid);
  assert.notStrictEqual(reclaimedDead.token, 'stale-dead-token');
  reclaimedDead.release();

  // EPERM treated as alive: process.kill throwing EPERM must refuse lock
  const epermLockPath = lifecycle.getStoryboardLockPath('ep_eperm', { lockDir }).lockPath;
  fs.writeFileSync(epermLockPath, JSON.stringify({
    pid: 999999,
    hostname: os.hostname(),
    storyboardId: 'ep_eperm',
    token: 'eperm-token',
    acquiredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  }), 'utf8');
  const origKill = process.kill;
  try {
    process.kill = (pid, sig) => {
      if (pid === 999999 && sig === 0) {
        const e = new Error('Operation not permitted');
        e.code = 'EPERM';
        throw e;
      }
      return origKill.call(process, pid, sig);
    };
    assert.strictEqual(lifecycle.isPidAlive(999999), true, 'EPERM must be treated as alive');
    assert.throws(
      () => lifecycle.acquireStoryboardLock('ep_eperm', { lockDir }),
      (err) => err && err.code === 'STORYBOARD_LOCKED'
    );
  } finally {
    process.kill = origKill;
    fs.unlinkSync(epermLockPath);
  }

  // Remote host with non-expired lock must NOT be reclaimed even if PID does not exist locally
  const remoteLockPath = lifecycle.getStoryboardLockPath('ep_remote', { lockDir }).lockPath;
  fs.writeFileSync(remoteLockPath, JSON.stringify({
    pid: deadPid,
    hostname: 'other-worker-host.local',
    storyboardId: 'ep_remote',
    token: 'remote-token',
    acquiredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  }), 'utf8');
  assert.throws(
    () => lifecycle.acquireStoryboardLock('ep_remote', { lockDir }),
    (err) => err && err.code === 'STORYBOARD_LOCKED' && err.message.includes('other-worker-host.local')
  );
  fs.unlinkSync(remoteLockPath);

  // 3e. Expired-TTL (expiresAt / VIDEOGEN_LOCK_STALE_MS) reclaim even for live PID / remote host
  const expiredLockPath = lifecycle.getStoryboardLockPath('ep_expired', { lockDir }).lockPath;
  const pastStart = new Date(Date.now() - 120000).toISOString();
  const pastExpiry = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(expiredLockPath, JSON.stringify({
    pid: process.pid,
    hostname: 'other-worker-host.local',
    storyboardId: 'ep_expired',
    token: 'expired-token',
    acquiredAt: pastStart,
    expiresAt: pastExpiry
  }), 'utf8');
  const reclaimedExpired = lifecycle.acquireStoryboardLock('ep_expired', { lockDir, staleMs: 30000 });
  assert.strictEqual(reclaimedExpired.pid, process.pid);
  assert.notStrictEqual(reclaimedExpired.token, 'expired-token');
  reclaimedExpired.release();

  // Also test reclaim via VIDEOGEN_LOCK_STALE_MS even when expiresAt is far in the future
  const ttlLockPath = lifecycle.getStoryboardLockPath('ep_ttl_override', { lockDir }).lockPath;
  fs.writeFileSync(ttlLockPath, JSON.stringify({
    pid: process.pid,
    hostname: 'other-worker-host.local',
    storyboardId: 'ep_ttl_override',
    token: 'ttl-token',
    acquiredAt: new Date(Date.now() - 10000).toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  }), 'utf8');
  const reclaimedTtl = lifecycle.acquireStoryboardLock('ep_ttl_override', { lockDir, staleMs: 5000 });
  assert.notStrictEqual(reclaimedTtl.token, 'ttl-token');
  reclaimedTtl.release();

  // 3f. Corrupt / unreadable lockfile: refused within grace window, reclaimed past grace window
  const corruptLockPath = lifecycle.getStoryboardLockPath('ep_corrupt', { lockDir }).lockPath;
  fs.writeFileSync(corruptLockPath, '{ truncated json', 'utf8');
  assert.throws(
    () => lifecycle.acquireStoryboardLock('ep_corrupt', { lockDir, corruptGraceMs: 60000 }),
    (err) => err && err.code === 'STORYBOARD_LOCKED' && /grace/i.test(err.message)
  );
  const oldTime = new Date(Date.now() - 10000);
  fs.utimesSync(corruptLockPath, oldTime, oldTime);
  const reclaimedCorrupt = lifecycle.acquireStoryboardLock('ep_corrupt', { lockDir, corruptGraceMs: 2000 });
  assert.strictEqual(reclaimedCorrupt.pid, process.pid);
  reclaimedCorrupt.release();

  // 3g. Ownership-safe release: must NOT unlink lockfile overwritten by another owner
  const ownHandle = lifecycle.acquireStoryboardLock('ep_ownership', { lockDir });
  const foreignPayload = {
    pid: process.pid + 12345,
    hostname: 'foreign-host',
    storyboardId: 'ep_ownership',
    token: 'foreign-owner-token',
    acquiredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString()
  };
  fs.writeFileSync(ownHandle.lockPath, JSON.stringify(foreignPayload), 'utf8');
  const unlinkedForeign = ownHandle.release();
  assert.strictEqual(unlinkedForeign, false, 'Release must refuse to unlink lockfile owned by another token/PID');
  assert.strictEqual(fs.existsSync(ownHandle.lockPath), true, 'Foreign lockfile must remain intact');
  const remaining = JSON.parse(fs.readFileSync(ownHandle.lockPath, 'utf8'));
  assert.strictEqual(remaining.token, 'foreign-owner-token');
  fs.unlinkSync(ownHandle.lockPath);

  // 3h. Concurrent stale reclaim race: 5 simultaneous processes -> exactly 1 wins
  const raceLockPath = lifecycle.getStoryboardLockPath('ep_race', { lockDir }).lockPath;
  fs.writeFileSync(raceLockPath, JSON.stringify({
    pid: deadPid,
    hostname: os.hostname(),
    storyboardId: 'ep_race',
    token: 'race-stale-token',
    acquiredAt: new Date(Date.now() - 60000).toISOString(),
    expiresAt: new Date(Date.now() - 1000).toISOString()
  }), 'utf8');

  const raceScript = `
    const lifecycle = require(${JSON.stringify(lifecyclePath)});
    try {
      const h = lifecycle.acquireStoryboardLock('ep_race', { lockDir: ${JSON.stringify(lockDir)} });
      console.log('WON:' + process.pid);
      setTimeout(() => { h.release(); process.exit(0); }, 600);
    } catch (err) {
      if (err && err.code === 'STORYBOARD_LOCKED') {
        console.log('BLOCKED:' + process.pid);
        process.exit(0);
      }
      console.error('UNEXPECTED:' + err.message);
      process.exit(9);
    }
  `;
  const cleanEnv = { ...process.env };
  const racers = Array.from({ length: 5 }, () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['-e', raceScript], { env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += d.toString('utf8'); });
    p.stderr.on('data', d => { stderr += d.toString('utf8'); });
    p.on('error', reject);
    p.on('exit', code => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  }));
  const raceOutcomes = await Promise.all(racers);
  for (const r of raceOutcomes) {
    assert.strictEqual(r.code, 0, `Racer failed unexpectedly: ${r.stderr}`);
  }
  const winners = raceOutcomes.filter(r => r.stdout.startsWith('WON:'));
  const blocked = raceOutcomes.filter(r => r.stdout.startsWith('BLOCKED:'));
  assert.strictEqual(winners.length, 1, `Exactly 1 concurrent reclaimer must win, got ${winners.length}`);
  assert.strictEqual(blocked.length, 4, `Other 4 concurrent reclaimers must be blocked, got ${blocked.length}`);
  assert.strictEqual(fs.existsSync(raceLockPath), false, 'Winner must clean up lockfile on release');
  assert.strictEqual(fs.existsSync(`${raceLockPath}.reclaim`), false, 'Reclaim guard must be cleaned up after race');

  // 3h-ii. Stale auxiliary reclaim guard (dead PID) is recovered and cleaned up cleanly
  const guardLockPath = lifecycle.getStoryboardLockPath('ep_stale_guard', { lockDir }).lockPath;
  const staleGuardPath = `${guardLockPath}.reclaim`;
  fs.writeFileSync(guardLockPath, JSON.stringify({
    pid: deadPid,
    hostname: os.hostname(),
    storyboardId: 'ep_stale_guard',
    token: 'stale-lock-token',
    acquiredAt: new Date(Date.now() - 60000).toISOString(),
    expiresAt: new Date(Date.now() - 1000).toISOString()
  }), 'utf8');
  fs.writeFileSync(staleGuardPath, JSON.stringify({
    pid: deadPid,
    hostname: os.hostname(),
    token: 'stale-guard-token',
    acquiredAt: new Date(Date.now() - 60000).toISOString(),
    expiresAt: new Date(Date.now() - 1000).toISOString()
  }), 'utf8');
  const recoveredHandle = lifecycle.acquireStoryboardLock('ep_stale_guard', { lockDir });
  assert.strictEqual(recoveredHandle.pid, process.pid);
  assert.strictEqual(fs.existsSync(staleGuardPath), false, 'Reclaim guard must be removed in finally');
  recoveredHandle.release();

  // 3i. Signal cleanup (SIGINT / SIGTERM) and normal process exit cleanup
  for (const [sig, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const { child, info } = await spawnHoldLockChild(`ep_sig_${sig.toLowerCase()}`, lockDir);
    assert.strictEqual(fs.existsSync(info.lockPath), true);
    const exitCode = await new Promise((resolve) => {
      child.once('exit', code => resolve(code));
      child.kill(sig);
    });
    assert.strictEqual(exitCode, expectedCode, `Child must exit ${expectedCode} on ${sig}`);
    assert.strictEqual(fs.existsSync(info.lockPath), false, `Lockfile must be cleaned up on ${sig}`);
  }

  // Normal exit without explicit release cleans up lock via process 'exit' handler
  const exitLockPath = lifecycle.getStoryboardLockPath('ep_exit_cleanup', { lockDir }).lockPath;
  const exitRes = spawnSync(process.execPath, ['-e', `
    const lifecycle = require(${JSON.stringify(lifecyclePath)});
    lifecycle.acquireStoryboardLock('ep_exit_cleanup', { lockDir: ${JSON.stringify(lockDir)} });
    process.exit(0);
  `], { env: cleanEnv, encoding: 'utf8' });
  assert.strictEqual(exitRes.status, 0);
  assert.strictEqual(fs.existsSync(exitLockPath), false, 'Owned lockfile must be released on process exit');

  console.log('  [PASS] Atomic lockfile lifecycle, re-entrancy, reclaim, race safety, and signal cleanup verified.\n');
}

async function testCliAndLoopLockWrapping() {
  console.log('Test 4: CLI lock wrapping for render, voice, assemble, run, and loop...');

  const sbId = `lock_cli_test_${process.pid}`;
  const sbFile = path.join(tmpRoot, `${sbId}.json`);
  fs.writeFileSync(sbFile, JSON.stringify({
    project: { id: sbId, title: 'Lock CLI Test' },
    provider: 'gateway',
    model: 'mock/model',
    voice: { provider: 'f5-tts' },
    shots: [{ id: 'shot_01', flow_prompt: 'A quiet landscape.', duration_sec: 1 }]
  }, null, 2), 'utf8');

  const defaultLockDir = lifecycle.getLockDir();
  const { child, info } = await spawnHoldLockChild(sbId, defaultLockDir);
  const videogenBin = path.join(config.PROJECT_DIR, 'videogen');
  const cleanEnv = { ...process.env };

  try {
    const cliCases = [
      ['render', sbFile],
      ['voice', sbFile],
      ['assemble', sbFile],
      ['run', sbFile, '--skip-render', '--skip-voice', '--no-upload'],
      ['loop', sbFile, '--skip-render', '--skip-voice', '--no-upload']
    ];

    for (const cliArgs of cliCases) {
      const res = spawnSync(process.execPath, [videogenBin, ...cliArgs], {
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 15000
      });
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
      assert.notStrictEqual(res.status, 0, `CLI "videogen ${cliArgs[0]}" must fail closed while storyboard is locked`);
      assert.match(combined, /currently locked/i, `CLI "videogen ${cliArgs[0]}" must report lock collision: ${combined}`);
      assert.ok(combined.includes(sbId), `CLI "videogen ${cliArgs[0]}" error must name storyboard ID`);
      assert.ok(combined.includes(String(info.pid)), `CLI "videogen ${cliArgs[0]}" error must name holder PID`);
    }

    // Programmatic pipelineLoop.runLoop must record locked storyboard in failed[] cleanly
    const loopRes = await pipelineLoop.runLoop([sbFile], {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      noUpload: true,
      delayMs: 0
    });
    assert.strictEqual(loopRes.success, false);
    assert.strictEqual(loopRes.failed.length, 1);
    assert.match(loopRes.failed[0].error, /currently locked/i);
  } finally {
    await new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
    assert.strictEqual(fs.existsSync(info.lockPath), false, 'Holder lock must be cleaned up after SIGTERM');
  }

  console.log('  [PASS] CLI render, voice, assemble, run, and loop lock wrapping verified.\n');
}

function testEnvExampleAndZeroLeakChecks() {
  console.log('Test 5: .env.example placeholders & Zero-Leak checks in doctor.js and .githooks/pre-commit...');

  // 5a. Parse .env.example via config.parseEnvLine and validate semantic isolation & lock TTL
  const envExamplePath = path.join(config.PROJECT_DIR, '.env.example');
  const envExampleText = fs.readFileSync(envExamplePath, 'utf8');
  const parsedExampleEnv = {};
  for (const rawLine of envExampleText.split(/\r?\n/)) {
    const uncommented = rawLine.replace(/^\s*#\s?/, '');
    const parsed = config.parseEnvLine(uncommented);
    if (parsed && parsed.key) {
      parsedExampleEnv[parsed.key] = parsed.value;
    }
  }
  const requiredKeys = [
    'CDP_RENDER_PORT',
    'CDP_RENDER_PROFILE',
    'CDP_RENDER_USER_DATA_DIR',
    'CDP_PUBLISH_PORT',
    'CDP_PUBLISH_PROFILE',
    'CDP_PUBLISH_USER_DATA_DIR',
    'VIDEOGEN_LOCK_STALE_MS'
  ];
  for (const key of requiredKeys) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(parsedExampleEnv, key) && parsedExampleEnv[key].length > 0,
      `.env.example must define parseable key ${key}`
    );
  }
  const exampleRender = config.getCdpRenderConfig({ env: parsedExampleEnv });
  const examplePublish = config.getCdpPublishConfig({ env: parsedExampleEnv });
  assert.strictEqual(exampleRender.portSource, 'CDP_RENDER_PORT');
  assert.strictEqual(examplePublish.portSource, 'CDP_PUBLISH_PORT');
  assert.notStrictEqual(exampleRender.port, examplePublish.port);
  const exampleIso = cdp.validateCdpIsolationConfig({ env: parsedExampleEnv });
  assert.strictEqual(exampleIso.ok, true, `.env.example CDP config must pass validateCdpIsolationConfig: ${JSON.stringify(exampleIso.violations)}`);
  const exampleLockStaleMs = lifecycle.getLockStaleMs({ env: parsedExampleEnv });
  assert.ok(Number.isInteger(exampleLockStaleMs) && exampleLockStaleMs > 0);
  assert.strictEqual(String(exampleLockStaleMs), parsedExampleEnv.VIDEOGEN_LOCK_STALE_MS);

  // 5b. No false positives on .env.example or generic profile/path defaults
  const genericEnvDir = path.join(tmpRoot, 'generic-env-repo');
  fs.mkdirSync(genericEnvDir, { recursive: true });
  fs.writeFileSync(path.join(genericEnvDir, '.env'), [
    'CDP_RENDER_PORT=9223',
    'CDP_RENDER_PROFILE=RenderProfile',
    'CDP_RENDER_USER_DATA_DIR=/path/to/chrome-render-user-data',
    'CDP_PUBLISH_PORT=9224',
    'CDP_PUBLISH_PROFILE=Profile 5',
    'CDP_PUBLISH_USER_DATA_DIR=/path/to/chrome-publish-user-data',
    'VIDEOGEN_LOCK_STALE_MS=3600000'
  ].join('\n'), 'utf8');

  const genericPatterns = doctor.buildLeakPatterns(genericEnvDir);
  for (const lp of genericPatterns) {
    assert.strictEqual(
      lp.regex.test(envExampleText),
      false,
      `.env.example must not trigger false positive on pattern "${lp.name}"`
    );
  }

  // 5c. Private custom CDP profile & userDataDir values in .env MUST be caught by BOTH doctor.js and .githooks/pre-commit (Node + POSIX awk)
  const leakRepo = path.join(tmpRoot, 'leak-check-repo');
  fs.mkdirSync(leakRepo, { recursive: true });
  const privateProfile = 'ZetaVaultStudioProfile99';
  const privateUserData = '/srv/vault-storage/chrome-publish-secret-77';
  const privateAnchoredUserData = '/srv/my-private-studio/chrome-publish-user-data';
  fs.writeFileSync(path.join(leakRepo, '.env'), [
    `CDP_RENDER_PROFILE=${privateProfile}`,
    `CDP_PUBLISH_USER_DATA_DIR=${privateUserData}`,
    `CHROME_USER_DATA_DIR=${privateAnchoredUserData}`,
    'CDP_PUBLISH_PROFILE=Default',
    'CDP_RENDER_USER_DATA_DIR=/path/to/chrome-render-user-data'
  ].join('\n'), 'utf8');

  const leakPatterns = doctor.buildLeakPatterns(leakRepo);
  assert.strictEqual(
    leakPatterns.some(lp => lp.regex.test(`const p = "${privateProfile}";`)),
    true,
    'doctor.buildLeakPatterns must detect private CDP_RENDER_PROFILE token'
  );
  assert.strictEqual(
    leakPatterns.some(lp => lp.regex.test(`dir=${privateUserData}`)),
    true,
    'doctor.buildLeakPatterns must detect private CDP_PUBLISH_USER_DATA_DIR token'
  );
  assert.strictEqual(
    leakPatterns.some(lp => lp.regex.test(`dir=${privateAnchoredUserData}`)),
    true,
    'doctor.buildLeakPatterns must detect private non-home userDataDir ending in chrome-publish-user-data'
  );
  assert.strictEqual(
    leakPatterns.some(lp => lp.regex.test('Default /path/to/chrome-render-user-data')),
    false,
    'doctor.buildLeakPatterns must not flag generic Default or /path/to/ placeholders'
  );

  // Test actual .githooks/pre-commit in a temp git repo (both default Node mode and POSIX awk fallback without node on PATH)
  execFileSync('git', ['init', '-q'], { cwd: leakRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: leakRepo });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: leakRepo });
  const hookPath = path.join(config.PROJECT_DIR, '.githooks', 'pre-commit');

  // Stage clean file -> passes
  const cleanFile = path.join(leakRepo, 'clean.txt');
  fs.writeFileSync(cleanFile, 'CDP_RENDER_PROFILE=RenderProfile\nCDP_PUBLISH_PROFILE=PublishProfile\n', 'utf8');
  execFileSync('git', ['add', 'clean.txt'], { cwd: leakRepo });
  const cleanHook = spawnSync('sh', [hookPath], { cwd: leakRepo, encoding: 'utf8' });
  assert.strictEqual(cleanHook.status, 0, `Pre-commit must pass on clean placeholders: ${cleanHook.stdout} ${cleanHook.stderr}`);

  // Stage leaked private CDP profile -> blocked in Node mode
  const leakFile = path.join(leakRepo, 'leaked.txt');
  fs.writeFileSync(leakFile, `profile=${privateProfile}\n`, 'utf8');
  execFileSync('git', ['add', 'leaked.txt'], { cwd: leakRepo });
  const nodeBlocked = spawnSync('sh', [hookPath], { cwd: leakRepo, encoding: 'utf8' });
  assert.notStrictEqual(nodeBlocked.status, 0, 'Pre-commit (Node mode) must block leaked private CDP profile');

  // Stage leaked private CDP userDataDir -> blocked in POSIX awk fallback mode (node removed from PATH)
  fs.writeFileSync(leakFile, `dir=${privateUserData}\n`, 'utf8');
  execFileSync('git', ['add', 'leaked.txt'], { cwd: leakRepo });
  const posixPath = ['/usr/bin', '/bin'].filter(d => fs.existsSync(d)).join(':');
  // Verify fallback even if /usr/bin lacks node (or explicitly hide node via minimal bin dir)
  const noNodeBin = path.join(tmpRoot, 'posix-only-bin');
  fs.mkdirSync(noNodeBin, { recursive: true });
  for (const cmd of ['sh', 'git', 'awk', 'sed', 'grep', 'xargs', 'printf']) {
    try {
      const resolved = execFileSync('which', [cmd], { encoding: 'utf8' }).trim();
      if (resolved) fs.symlinkSync(resolved, path.join(noNodeBin, cmd));
    } catch {}
  }
  const awkBlocked = spawnSync('sh', [hookPath], {
    cwd: leakRepo,
    env: { ...process.env, PATH: noNodeBin },
    encoding: 'utf8'
  });
  assert.notStrictEqual(awkBlocked.status, 0, `Pre-commit (POSIX awk fallback) must block leaked private CDP userDataDir (PATH=${posixPath})`);

  // Stage leaked private CDP userDataDir ending in chrome-publish-user-data -> blocked in both Node and POSIX awk modes
  fs.writeFileSync(leakFile, `dir=${privateAnchoredUserData}\n`, 'utf8');
  execFileSync('git', ['add', 'leaked.txt'], { cwd: leakRepo });
  const nodeAnchoredBlocked = spawnSync('sh', [hookPath], { cwd: leakRepo, encoding: 'utf8' });
  assert.notStrictEqual(nodeAnchoredBlocked.status, 0, 'Pre-commit (Node mode) must block private non-home chrome-publish-user-data path');

  const awkAnchoredBlocked = spawnSync('sh', [hookPath], {
    cwd: leakRepo,
    env: { ...process.env, PATH: noNodeBin },
    encoding: 'utf8'
  });
  assert.notStrictEqual(awkAnchoredBlocked.status, 0, 'Pre-commit (POSIX awk fallback) must block private non-home chrome-publish-user-data path');

  // Ensure POSIX awk fallback also allows clean placeholders without false positives
  fs.writeFileSync(leakFile, 'CDP_RENDER_PROFILE=RenderProfile\nCDP_PUBLISH_USER_DATA_DIR=/path/to/chrome-publish-user-data\n', 'utf8');
  execFileSync('git', ['add', 'leaked.txt'], { cwd: leakRepo });
  const awkClean = spawnSync('sh', [hookPath], {
    cwd: leakRepo,
    env: { ...process.env, PATH: noNodeBin },
    encoding: 'utf8'
  });
  assert.strictEqual(awkClean.status, 0, `Pre-commit (POSIX awk fallback) must pass on clean placeholders: ${awkClean.stdout} ${awkClean.stderr}`);

  console.log('  [PASS] .env.example placeholders and doctor/pre-commit Zero-Leak parity verified.\n');
}

(async () => {
  try {
    await testCdpConfigResolution();
    await testCdpIsolationPreflightAndUploaders();
    await testStoryboardAtomicLockfile();
    await testCliAndLoopLockWrapping();
    testEnvExampleAndZeroLeakChecks();
    console.log('=== ALL ANTI-BAN CDP ISOLATION & LOCKFILE TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
})().catch((err) => {
  console.error('\n[FAIL] Anti-ban / lockfile test suite failed:', err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});

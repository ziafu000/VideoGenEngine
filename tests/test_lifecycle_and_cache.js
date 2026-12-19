const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const config = require('../engine/config');
const lifecycle = require('../engine/lifecycle');
const cdp = require('../engine/cdp');
const providers = require('../engine/providers');
const helpers = require('../engine/providers/helpers');
const tts = require('../engine/tts');
const compositor = require('../engine/compositor');
const pipelineLoop = require('../engine/pipeline_loop');
const thumbnail = require('../engine/thumbnail');
const shorts = require('../engine/shorts');
const youtube = require('../engine/youtube');
const youtubeUploader = require('../engine/youtube_uploader');
const doctor = require('../engine/doctor');

console.log('=== RUNNING WAVE 5 LIFECYCLE, BOUNDED TIMEOUTS & CACHE HARDENING TEST SUITE ===\n');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSyntheticMp4(outPath, pattern = 'testsrc2', durationSec = 1.2) {
  const src = (pattern === 'testsrc2' || pattern === 'testsrc' || pattern === 'smptebars')
    ? `${pattern}=size=640x360:rate=24:duration=${durationSec}`
    : `testsrc2=size=640x360:rate=24:duration=${durationSec}`;
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', src,
    '-f', 'lavfi', '-i', `anullsrc=r=44100:cl=stereo:d=${durationSec}`,
    '-t', String(durationSec),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    outPath
  ], { stdio: 'ignore', timeout: 30000 });
}

function createSyntheticMp3(outPath, durationSec = 1.6, freq = 440) {
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${durationSec}`,
    '-ar', '44100', '-ac', '1', '-b:a', '64k',
    outPath
  ], { stdio: 'ignore', timeout: 30000 });
}

function createSolidPng(outPath) {
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'color=c=#224466:s=320x180:d=1',
    '-frames:v', '1',
    outPath
  ], { stdio: 'ignore', timeout: 30000 });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function waitForPidDead(pid, maxMs = 3000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

async function runSignalScenario({ signal, expectedExitCode, ignoreSigtermInGrandchild }) {
  const harnessDir = createTempDir('vg-sig-');
  const scratchDir = path.join(harnessDir, 'scratch_work');
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.writeFileSync(path.join(scratchDir, 'artifact.tmp'), 'temp-data', 'utf8');

  const lifecyclePath = path.resolve(__dirname, '..', 'engine', 'lifecycle.js');
  const childCode = `
    const { spawn } = require('child_process');
    const lifecycle = require(${JSON.stringify(lifecyclePath)});
    const first = lifecycle.installSignalHandlers({ graceMs: 250 });
    const second = lifecycle.installSignalHandlers({ graceMs: 250 });
    if (first !== true || second !== false) {
      console.error('installSignalHandlers not idempotent');
      process.exit(99);
    }
    lifecycle.registerTempDir(${JSON.stringify(scratchDir)});
    const grandCode = ${ignoreSigtermInGrandchild}
      ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"
      : "setInterval(() => {}, 1000);";
    const grand = lifecycle.trackChildProcess(spawn(process.execPath, ['-e', grandCode], { stdio: 'ignore' }));
    console.log('READY:' + grand.pid);
    setInterval(() => {}, 1000);
  `;

  try {
    const res = await new Promise((resolve, reject) => {
      const parent = spawn(process.execPath, ['-e', childCode], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let grandPid = null;
      let signaled = false;

      const guard = setTimeout(() => {
        try { parent.kill('SIGKILL'); } catch {}
        reject(new Error(`Signal scenario ${signal} timed out. stdout=${stdout} stderr=${stderr}`));
      }, 8000);

      parent.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const m = stdout.match(/READY:(\d+)/);
        if (m && !signaled) {
          signaled = true;
          grandPid = parseInt(m[1], 10);
          setTimeout(() => {
            try { parent.kill(signal); } catch {}
          }, 80);
        }
      });
      parent.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      parent.on('error', (err) => {
        clearTimeout(guard);
        reject(err);
      });
      parent.on('exit', (code, sig) => {
        clearTimeout(guard);
        resolve({ code, sig, grandPid, stdout, stderr });
      });
    });

    assert.strictEqual(
      res.code,
      expectedExitCode,
      `Expected exit code ${expectedExitCode} on ${signal}, got code=${res.code} sig=${res.sig} stderr=${res.stderr}`
    );
    assert.ok(Number.isInteger(res.grandPid) && res.grandPid > 0, 'Must spawn and report grandchild PID');
    const grandDead = await waitForPidDead(res.grandPid, 3000);
    assert.strictEqual(grandDead, true, `Grandchild PID ${res.grandPid} must be terminated on ${signal}`);
    assert.strictEqual(fs.existsSync(scratchDir), false, `Registered scratch dir ${scratchDir} must be removed on ${signal}`);
  } finally {
    try { fs.rmSync(harnessDir, { recursive: true, force: true }); } catch {}
  }
}

async function testSignalLifecycle() {
  console.log('Test 1: SIGINT/SIGTERM cleanup (tracked children, SIGKILL escalation, scratch dir removal, exit 130/143)...');
  await runSignalScenario({ signal: 'SIGINT', expectedExitCode: 130, ignoreSigtermInGrandchild: false });
  await runSignalScenario({ signal: 'SIGTERM', expectedExitCode: 143, ignoreSigtermInGrandchild: true });

  const retryDir = createTempDir('vg-retry-rm-');
  const origRmSync = fs.rmSync;
  let rmAttempts = 0;
  try {
    lifecycle.registerTempDir(retryDir);
    fs.rmSync = (p, opts) => {
      if (path.resolve(p) === path.resolve(retryDir) && rmAttempts === 0) {
        rmAttempts++;
        const err = new Error('EBUSY simulated');
        err.code = 'EBUSY';
        throw err;
      }
      return origRmSync(p, opts);
    };
    lifecycle.cleanupTempDirs();
    assert.strictEqual(fs.existsSync(retryDir), true, 'Dir must still exist after failed rmSync');
    assert.ok(lifecycle.getRegisteredTempDirs().includes(path.resolve(retryDir)), 'Failed dir removal must keep entry registered for retry');
    lifecycle.cleanupTempDirs();
    assert.strictEqual(fs.existsSync(retryDir), false, 'Second cleanupTempDirs must remove previously busy dir');
    assert.ok(!lifecycle.getRegisteredTempDirs().includes(path.resolve(retryDir)), 'Successfully removed dir must be unregistered');
  } finally {
    fs.rmSync = origRmSync;
    lifecycle.unregisterTempDir(retryDir);
    try { fs.rmSync(retryDir, { recursive: true, force: true }); } catch {}
  }

  console.log('  [PASS] SIGINT (130), SIGTERM (143 + SIGKILL escalation), and temp-dir cleanup retry verified.\n');
}

async function testBoundedTimeouts() {
  console.log('Test 2: Bounded subprocess, env override, and slow loopback HTTP/CDP timeouts...');

  // 2a. Env-driven timeout getters
  const prevFfprobeEnv = process.env.VIDEOGEN_FFPROBE_TIMEOUT_MS;
  try {
    delete process.env.VIDEOGEN_FFPROBE_TIMEOUT_MS;
    assert.strictEqual(lifecycle.getFfprobeTimeoutMs(), 30000);
    process.env.VIDEOGEN_FFPROBE_TIMEOUT_MS = '4321';
    assert.strictEqual(lifecycle.getFfprobeTimeoutMs(), 4321);
  } finally {
    if (prevFfprobeEnv === undefined) delete process.env.VIDEOGEN_FFPROBE_TIMEOUT_MS;
    else process.env.VIDEOGEN_FFPROBE_TIMEOUT_MS = prevFfprobeEnv;
  }

  // 2b. Hanging synchronous subprocess terminated cleanly on bounded timeout
  const t0 = Date.now();
  assert.throws(() => {
    lifecycle.runExecFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { timeout: 250 });
  }, (err) => {
    return Boolean(err && (err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || /ETIMEDOUT|timed out/i.test(String(err.message))));
  }, 'runExecFileSync must kill hanging subprocess on bounded timeout');
  assert.ok(Date.now() - t0 < 5000, 'Timeout should fire quickly rather than waiting 15s');

  // 2c. Slow loopback HTTP server aborts cdp.listPages and youtubeUploader.fetchJson/postPut
  const openSockets = new Set();
  const slowServer = http.createServer((req, res) => {
    // Deliberately never send a response
    res.writeHead(200, { 'Content-Type': 'application/json' });
  });
  slowServer.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });

  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  const { port } = slowServer.address();
  const slowBase = `http://127.0.0.1:${port}`;
  const origCdpUrl = config.CDP_URL;

  try {
    config.CDP_URL = slowBase;
    await assert.rejects(
      () => cdp.listPages({ timeoutMs: 250 }),
      (err) => Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|aborted/i.test(err.message))),
      'cdp.listPages must abort on slow HTTP endpoint'
    );

    await assert.rejects(
      () => youtubeUploader.fetchJson(`${slowBase}/json/list`, 250),
      /timed out after 250ms/i,
      'youtubeUploader.fetchJson must destroy request on timeout'
    );

    await assert.rejects(
      () => youtubeUploader.postPut(`${slowBase}/json/new`, 'PUT', 250),
      /timed out after 250ms/i,
      'youtubeUploader.postPut must destroy request on timeout'
    );
  } finally {
    config.CDP_URL = origCdpUrl;
    for (const sock of openSockets) {
      try { sock.destroy(); } catch {}
    }
    await new Promise((resolve) => slowServer.close(resolve));
  }

  // 2d. youtube.getStatus bounded timeout kills hanging child and honors VIDEOGEN_HTTP_TIMEOUT_MS
  let killedSignals = [];
  const fakeFork = () => {
    const EventEmitter = require('events');
    const em = new EventEmitter();
    em.pid = 999999;
    em.kill = (sig) => { killedSignals.push(sig); };
    return em;
  };
  await assert.rejects(
    () => youtube.getStatus({ fork: fakeFork, timeoutMs: 120 }),
    /timed out after 120ms/i,
    'youtube.getStatus must enforce bounded timeout'
  );
  assert.ok(killedSignals.includes('SIGTERM'), 'youtube.getStatus timeout must send SIGTERM to child');

  const prevHttpEnv = process.env.VIDEOGEN_HTTP_TIMEOUT_MS;
  try {
    process.env.VIDEOGEN_HTTP_TIMEOUT_MS = '90';
    await assert.rejects(
      () => youtube.getStatus({ fork: fakeFork }),
      /timed out after 180ms/i,
      'youtube.getStatus default timeout must derive from VIDEOGEN_HTTP_TIMEOUT_MS'
    );
  } finally {
    if (prevHttpEnv === undefined) delete process.env.VIDEOGEN_HTTP_TIMEOUT_MS;
    else process.env.VIDEOGEN_HTTP_TIMEOUT_MS = prevHttpEnv;
  }

  console.log('  [PASS] Subprocess, CDP listPages, youtubeUploader HTTP, and youtube.getStatus timeouts verified.\n');
}

async function testRenderCacheCompleteness() {
  console.log('Test 3: Render cache hash completeness (ratio, clipDuration, flowMode) & strict sidecar .hash validation...');
  const tmpDir = createTempDir('vg-rcache-');

  try {
    const shot = { id: 'shot_01', flow_prompt: 'Wide ocean horizon at dawn' };
    const h16x9 = helpers.computeShotContentHash(shot, {
      isShotImage: false,
      resolution: '1080p',
      ratio: '16:9',
      clipDuration: 10,
      flowMode: 'frames',
      provider: 'google-flow',
      model: 'omni-1.2'
    });
    const h9x16 = helpers.computeShotContentHash(shot, {
      isShotImage: false,
      resolution: '1080p',
      ratio: '9:16',
      clipDuration: 10,
      flowMode: 'frames',
      provider: 'google-flow',
      model: 'omni-1.2'
    });
    const h6s = helpers.computeShotContentHash(shot, {
      isShotImage: false,
      resolution: '1080p',
      ratio: '16:9',
      clipDuration: 6,
      flowMode: 'frames',
      provider: 'google-flow',
      model: 'omni-1.2'
    });
    const hIngredients = helpers.computeShotContentHash(shot, {
      isShotImage: false,
      resolution: '1080p',
      ratio: '16:9',
      clipDuration: 10,
      flowMode: 'ingredients',
      provider: 'google-flow',
      model: 'omni-1.2'
    });

    assert.notStrictEqual(h16x9, h9x16, 'Changing aspect ratio 16:9 <-> 9:16 must invalidate shot content hash');
    assert.notStrictEqual(h16x9, h6s, 'Changing clipDuration 10s <-> 6s must invalidate shot content hash');
    assert.notStrictEqual(h16x9, hIngredients, 'Changing flowMode frames <-> ingredients must invalidate shot content hash');

    // shouldSkipCachedVideo MUST miss when .hash sidecar is missing
    const clipPath = path.join(tmpDir, 'shot_01.mp4');
    const hashPath = path.join(tmpDir, '.shot_01.hash');
    createSyntheticMp4(clipPath, 'teal', 1.2);

    const noHashDecision = helpers.shouldSkipCachedVideo(clipPath, hashPath, h16x9, false);
    assert.strictEqual(noHashDecision.skip, false, 'shouldSkipCachedVideo must NOT skip unhashed video file');
    assert.strictEqual(noHashDecision.reason, 'hash_missing');

    // With matching .hash -> hit
    lifecycle.writeFileAtomically(hashPath, h16x9, 'utf8');
    const hitDecision = helpers.shouldSkipCachedVideo(clipPath, hashPath, h16x9, false);
    assert.strictEqual(hitDecision.skip, true);
    assert.strictEqual(hitDecision.reason, 'valid_cached');

    // Switching ratio -> miss
    const ratioMissDecision = helpers.shouldSkipCachedVideo(clipPath, hashPath, h9x16, false);
    assert.strictEqual(ratioMissDecision.skip, false);
    assert.strictEqual(ratioMissDecision.reason, 'content_hash_changed');

    // End-to-end providers.renderStoryboard invalidates cache when ratio/clipDuration/flowMode changes
    let renderCalls = 0;
    const receivedFlowModes = [];
    const mockId = `mock-cache-${process.pid}`;
    providers.registerProvider({
      id: mockId,
      name: 'Mock Cache Provider',
      capabilities: { image: true, video: true, video_ingredients: true, character_sheet: false, llm: false },
      async generateVideo({ outputPath, flowMode }) {
        renderCalls++;
        receivedFlowModes.push(flowMode);
        createSyntheticMp4(outputPath, renderCalls % 2 === 0 ? 'crimson' : 'navy', 1.1);
        return { path: outputPath };
      }
    });

    try {
      const rendersDir = path.join(tmpDir, 'renders');
      const sbBase = {
        series_id: 'cache_ep',
        aspect_ratio: '16:9',
        clip_duration: 10,
        flow_mode: 'frames',
        shots: [{ id: 'shot_01', flow_prompt: 'Sunset over dunes' }]
      };

      await providers.renderStoryboard(sbBase, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 1, 'Initial render must invoke provider once');

      // Re-run unchanged -> cache hit
      await providers.renderStoryboard(sbBase, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 1, 'Unchanged storyboard must hit cache');

      // Change ratio -> cache miss -> re-render
      await providers.renderStoryboard({ ...sbBase, aspect_ratio: '9:16' }, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 2, 'Changing aspect_ratio must invalidate render cache');

      // Change clip_duration -> cache miss -> re-render
      await providers.renderStoryboard({ ...sbBase, aspect_ratio: '9:16', clip_duration: 6 }, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 3, 'Changing clip_duration must invalidate render cache');

      // Change flow_mode -> cache miss -> re-render
      await providers.renderStoryboard({ ...sbBase, aspect_ratio: '9:16', clip_duration: 6, flow_mode: 'ingredients' }, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 4, 'Changing flow_mode must invalidate render cache');

      // Character ingredient implies 'ingredients' mode; explicitly switching to 'frames' must invalidate cache
      const sbCharImplicit = {
        series_id: 'cache_char_ep',
        aspect_ratio: '16:9',
        clip_duration: 10,
        shots: [{ id: 'shot_01', flow_prompt: 'Hero walks forward', characters: ['Hero'] }]
      };
      await providers.renderStoryboard(sbCharImplicit, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 5, 'Initial character-ingredient shot must render');
      assert.strictEqual(receivedFlowModes[receivedFlowModes.length - 1], 'ingredients', 'Character ingredient without explicit flow_mode must resolve to ingredients');

      const sbCharExplicitFrames = {
        ...sbCharImplicit,
        shots: [{ id: 'shot_01', flow_prompt: 'Hero walks forward', characters: ['Hero'], flow_mode: 'frames' }]
      };
      await providers.renderStoryboard(sbCharExplicitFrames, { provider: mockId, model: 'v1', rendersDir });
      assert.strictEqual(renderCalls, 6, 'Switching character-ingredient shot from implicit ingredients to explicit frames must invalidate cache');
      assert.strictEqual(receivedFlowModes[receivedFlowModes.length - 1], 'frames');
    } finally {
      providers.unregisterProvider(mockId);
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  console.log('  [PASS] Render cache hash completeness and strict sidecar .hash enforcement verified.\n');
}

async function testTtsCacheAtomicAndNoStoryboardMutation() {
  console.log('Test 4: TTS content-hash caching, atomic writes, escaping symlink guard, batch_f5_<pid>.json cleanup & storyboard immutability...');
  const tmpDir = createTempDir('vg-tts-');
  const epSlug = `tts_cache_test_${process.pid}_${Date.now()}`;
  const epAudioDir = path.join(config.AUDIO_DIR, epSlug);

  try {
    // 4a. writeFileAtomically: normal write, cleanup on error, and escaping symlink rejection
    const normalFile = path.join(tmpDir, 'atomic_ok.txt');
    lifecycle.writeFileAtomically(normalFile, 'hello atomic', 'utf8');
    assert.strictEqual(fs.readFileSync(normalFile, 'utf8'), 'hello atomic');
    assert.strictEqual(fs.readdirSync(tmpDir).filter(f => f.includes('.tmp.')).length, 0, 'No stray .tmp files after atomic write');

    // Failure case: target is a directory -> renameSync fails -> .tmp file must be cleaned up
    const dirTarget = path.join(tmpDir, 'occupied_dir');
    fs.mkdirSync(dirTarget);
    assert.throws(() => {
      lifecycle.writeFileAtomically(dirTarget, 'should fail', 'utf8');
    });
    assert.strictEqual(fs.readdirSync(tmpDir).filter(f => f.includes('.tmp.')).length, 0, 'Temp file must be removed when atomic rename fails');

    // Escaping symlink rejection
    const outsideDir = createTempDir('vg-outside-');
    try {
      const outsideTarget = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideTarget, 'ORIGINAL_SECRET', 'utf8');
      const escapeLink = path.join(tmpDir, 'escape_link.txt');
      fs.symlinkSync(outsideTarget, escapeLink);
      assert.throws(() => {
        lifecycle.writeFileAtomically(escapeLink, 'OVERWRITTEN', 'utf8');
      }, /escaping symlink/i, 'writeFileAtomically must reject escaping symlinks');
      assert.strictEqual(fs.readFileSync(outsideTarget, 'utf8'), 'ORIGINAL_SECRET', 'Outside symlink target must remain untouched');
    } finally {
      try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
    }

    // 4b. computeTtsShotHash sensitivity across all dimensions
    const baseTtsOpts = {
      provider: 'f5-tts',
      text: 'Welcome to VideoGen Engine.',
      voice: 'narrator',
      profile: 'default',
      speed: 0.9,
      temperature: 0.4,
      refAudioFingerprint: 'ref.wav:100:1:abcd',
      refText: 'Reference transcript.',
      studioEq: true
    };
    const hBase = tts.computeTtsShotHash(baseTtsOpts);
    assert.strictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts }), 'Identical TTS params must hash identically');
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, text: 'Different text.' }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, speed: 1.05 }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, voice: 'other_voice' }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, profile: 'alt_profile' }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, temperature: 0.7 }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, refAudioFingerprint: 'ref.wav:200:2:ef01' }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, refText: 'Other ref.' }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, studioEq: false }));
    assert.notStrictEqual(hBase, tts.computeTtsShotHash({ ...baseTtsOpts, provider: 'vieneu' }));

    // 4c. F5-TTS batch_f5_<pid>.json finally cleanup, cache hit/invalidation & input storyboard non-mutation
    const sbFile = path.join(tmpDir, 'input_sb.json');
    const sbObj = {
      project: { id: epSlug, title: 'TTS Cache Test' },
      voice: { provider: 'f5-tts', speed: 0.95, studio_eq: true },
      shots: [
        { id: 'shot_01', duration: 0.5, dialogue: 'First line for synthesis.' },
        { id: 'shot_02', duration: 0.5, dialogue: 'Second line for synthesis.' }
      ]
    };
    const originalSbJson = JSON.stringify(sbObj, null, 2);
    fs.writeFileSync(sbFile, originalSbJson, 'utf8');

    // First run: fail batch call intentionally to verify batch_f5_<pid>.json is cleaned up in finally,
    // and then succeed on per-shot fallback!
    let execCalls = 0;
    let sawBatchJsonDuringCall = false;
    const mockExec = (bin, args) => {
      execCalls++;
      const batchIdx = args.indexOf('--batch-json');
      if (batchIdx !== -1) {
        const batchPath = args[batchIdx + 1];
        assert.ok(path.basename(batchPath) === `batch_f5_${process.pid}.json`, `Batch file must be PID-scoped, got ${batchPath}`);
        sawBatchJsonDuringCall = fs.existsSync(batchPath);
        throw new Error('Simulated batch CUDA OOM');
      }
      const outIdx = args.indexOf('--output');
      assert.ok(outIdx !== -1, 'Per-shot F5 fallback must pass --output');
      const outFile = args[outIdx + 1];
      createSyntheticMp3(outFile, 1.5, 440 + execCalls * 50);
    };

    const sbRun1 = JSON.parse(originalSbJson);
    await tts.generateAllVoicesF5(sbRun1, null, sbFile, { execFn: mockExec });
    assert.strictEqual(sawBatchJsonDuringCall, true, 'Batch JSON must exist while batch F5 command executes');
    const batchFilePath = path.join(epAudioDir, `batch_f5_${process.pid}.json`);
    assert.strictEqual(fs.existsSync(batchFilePath), false, 'batch_f5_<pid>.json must be unlinked in finally even after error');
    assert.strictEqual(execCalls, 3, 'Expected 1 failed batch call + 2 per-shot fallback calls');

    // Verify sidecar .voice_<shotId>.hash and clause_timings.json exist
    assert.ok(fs.existsSync(path.join(epAudioDir, '.voice_shot_01.hash')), '.voice_shot_01.hash must be written');
    assert.ok(fs.existsSync(path.join(epAudioDir, '.voice_shot_02.hash')), '.voice_shot_02.hash must be written');
    const timingsFile = path.join(epAudioDir, 'clause_timings.json');
    assert.ok(fs.existsSync(timingsFile), 'audio/<ep>/clause_timings.json sidecar must be written');
    const timingsData = JSON.parse(fs.readFileSync(timingsFile, 'utf8'));
    assert.ok(timingsData.shot_durations.shot_01 > 1.0, 'clause_timings.json must capture measured duration for shot_01');

    // Input storyboard JSON MUST NOT be mutated on disk by default
    assert.strictEqual(
      fs.readFileSync(sbFile, 'utf8'),
      originalSbJson,
      'Input storyboard JSON on disk must remain byte-for-byte untouched by default'
    );

    // Second run with identical parameters -> 100% cache hit (0 exec calls!)
    let execCallsRun2 = 0;
    await tts.generateAllVoicesF5(JSON.parse(originalSbJson), null, sbFile, {
      execFn: () => { execCallsRun2++; }
    });
    assert.strictEqual(execCallsRun2, 0, 'Identical TTS run must hit content-hash cache with 0 synthesis calls');

    // Third run with changed speed -> cache invalidated -> re-synthesizes!
    let execCallsRun3 = 0;
    const sbFaster = JSON.parse(originalSbJson);
    sbFaster.voice.speed = 1.15;
    await tts.generateAllVoicesF5(sbFaster, null, sbFile, {
      execFn: (bin, args) => {
        execCallsRun3++;
        const batchIdx = args.indexOf('--batch-json');
        if (batchIdx !== -1) {
          const items = JSON.parse(fs.readFileSync(args[batchIdx + 1], 'utf8'));
          for (let idx = 0; idx < items.length; idx++) {
            createSyntheticMp3(items[idx].output, 1.3, 600 + idx * 80);
          }
        }
      }
    });
    assert.strictEqual(execCallsRun3, 1, 'Changing TTS speed must invalidate cache and re-synthesize batch');
    assert.strictEqual(fs.existsSync(batchFilePath), false, 'batch_f5_<pid>.json must be unlinked after successful batch');

    // Explicit opt-in --write-back-durations DOES update storyboard JSON on disk
    await tts.generateAllVoicesF5(JSON.parse(originalSbJson), null, sbFile, {
      writeBackDurations: true,
      execFn: (bin, args) => {
        const batchIdx = args.indexOf('--batch-json');
        if (batchIdx !== -1) {
          const items = JSON.parse(fs.readFileSync(args[batchIdx + 1], 'utf8'));
          for (let idx = 0; idx < items.length; idx++) {
            createSyntheticMp3(items[idx].output, 1.6, 500 + idx * 70);
          }
        }
      }
    });
    const updatedSb = JSON.parse(fs.readFileSync(sbFile, 'utf8'));
    assert.ok(updatedSb.shots[0].duration > 1.0, 'Opt-in writeBackDurations=true must write measured durations back to storyboard JSON');

    // Behavioral test: Python TTS engines produce valid .wav/.mp3 with studio EQ & atomic promotion (no temp collision or leftover .tmp files)
    const stubPyDir = path.join(tmpDir, 'py_stubs');
    fs.mkdirSync(path.join(stubPyDir, 'f5_tts'), { recursive: true });
    fs.mkdirSync(path.join(stubPyDir, 'vieneu'), { recursive: true });
    fs.writeFileSync(path.join(stubPyDir, 'torch.py'), 'class cuda:\n    @staticmethod\n    def is_available():\n        return False\n', 'utf8');
    fs.writeFileSync(path.join(stubPyDir, 'numpy.py'), [
      'class _Arr(list):',
      '    def copy(self): return _Arr(self)',
      '    def __getitem__(self, idx):',
      '        res = super().__getitem__(idx)',
      '        return _Arr(res) if isinstance(idx, slice) else res',
      '    def __imul__(self, other):',
      '        return _Arr([a * b for a, b in zip(self, other)])',
      'def abs(x): return _Arr([__builtins__["abs"](v) for v in x])',
      'def max(x): return __builtins__["max"](x)',
      'def linspace(a, b, n):',
      '    if n <= 1: return _Arr([float(a)])',
      '    return _Arr([a + (b - a) * i / (n - 1) for i in range(n)])',
      'def pad(arr, widths, mode="constant"):',
      '    return _Arr([0.0] * widths[0] + list(arr) + [0.0] * widths[1])'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(stubPyDir, 'soundfile.py'), [
      'import struct, wave',
      'def write(filepath, data, sr):',
      '    with wave.open(filepath, "wb") as wf:',
      '        wf.setnchannels(1)',
      '        wf.setsampwidth(2)',
      '        wf.setframerate(int(sr))',
      '        frames = b"".join(struct.pack("<h", max(-32767, min(32767, int(v * 32767)))) for v in data)',
      '        wf.writeframes(frames)'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(stubPyDir, 'f5_tts', '__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(stubPyDir, 'f5_tts', 'api.py'), [
      'import math',
      'import numpy as np',
      'class F5TTS:',
      '    def __init__(self, device=None): pass',
      '    def infer(self, **kwargs):',
      '        sr = 16000',
      '        samples = np._Arr([0.25 * math.sin(2 * math.pi * 440 * i / sr) for i in range(int(sr * 0.25))])',
      '        return samples, sr, None'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(stubPyDir, 'vieneu', '__init__.py'), [
      'import math, struct, wave',
      'class Vieneu:',
      '    def __init__(self, mode=None, device=None): pass',
      '    def infer(self, **kwargs):',
      '        sr = 48000',
      '        return [0.25 * math.sin(2 * math.pi * 440 * i / sr) for i in range(int(sr * 0.25))]',
      '    def save(self, audio, filepath):',
      '        with wave.open(filepath, "wb") as wf:',
      '            wf.setnchannels(1)',
      '            wf.setsampwidth(2)',
      '            wf.setframerate(48000)',
      '            wf.writeframes(b"".join(struct.pack("<h", max(-32767, min(32767, int(v * 32767)))) for v in audio))'
    ].join('\n') + '\n', 'utf8');

    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    const pyEnv = {
      ...process.env,
      PYTHONPATH: stubPyDir + (process.env.PYTHONPATH ? `${path.delimiter}${process.env.PYTHONPATH}` : '')
    };
    const pyOutDir = path.join(tmpDir, 'py_out');
    fs.mkdirSync(pyOutDir, { recursive: true });
    const dummyRefWav = path.join(pyOutDir, 'ref.wav');
    fs.writeFileSync(dummyRefWav, Buffer.alloc(64));

    const f5WavOut = path.join(pyOutDir, 'f5_eq_test.wav');
    lifecycle.runExecFileSync(pyCmd, [
      path.join(config.PROJECT_DIR, 'engine', 'f5_engine.py'),
      '--text', 'Testing studio EQ wav output.',
      '--output', f5WavOut,
      '--ref-audio', dummyRefWav,
      '--force'
    ], { env: pyEnv, stdio: 'pipe', timeout: 30000 });
    assert.ok(fs.existsSync(f5WavOut), 'f5_engine.py must produce .wav output with default --studio-eq');
    assert.ok(compositor.getDuration(f5WavOut) > 0.2, 'f5_engine.py .wav output must be valid audio verified by ffprobe');

    const vieneuMp3Out = path.join(pyOutDir, 'vieneu_test.mp3');
    const vieneuWavOut = path.join(pyOutDir, 'vieneu_test.wav');
    lifecycle.runExecFileSync(pyCmd, [
      path.join(config.PROJECT_DIR, 'engine', 'vieneu_engine.py'),
      '--text', 'Testing vieneu mp3 output.',
      '--output', vieneuMp3Out
    ], { env: pyEnv, stdio: 'pipe', timeout: 30000 });
    lifecycle.runExecFileSync(pyCmd, [
      path.join(config.PROJECT_DIR, 'engine', 'vieneu_engine.py'),
      '--text', 'Testing vieneu wav output.',
      '--output', vieneuWavOut
    ], { env: pyEnv, stdio: 'pipe', timeout: 30000 });
    assert.ok(compositor.getDuration(vieneuMp3Out) > 0.2, 'vieneu_engine.py .mp3 output must be valid audio');
    assert.ok(compositor.getDuration(vieneuWavOut) > 0.2, 'vieneu_engine.py .wav output must be valid audio');
    assert.strictEqual(
      fs.readdirSync(pyOutDir).filter(f => f.includes('.tmp.')).length,
      0,
      'Python TTS engines must leave zero stray .tmp files behind'
    );

    // Behavioral test: compositor static-cuts mode builds master audio & clause_timings.json BEFORE reading shot durations
    const staticSlug = `static_lazy_timings_${process.pid}_${Date.now()}`;
    const staticRenderDir = path.join(config.RENDERS_DIR, staticSlug);
    const staticAudioDir = path.join(config.AUDIO_DIR, staticSlug);
    let staticMasterOut = null;
    try {
      fs.mkdirSync(staticRenderDir, { recursive: true });
      fs.mkdirSync(staticAudioDir, { recursive: true });
      createSolidPng(path.join(staticRenderDir, 'shot_01.png'));
      createSyntheticMp3(path.join(staticAudioDir, 'voice_shot_01.mp3'), 1.8, 520);
      const staticSb = {
        project: { id: staticSlug, title: 'Lazy Timings Test' },
        pacing: 'static_cuts',
        render_mode: 'image',
        shots: [{ id: 'shot_01', duration: 0.4, audio: { voiceover: 'Measured duration beats stale storyboard value.' } }]
      };
      const staticRes = await compositor.assembleStoryboard(staticSb, {
        noSubs: true,
        voiceDir: staticAudioDir
      });
      staticMasterOut = staticRes.outputVideoPath;
      assert.ok(
        staticRes.duration >= 1.5,
        `Static-cuts assembly must use lazily built clause_timings.json duration (~1.8s), not stale 0.4s (got ${staticRes.duration}s)`
      );
    } finally {
      try { if (staticMasterOut && fs.existsSync(staticMasterOut)) fs.unlinkSync(staticMasterOut); } catch {}
      try { fs.rmSync(staticRenderDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(staticAudioDir, { recursive: true, force: true }); } catch {}
    }

    // Behavioral test: pipeline_loop.runPipelineForStoryboard propagates force=true to tts.generateAllVoices
    const origGenVoices = tts.generateAllVoices;
    const forceEpSlug = `force_tts_ep_${process.pid}_${Date.now()}`;
    const forceRenderDir = path.join(config.RENDERS_DIR, forceEpSlug);
    const forceAudioDir = path.join(config.AUDIO_DIR, forceEpSlug);
    let forceMasterOut = null;
    let capturedVoiceOpts = null;
    try {
      fs.mkdirSync(forceRenderDir, { recursive: true });
      fs.mkdirSync(forceAudioDir, { recursive: true });
      createSyntheticMp4(path.join(forceRenderDir, 'shot_01.mp4'), 'testsrc', 1.0);
      tts.generateAllVoices = async (sbArg, targets, sbPathArg, opts) => {
        capturedVoiceOpts = opts;
        return forceAudioDir;
      };
      const forceSb = {
        project: { id: forceEpSlug, title: 'Force TTS Prop Test' },
        hardsub: false,
        voice: { provider: 'f5-tts' },
        shots: [{ id: 'shot_01', duration: 1.0, flow_prompt: 'Test', dialogue: 'Hello' }]
      };
      const forceRep = await pipelineLoop.runPipelineForStoryboard(forceSb, {
        skipBridge: true,
        skipRender: true,
        noUpload: true,
        force: true,
        resolution: '720p'
      });
      forceMasterOut = forceRep.masterVideo;
      assert.strictEqual(capturedVoiceOpts && capturedVoiceOpts.force, true, 'pipeline_loop must pass force=true to tts.generateAllVoices');
    } finally {
      tts.generateAllVoices = origGenVoices;
      try { if (forceMasterOut && fs.existsSync(forceMasterOut)) fs.unlinkSync(forceMasterOut); } catch {}
      try {
        const alias = path.join(config.OUTPUT_DIR, `${forceEpSlug}_master.mp4`);
        if (fs.existsSync(alias)) fs.unlinkSync(alias);
      } catch {}
      try { fs.rmSync(forceRenderDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(forceAudioDir, { recursive: true, force: true }); } catch {}
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(epAudioDir, { recursive: true, force: true }); } catch {}
  }
  console.log('  [PASS] TTS content-hash caching, atomic writes, Python WAV+EQ, symlink rejection, PID batch cleanup & storyboard immutability verified.\n');
}

async function testStreamingSha256() {
  console.log('Test 5: O(1) RAM streaming SHA-256 parity and pipeline_loop non-buffering verification...');
  const tmpDir = createTempDir('vg-sha-');
  const epSlug = `sha_stream_ep_${process.pid}_${Date.now()}`;
  const epRenderDir = path.join(config.RENDERS_DIR, epSlug);
  const epAudioDir = path.join(config.AUDIO_DIR, epSlug);
  let createdMaster = null;
  const origReadFileSync = fs.readFileSync;

  try {
    const bigFile = path.join(tmpDir, 'sample_2mb.bin');
    const buf = crypto.randomBytes(2 * 1024 * 1024 + 137);
    fs.writeFileSync(bigFile, buf);

    const expected = crypto.createHash('sha256').update(buf).digest('hex');
    const streamed = await lifecycle.hashFileSha256Stream(bigFile);
    assert.strictEqual(streamed, expected, 'hashFileSha256Stream must match synchronous SHA-256 digest exactly');

    // Execute pipelineLoop.runPipelineForStoryboard while guarding fs.readFileSync against reading masterOutput
    fs.mkdirSync(epRenderDir, { recursive: true });
    createSyntheticMp4(path.join(epRenderDir, 'shot_01.mp4'), 'testsrc2', 1.0);
    const sb = {
      project: { id: epSlug, title: 'Streaming SHA Test' },
      hardsub: false,
      shots: [{ id: 'shot_01', duration: 1.0, flow_prompt: 'Test pattern' }]
    };

    fs.readFileSync = function guardedReadFileSync(filePath, ...rest) {
      if (typeof filePath === 'string' && filePath.endsWith('.mp4') && config.isPathContained(config.OUTPUT_DIR, filePath)) {
        throw new Error(`fs.readFileSync must not buffer masterOutput MP4 into RAM: ${filePath}`);
      }
      return origReadFileSync.call(fs, filePath, ...rest);
    };

    const report = await pipelineLoop.runPipelineForStoryboard(sb, {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      noUpload: true,
      resolution: '720p'
    });
    createdMaster = report.masterVideo;
    fs.readFileSync = origReadFileSync;

    const independentDigest = crypto.createHash('sha256').update(origReadFileSync(createdMaster)).digest('hex');
    assert.strictEqual(
      report.artifactHash,
      independentDigest,
      'pipeline_loop artifactHash must match independently computed SHA-256 of masterOutput without calling fs.readFileSync'
    );
  } finally {
    fs.readFileSync = origReadFileSync;
    try { if (createdMaster && fs.existsSync(createdMaster)) fs.unlinkSync(createdMaster); } catch {}
    try {
      const alias = path.join(config.OUTPUT_DIR, `${epSlug}_master.mp4`);
      if (fs.existsSync(alias)) fs.unlinkSync(alias);
    } catch {}
    try { fs.rmSync(epRenderDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(epAudioDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  console.log('  [PASS] Streaming SHA-256 verified.\n');
}

async function testOptInDownloadsSync() {
  console.log('Test 6: Opt-in Downloads sync (default OFF, zero writes when unset, active on VIDEOGEN_SYNC_DOWNLOADS=1)...');

  const tmpDir = createTempDir('vg-dl-');
  const mockDownloadsDir = path.join(tmpDir, 'mock_downloads');
  fs.mkdirSync(mockDownloadsDir, { recursive: true });
  const nonexistentDownloadsDir = path.join(tmpDir, 'does_not_exist_downloads');

  const origWinDl = config.WIN_DOWNLOADS_DIR;
  const origDestFinal = config.DEST_FINAL;
  const prevSyncEnv = process.env.VIDEOGEN_SYNC_DOWNLOADS;

  const epSlug = `dl_sync_test_${process.pid}_${Date.now()}`;
  const epRenderDir = path.join(config.RENDERS_DIR, epSlug);
  const epAudioDir = path.join(config.AUDIO_DIR, epSlug);
  const thumbPidOff = `dl_thumb_off_${process.pid}`;
  const thumbPidOn = `dl_thumb_on_${process.pid}`;
  const thumbLocalOff = path.join(config.PROJECT_DIR, 'assets', 'thumbnails', thumbPidOff);
  const thumbLocalOn = path.join(config.PROJECT_DIR, 'assets', 'thumbnails', thumbPidOn);
  const mockProviderId = `mock-thumb-dl-${process.pid}`;

  let createdMaster = null;

  try {
    // 6a. config.shouldSyncDownloads truth table
    delete process.env.VIDEOGEN_SYNC_DOWNLOADS;
    assert.strictEqual(config.shouldSyncDownloads(), false, 'shouldSyncDownloads must default to false');
    assert.strictEqual(config.shouldSyncDownloads({ env: { VIDEOGEN_SYNC_DOWNLOADS: '0' } }), false);
    assert.strictEqual(config.shouldSyncDownloads({ env: { VIDEOGEN_SYNC_DOWNLOADS: 'false' } }), false);
    assert.strictEqual(config.shouldSyncDownloads({ env: { VIDEOGEN_SYNC_DOWNLOADS: '1' } }), true);
    assert.strictEqual(config.shouldSyncDownloads({ env: { VIDEOGEN_SYNC_DOWNLOADS: 'true' } }), true);

    // 6b. pipeline_loop.runPipelineForStoryboard: OFF by default, ON with VIDEOGEN_SYNC_DOWNLOADS=1
    config.WIN_DOWNLOADS_DIR = mockDownloadsDir;
    config.DEST_FINAL = null;
    fs.mkdirSync(epRenderDir, { recursive: true });
    createSyntheticMp4(path.join(epRenderDir, 'shot_01.mp4'), 'blue', 1.0);

    const sb = {
      project: { id: epSlug, title: 'Downloads Sync Test' },
      hardsub: false,
      shots: [{ id: 'shot_01', duration: 1.0, flow_prompt: 'Blue canvas' }]
    };

    const reportOff = await pipelineLoop.runPipelineForStoryboard(sb, {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      noUpload: true,
      resolution: '720p'
    });
    createdMaster = reportOff.masterVideo;
    assert.strictEqual(
      fs.readdirSync(mockDownloadsDir).length,
      0,
      'pipeline_loop must write ZERO files to WIN_DOWNLOADS_DIR when VIDEOGEN_SYNC_DOWNLOADS is unset'
    );

    process.env.VIDEOGEN_SYNC_DOWNLOADS = '1';
    const reportOn = await pipelineLoop.runPipelineForStoryboard(sb, {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      noUpload: true,
      resolution: '720p'
    });
    const expectedDlMaster = path.join(mockDownloadsDir, path.basename(reportOn.masterVideo));
    assert.ok(fs.existsSync(expectedDlMaster), 'pipeline_loop must copy master MP4 to WIN_DOWNLOADS_DIR when VIDEOGEN_SYNC_DOWNLOADS=1');
    fs.unlinkSync(expectedDlMaster);
    delete process.env.VIDEOGEN_SYNC_DOWNLOADS;

    // 6c. thumbnail.generateThumbnails: zero directories created when OFF; created & copied when opt-in
    providers.registerProvider({
      id: mockProviderId,
      name: 'Mock Thumb Provider',
      capabilities: { image: true, video: false, video_ingredients: false, character_sheet: false, llm: false },
      async generateImage({ outputPath }) {
        createSolidPng(outputPath);
        return { path: outputPath };
      }
    });

    await thumbnail.generateThumbnails({
      prompt: 'Test thumbnail opt-in',
      projectId: thumbPidOff,
      count: 1,
      provider: mockProviderId,
      imageModel: 'v1',
      env: {}
    });
    assert.strictEqual(
      fs.readdirSync(mockDownloadsDir).length,
      0,
      'thumbnail.generateThumbnails must NOT create directories or files in WIN_DOWNLOADS_DIR by default'
    );

    await thumbnail.generateThumbnails({
      prompt: 'Test thumbnail opt-in enabled',
      projectId: thumbPidOn,
      count: 1,
      provider: mockProviderId,
      imageModel: 'v1',
      env: { VIDEOGEN_SYNC_DOWNLOADS: '1' }
    });
    const thumbDlDir = path.join(mockDownloadsDir, `thumbnails_${thumbPidOn}`);
    assert.ok(fs.existsSync(thumbDlDir) && fs.readdirSync(thumbDlDir).length === 1, 'thumbnail with VIDEOGEN_SYNC_DOWNLOADS=1 must copy output to WIN_DOWNLOADS_DIR');
    fs.rmSync(thumbDlDir, { recursive: true, force: true });

    // 6d. shorts.generateAllShorts: OFF by default, ON with VIDEOGEN_SYNC_DOWNLOADS=1
    const shortsOutDir = path.join(tmpDir, 'shorts_out');
    const shortSb = {
      project: { title: 'Short Sync' },
      shorts: [{ id: 's01', start_time: '00:00:00', duration: 0.8 }]
    };
    await shorts.generateAllShorts({
      storyboard: shortSb,
      masterVideoPath: createdMaster,
      outputDir: shortsOutDir
    });
    assert.strictEqual(
      fs.readdirSync(mockDownloadsDir).length,
      0,
      'shorts.generateAllShorts must write ZERO files to WIN_DOWNLOADS_DIR when VIDEOGEN_SYNC_DOWNLOADS is unset'
    );

    process.env.VIDEOGEN_SYNC_DOWNLOADS = '1';
    await shorts.generateAllShorts({
      storyboard: shortSb,
      masterVideoPath: createdMaster,
      outputDir: shortsOutDir
    });
    assert.ok(
      fs.existsSync(path.join(mockDownloadsDir, 's01_9x16.mp4')),
      'shorts.generateAllShorts must copy short to WIN_DOWNLOADS_DIR when VIDEOGEN_SYNC_DOWNLOADS=1'
    );
    delete process.env.VIDEOGEN_SYNC_DOWNLOADS;

    // 6e. Headless server check: nonexistent WIN_DOWNLOADS_DIR produces zero warnings in doctor when unset
    config.WIN_DOWNLOADS_DIR = nonexistentDownloadsDir;
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      await doctor.runDoctor();
    } finally {
      console.log = origLog;
    }
    const doctorOut = logs.join('\n');
    assert.ok(!doctorOut.includes('Downloads directory does not exist'), 'doctor must not warn about missing Downloads dir when VIDEOGEN_SYNC_DOWNLOADS is unset');
    assert.strictEqual(fs.existsSync(nonexistentDownloadsDir), false, 'doctor must never create nonexistent Downloads dir');
  } finally {
    providers.unregisterProvider(mockProviderId);
    config.WIN_DOWNLOADS_DIR = origWinDl;
    config.DEST_FINAL = origDestFinal;
    if (prevSyncEnv === undefined) delete process.env.VIDEOGEN_SYNC_DOWNLOADS;
    else process.env.VIDEOGEN_SYNC_DOWNLOADS = prevSyncEnv;
    try { if (createdMaster && fs.existsSync(createdMaster)) fs.unlinkSync(createdMaster); } catch {}
    try {
      const alias = path.join(config.OUTPUT_DIR, `${epSlug}_master.mp4`);
      if (fs.existsSync(alias)) fs.unlinkSync(alias);
    } catch {}
    try { fs.rmSync(epRenderDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(epAudioDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(thumbLocalOff, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(thumbLocalOn, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  console.log('  [PASS] Opt-in Downloads sync and headless Linux zero-warning behavior verified.\n');
}

async function runAll() {
  await testSignalLifecycle();
  await testBoundedTimeouts();
  await testRenderCacheCompleteness();
  await testTtsCacheAtomicAndNoStoryboardMutation();
  await testStreamingSha256();
  await testOptInDownloadsSync();
  console.log('=== ALL WAVE 5 LIFECYCLE, TIMEOUT & CACHE HARDENING TESTS PASSED ===');
}

runAll().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});

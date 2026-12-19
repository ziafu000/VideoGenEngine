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
  console.log('  [PASS] SIGINT (130) and SIGTERM (143 + SIGKILL escalation) cleanup verified.\n');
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

  // 2d. youtube.getStatus bounded timeout kills hanging child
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
    const mockId = `mock-cache-${process.pid}`;
    providers.registerProvider({
      id: mockId,
      name: 'Mock Cache Provider',
      capabilities: { image: true, video: true, video_ingredients: true, character_sheet: false, llm: false },
      async generateVideo({ outputPath }) {
        renderCalls++;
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

    // Verify Python TTS engines use os.replace for atomic output promotion
    const f5Py = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'f5_engine.py'), 'utf8');
    const vieneuPy = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'vieneu_engine.py'), 'utf8');
    assert.ok(f5Py.includes('os.replace('), 'f5_engine.py must promote outputs atomically via os.replace');
    assert.ok(vieneuPy.includes('os.replace('), 'vieneu_engine.py must promote outputs atomically via os.replace');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(epAudioDir, { recursive: true, force: true }); } catch {}
  }
  console.log('  [PASS] TTS content-hash caching, atomic writes, symlink rejection, PID batch cleanup & storyboard immutability verified.\n');
}

async function testStreamingSha256() {
  console.log('Test 5: O(1) RAM streaming SHA-256 parity with crypto.createHash...');
  const tmpDir = createTempDir('vg-sha-');
  try {
    const bigFile = path.join(tmpDir, 'sample_2mb.bin');
    const buf = crypto.randomBytes(2 * 1024 * 1024 + 137);
    fs.writeFileSync(bigFile, buf);

    const expected = crypto.createHash('sha256').update(buf).digest('hex');
    const streamed = await lifecycle.hashFileSha256Stream(bigFile);
    assert.strictEqual(streamed, expected, 'hashFileSha256Stream must match synchronous SHA-256 digest exactly');

    const plSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'pipeline_loop.js'), 'utf8');
    assert.ok(plSrc.includes('hashFileSha256Stream(masterOutput)'), 'pipeline_loop.js must use streaming SHA-256 for masterOutput');
    assert.ok(!plSrc.includes('fs.readFileSync(masterOutput)'), 'pipeline_loop.js must not read entire masterOutput into RAM for hashing');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  console.log('  [PASS] Streaming SHA-256 verified.\n');
}

async function testOptInDownloadsSync() {
  console.log('Test 6: Opt-in Downloads sync (default OFF, zero writes when unset, active on VIDEOGEN_SYNC_DOWNLOADS=1 or --sync-downloads)...');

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
    assert.strictEqual(config.shouldSyncDownloads({ syncDownloads: true, env: {} }), true);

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
      syncDownloads: true,
      env: {}
    });
    const thumbDlDir = path.join(mockDownloadsDir, `thumbnails_${thumbPidOn}`);
    assert.ok(fs.existsSync(thumbDlDir) && fs.readdirSync(thumbDlDir).length === 1, 'thumbnail syncDownloads=true must copy output to WIN_DOWNLOADS_DIR');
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

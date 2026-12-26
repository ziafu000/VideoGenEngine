'use strict';

/**
 * PR-4 Verification Suite: Pre-Upload FFmpeg QC Gate & Paid-Call Safety
 * - Real synthetic FFmpeg clips tested through engine/qc.js:
 *     all-black+silent, all-black+tone, frozen+tone (motion vs static_cuts),
 *     moving+tone (pass), moving+no-audio (voiced fail vs cinema_silent pass),
 *     broken/missing container.
 * - CLI `./videogen qc <clip> [--storyboard <path>] [--json]` exit codes & JSON shape.
 * - Automatic pre-upload QC hook in pipeline_loop.js and CLI upload/facebook/tiktok
 *   (fail-closed by default, opt-out via --skip-qc).
 * - Disabled blind multi-retries on paid video-generation POST submissions in
 *   gateway.js and gemini.js (exactly 1 POST on HTTP 503 or ECONNRESET, while
 *   keeping GET status polling retries intact).
 * - Hard --max-paid-calls <N> / VIDEOGEN_MAX_PAID_CALLS budget guardrail enforced
 *   before every billable remote API call (cache hits & non-paid providers do not burn budget).
 * - `./videogen plan --json` surfacing estimated_paid_calls and max_paid_calls.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const qc = require('../engine/qc');
const planMod = require('../engine/plan');
const providers = require('../engine/providers');
const thumbnail = require('../engine/thumbnail');
const gateway = require('../engine/providers/gateway');
const gemini = require('../engine/providers/gemini');
const pipelineLoop = require('../engine/pipeline_loop');
const compositor = require('../engine/compositor');
const youtube = require('../engine/youtube');
const facebook = require('../engine/facebook');
const tiktok = require('../engine/tiktok_uploader');
const cdpMod = require('../engine/cdp');

const PROJECT_DIR = config.PROJECT_DIR;
const VIDEOGEN_BIN = path.join(PROJECT_DIR, 'videogen');
const SAMPLE_GEMINI_KEY = ['AIza', 'SyMockPr4QcSafetyKey1234567890ABCDEF'].join('');
const SAMPLE_GW_KEY = ['sk', 'proj', 'MockPr4GatewayKey9876543210ABCDEF'].join('-');

console.log('=== RUNNING PR-4 PRE-UPLOAD QC GATE & PAID-CALL SAFETY TEST SUITE ===\n');

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd: PROJECT_DIR,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...envOverrides }
  });
}

function makeClip(outPath, { videoFilter, audioFilter = null, duration = 3 } = {}) {
  const args = ['-nostdin', '-y', '-f', 'lavfi', '-i', videoFilter];
  if (audioFilter) {
    args.push('-f', 'lavfi', '-i', audioFilter);
  }
  args.push('-t', String(duration), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
  if (audioFilter) {
    args.push('-c:a', 'aac', '-shortest');
  } else {
    args.push('-an');
  }
  args.push(config.toWinPath(outPath));
  execFileSync('ffmpeg', args, { stdio: 'ignore' });
  return outPath;
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pr4-qc-paid-'));
  const cleanupPaths = [];
  const servers = [];

  try {
    // =========================================================================
    // Test 1: Zero runtime npm deps invariant
    // =========================================================================
    console.log('Test 1: package.json remains at 0 runtime npm dependencies...');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, 'package.json must have 0 runtime deps');
    console.log('  [PASS] 0 runtime dependencies verified.\n');

    // =========================================================================
    // Test 2: Deterministic FFmpeg QC on real synthetic clips (mode-aware)
    // =========================================================================
    console.log('Test 2: Deterministic FFmpeg QC on synthetic clips (black, silent, frozen, moving, silent-cinema, static-cuts)...');
    const clipBlackSilent = makeClip(path.join(tmpDir, 'black_silent.mp4'), {
      videoFilter: 'color=c=black:s=320x180:r=24:d=3',
      audioFilter: 'anullsrc=r=44100:cl=stereo',
      duration: 3
    });
    const clipBlackTone = makeClip(path.join(tmpDir, 'black_tone.mp4'), {
      videoFilter: 'color=c=black:s=320x180:r=24:d=3',
      audioFilter: 'sine=f=440:d=3',
      duration: 3
    });
    const clipFrozenTone = makeClip(path.join(tmpDir, 'frozen_tone.mp4'), {
      videoFilter: 'color=c=teal:s=320x180:r=24:d=3',
      audioFilter: 'sine=f=440:d=3',
      duration: 3
    });
    const clipGoodMovingTone = makeClip(path.join(tmpDir, 'good_moving_tone.mp4'), {
      videoFilter: 'testsrc2=s=320x180:r=24:d=3',
      audioFilter: 'sine=f=440:d=3',
      duration: 3
    });
    const clipMovingNoAudio = makeClip(path.join(tmpDir, 'moving_no_audio.mp4'), {
      videoFilter: 'testsrc2=s=320x180:r=24:d=3',
      audioFilter: null,
      duration: 3
    });
    const clipCorrupt = path.join(tmpDir, 'corrupt.mp4');
    fs.writeFileSync(clipCorrupt, 'not a real mp4 file', 'utf8');

    // 2a. All-black + silent -> FAILS (black + silence)
    const rBlackSilent = qc.runVideoQc(clipBlackSilent);
    assert.strictEqual(rBlackSilent.ok, false);
    assert.strictEqual(rBlackSilent.passed, false);
    assert.strictEqual(rBlackSilent.code, 'QC_FAILED');
    assert.ok(rBlackSilent.metrics.black_ratio >= 0.5, `Expected black_ratio >= 0.5, got ${rBlackSilent.metrics.black_ratio}`);
    assert.ok(rBlackSilent.metrics.silence_ratio >= 0.85, `Expected silence_ratio >= 0.85, got ${rBlackSilent.metrics.silence_ratio}`);
    assert.ok(rBlackSilent.errors.some(e => e.code === 'QC_EXCESSIVE_BLACK'), 'Must report QC_EXCESSIVE_BLACK');
    assert.ok(rBlackSilent.errors.some(e => e.code === 'QC_EXCESSIVE_SILENCE'), 'Must report QC_EXCESSIVE_SILENCE');

    // 2b. All-black + tone -> FAILS (black only, NOT silence)
    const rBlackTone = qc.runVideoQc(clipBlackTone);
    assert.strictEqual(rBlackTone.ok, false);
    assert.ok(rBlackTone.errors.some(e => e.code === 'QC_EXCESSIVE_BLACK'));
    assert.ok(!rBlackTone.errors.some(e => e.code === 'QC_EXCESSIVE_SILENCE'));

    // 2c. Frozen-frame + tone -> FAILS in motion mode, PASSES with warning in static_cuts / image_mode
    const rFrozenMotion = qc.runVideoQc(clipFrozenTone);
    assert.strictEqual(rFrozenMotion.ok, false);
    assert.strictEqual(rFrozenMotion.metrics.black_ratio, 0, 'Teal frame must not trigger blackdetect');
    assert.ok(rFrozenMotion.metrics.freeze_ratio >= 0.7, `Expected freeze_ratio >= 0.7, got ${rFrozenMotion.metrics.freeze_ratio}`);
    assert.ok(rFrozenMotion.errors.some(e => e.code === 'QC_EXCESSIVE_FREEZE'));

    for (const staticSb of [
      { visuals: { pacing: 'static_cuts' } },
      { visuals: { engine: 'image_mode' } },
      { render_mode: 'image' }
    ]) {
      const rStatic = qc.runVideoQc(clipFrozenTone, { storyboard: staticSb });
      assert.strictEqual(rStatic.ok, true, `Static/image storyboard must pass QC on stationary frames: ${JSON.stringify(rStatic.errors)}`);
      assert.strictEqual(rStatic.passed, true);
      assert.ok(rStatic.warnings.some(w => w.code === 'QC_STATIC_FREEZE'), 'Must downgrade freeze to QC_STATIC_FREEZE warning');
    }

    // 2d. Normal moving testsrc2 + tone -> PASSES cleanly
    const rGood = qc.runVideoQc(clipGoodMovingTone);
    assert.strictEqual(rGood.ok, true);
    assert.strictEqual(rGood.passed, true);
    assert.strictEqual(rGood.code, 'QC_PASSED');
    assert.strictEqual(rGood.width, 320);
    assert.strictEqual(rGood.height, 180);
    assert.strictEqual(rGood.has_audio, true);
    assert.ok(rGood.duration_sec >= 2.9);
    assert.strictEqual(rGood.errors.length, 0);
    assert.strictEqual(rGood.metrics.black_ratio, 0);
    assert.strictEqual(rGood.metrics.freeze_ratio, 0);
    assert.strictEqual(rGood.metrics.silence_ratio, 0);

    // 2e. Moving video without audio -> FAILS in voiced mode, PASSES in silent-cinema modes
    const rNoAudioVoiced = qc.runVideoQc(clipMovingNoAudio);
    assert.strictEqual(rNoAudioVoiced.ok, false);
    assert.strictEqual(rNoAudioVoiced.has_audio, false);
    assert.ok(rNoAudioVoiced.errors.some(e => e.code === 'QC_MISSING_AUDIO'));

    for (const silentSb of [
      { mode: 'cinema_silent' },
      { tts: false },
      { voice: { provider: 'none' } }
    ]) {
      const rSilent = qc.runVideoQc(clipMovingNoAudio, { storyboard: silentSb });
      assert.strictEqual(rSilent.ok, true, `Silent-cinema storyboard must pass QC without audio: ${JSON.stringify(rSilent.errors)}`);
      assert.strictEqual(rSilent.errors.length, 0);
    }

    // Silent-cinema STILL fails on all-black video!
    const rSilentBlack = qc.runVideoQc(clipBlackSilent, { storyboard: { tts: false } });
    assert.strictEqual(rSilentBlack.ok, false);
    assert.ok(rSilentBlack.errors.some(e => e.code === 'QC_EXCESSIVE_BLACK'));
    assert.ok(!rSilentBlack.errors.some(e => e.code === 'QC_EXCESSIVE_SILENCE'));

    // 2f. Corrupt & missing files fail closed cleanly
    const rCorrupt = qc.runVideoQc(clipCorrupt);
    assert.strictEqual(rCorrupt.ok, false);
    assert.strictEqual(rCorrupt.code, 'QC_INVALID_CONTAINER');

    const rMissing = qc.runVideoQc(path.join(tmpDir, 'does_not_exist.mp4'));
    assert.strictEqual(rMissing.ok, false);
    assert.strictEqual(rMissing.code, 'QC_FILE_NOT_FOUND');

    // 2g. Scientific-notation timestamps from FFmpeg av_ts2timestr() (%.6g) & negative priming silence
    const sciBlack = qc.parseBlackDetect(
      '[blackdetect @ 0x1] black_start:1.11111e-05 black_end:3 black_duration:3\n',
      3
    );
    assert.strictEqual(sciBlack.totalSec, 3);
    assert.strictEqual(sciBlack.ratio, 1);

    const sciBlackEof = qc.parseBlackDetect(
      '[blackdetect @ 0x1] black_start:1.11111e-05\n',
      3
    );
    assert.strictEqual(sciBlackEof.totalSec, 3);
    assert.strictEqual(sciBlackEof.ratio, 1);

    const sciFreeze = qc.parseFreezeDetect(
      '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 1.11111e-05\n' +
      '[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 2.99999\n' +
      '[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 3\n',
      3
    );
    assert.strictEqual(sciFreeze.totalSec, 3);
    assert.strictEqual(sciFreeze.ratio, 1);

    const sciSilence = qc.parseSilenceDetect(
      '[silencedetect @ 0x1] silence_start: 2.08333e-05\n' +
      '[silencedetect @ 0x1] silence_end: 3 | silence_duration: 3\n',
      3
    );
    assert.strictEqual(sciSilence.totalSec, 3);
    assert.strictEqual(sciSilence.ratio, 1);

    const negPrimeSilence = qc.parseSilenceDetect(
      '[silencedetect @ 0x1] silence_start: -0.023\n' +
      '[silencedetect @ 0x1] silence_end: 1.5 | silence_duration: 1.523\n',
      3
    );
    assert.strictEqual(negPrimeSilence.totalSec, 1.5);
    assert.strictEqual(negPrimeSilence.ratio, 0.5);

    const rSciEndToEnd = qc.runVideoQc(clipGoodMovingTone, {
      spawnFn: () => ({
        status: 0,
        stderr: [
          '[blackdetect @ 0x1] black_start:1.11111e-05 black_end:3 black_duration:3',
          '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 1.11111e-05',
          '[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 2.99999',
          '[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 3',
          '[silencedetect @ 0x1] silence_start: 2.08333e-05',
          '[silencedetect @ 0x1] silence_end: 3 | silence_duration: 3'
        ].join('\n')
      })
    });
    assert.strictEqual(rSciEndToEnd.ok, false);
    assert.ok(rSciEndToEnd.errors.some(e => e.code === 'QC_EXCESSIVE_BLACK'));
    assert.ok(rSciEndToEnd.errors.some(e => e.code === 'QC_EXCESSIVE_FREEZE'));
    assert.ok(rSciEndToEnd.errors.some(e => e.code === 'QC_EXCESSIVE_SILENCE'));

    // 2h. Missing vs malformed --storyboard preserves exact error code on top-level report
    const rMissingSb = qc.runVideoQc(clipGoodMovingTone, {
      storyboard: path.join(tmpDir, 'nonexistent_sb.json')
    });
    assert.strictEqual(rMissingSb.ok, false);
    assert.strictEqual(rMissingSb.code, 'QC_STORYBOARD_NOT_FOUND');
    assert.strictEqual(rMissingSb.errors[0].code, 'QC_STORYBOARD_NOT_FOUND');

    const badJsonSbPath = path.join(tmpDir, 'malformed_sb.json');
    fs.writeFileSync(badJsonSbPath, '{ invalid json', 'utf8');
    const rBadJsonSb = qc.runVideoQc(clipGoodMovingTone, { storyboard: badJsonSbPath });
    assert.strictEqual(rBadJsonSb.ok, false);
    assert.strictEqual(rBadJsonSb.code, 'QC_INVALID_STORYBOARD');
    console.log('  [PASS] All synthetic FFmpeg QC & mode-aware checks verified.\n');

    // =========================================================================
    // Test 3: CLI `./videogen qc <clip> [--storyboard <path>] [--json]`
    // =========================================================================
    console.log('Test 3: CLI ./videogen qc exit codes, compact JSON & --storyboard mode awareness...');
    const cliGood = runCli(['qc', clipGoodMovingTone, '--json']);
    assert.strictEqual(cliGood.status, 0, `Expected exit 0 on good clip, got ${cliGood.status}: ${cliGood.stderr}`);
    assert.strictEqual(cliGood.stdout.trim().split('\n').length, 1, 'qc --json must emit compact single-line JSON');
    const cliGoodJson = JSON.parse(cliGood.stdout);
    assert.strictEqual(cliGoodJson.ok, true);
    assert.strictEqual(cliGoodJson.passed, true);
    assert.strictEqual(cliGoodJson.code, 'QC_PASSED');
    assert.ok(cliGoodJson.metrics && typeof cliGoodJson.next_step === 'string');

    const cliBad = runCli(['qc', clipBlackSilent, '--json']);
    assert.strictEqual(cliBad.status, 1, 'Expected exit 1 on failing clip');
    const cliBadJson = JSON.parse(cliBad.stdout);
    assert.strictEqual(cliBadJson.ok, false);
    assert.strictEqual(cliBadJson.passed, false);
    assert.ok(cliBadJson.errors.length >= 2);

    const staticSbPath = path.join(tmpDir, 'static_mode_sb.json');
    fs.writeFileSync(staticSbPath, JSON.stringify({
      project_name: 'static_qc_cli',
      visuals: { pacing: 'static_cuts' },
      shots: [{ id: 's1', duration_sec: 3, prompt: 'Still frame' }]
    }), 'utf8');
    const cliStaticPass = runCli(['qc', clipFrozenTone, '--storyboard', staticSbPath, '--json']);
    assert.strictEqual(cliStaticPass.status, 0, `Static-cuts storyboard must pass CLI qc: ${cliStaticPass.stdout}`);
    const cliStaticJson = JSON.parse(cliStaticPass.stdout);
    assert.strictEqual(cliStaticJson.ok, true);
    assert.ok(cliStaticJson.warnings.some(w => w.code === 'QC_STATIC_FREEZE'));

    const cliUnknownFlag = runCli(['qc', clipGoodMovingTone, '--unknown-flag']);
    assert.strictEqual(cliUnknownFlag.status, 1);
    assert.match(cliUnknownFlag.stderr, /Unknown flag/i);
    console.log('  [PASS] CLI ./videogen qc verified.\n');

    // =========================================================================
    // Test 4: Pre-Upload QC Hook in pipeline_loop.js & CLI upload/facebook/tiktok
    // =========================================================================
    console.log('Test 4: Pre-upload QC hook blocks bad clips before upload & honors --skip-qc...');
    const origAssemble = compositor.assembleStoryboard;
    const origYt = youtube.uploadVideo;
    const origFb = facebook.uploadReel;
    const origTt = tiktok.uploadSingleShortToTikTok;
    const origIso = cdpMod.assertCdpPublishIsolation;
    const origWinDl = config.WIN_DOWNLOADS_DIR;
    const manifestPath = path.join(config.OUTPUT_DIR, 'publication_manifest.json');
    const prevManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;

    const epQcBlockId = `qc_block_${process.pid}`;
    cleanupPaths.push(
      path.join(config.RENDERS_DIR, epQcBlockId),
      path.join(config.AUDIO_DIR, epQcBlockId)
    );

    let ytUploads = 0;
    let fbUploads = 0;
    let ttUploads = 0;
    try {
      config.WIN_DOWNLOADS_DIR = null;
      cdpMod.assertCdpPublishIsolation = async () => ({ ok: true });
      youtube.uploadVideo = async () => { ytUploads++; return { videoId: 'yt_mock' }; };
      facebook.uploadReel = async () => { fbUploads++; return { confirmed: true }; };
      tiktok.uploadSingleShortToTikTok = async () => { ttUploads++; return { ok: true }; };
      compositor.assembleStoryboard = async () => ({
        outputVideoPath: clipBlackSilent,
        duration: 3.0
      });

      const badUploadSb = {
        project: { id: epQcBlockId, title: 'QC Block Test' },
        shots: [{ id: 'shot_01', duration_sec: 3, prompt: 'Test' }]
      };

      // 4a. Failing clip aborts fail-closed BEFORE any platform uploader runs
      await assert.rejects(
        () => pipelineLoop.runPipelineForStoryboard(badUploadSb, {
          skipBridge: true,
          skipRender: true,
          skipVoice: true,
          noUpload: false,
          targetPlatform: 'all',
          lockDir: path.join(tmpDir, 'qc_locks')
        }),
        (err) => err && err.code === 'QC_FAILED' && err.fatal === true
      );
      assert.strictEqual(ytUploads, 0, 'QC failure must abort BEFORE YouTube upload');
      assert.strictEqual(fbUploads, 0, 'QC failure must abort BEFORE Facebook upload');
      assert.strictEqual(ttUploads, 0, 'QC failure must abort BEFORE TikTok upload');

      // 4b. With skipQc: true, upload proceeds cleanly
      const skipRes = await pipelineLoop.runPipelineForStoryboard(badUploadSb, {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        skipQc: true,
        noUpload: false,
        targetPlatform: 'youtube',
        lockDir: path.join(tmpDir, 'qc_locks')
      });
      assert.strictEqual(skipRes.publicationSuccess, true);
      assert.strictEqual(ytUploads, 1, 'skipQc: true must allow upload to proceed');

      // 4c. Good clip passes QC automatically without skipQc
      compositor.assembleStoryboard = async () => ({
        outputVideoPath: clipGoodMovingTone,
        duration: 3.0
      });
      const goodRes = await pipelineLoop.runPipelineForStoryboard(badUploadSb, {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        noUpload: false,
        targetPlatform: 'youtube',
        lockDir: path.join(tmpDir, 'qc_locks')
      });
      assert.strictEqual(goodRes.publicationSuccess, true);
      assert.ok(goodRes.qc && goodRes.qc.passed === true);
      assert.strictEqual(ytUploads, 2);

      // 4c-2. stageOnly: true skips pre-upload QC even on a failing clip
      compositor.assembleStoryboard = async () => ({
        outputVideoPath: clipBlackSilent,
        duration: 3.0
      });
      const stageOutDir = path.join(config.OUTPUT_DIR, 'ready_to_publish', 'default', epQcBlockId);
      cleanupPaths.push(stageOutDir);
      const stageRes = await pipelineLoop.runPipelineForStoryboard(badUploadSb, {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        stageOnly: true,
        lockDir: path.join(tmpDir, 'qc_locks')
      });
      assert.strictEqual(stageRes.stageOnly, true);
      assert.strictEqual(stageRes.qc, null);
      assert.strictEqual(ytUploads, 2);
    } finally {
      compositor.assembleStoryboard = origAssemble;
      youtube.uploadVideo = origYt;
      facebook.uploadReel = origFb;
      tiktok.uploadSingleShortToTikTok = origTt;
      cdpMod.assertCdpPublishIsolation = origIso;
      config.WIN_DOWNLOADS_DIR = origWinDl;
      if (prevManifest !== null) fs.writeFileSync(manifestPath, prevManifest, 'utf8');
      else if (fs.existsSync(manifestPath)) try { fs.unlinkSync(manifestPath); } catch {}
    }

    // 4d. Direct CLI `upload`, `facebook`, `tiktok` enforce QC by default and honor `--skip-qc`
    const uploadMockLog = path.join(tmpDir, 'cli_upload_calls.json');
    const uploadPreload = path.join(tmpDir, 'upload_mock_preload.js');
    fs.writeFileSync(uploadPreload, `
      const fs = require('fs');
      const cdp = require(${JSON.stringify(path.join(PROJECT_DIR, 'engine', 'cdp.js'))});
      const yt = require(${JSON.stringify(path.join(PROJECT_DIR, 'engine', 'youtube.js'))});
      const fb = require(${JSON.stringify(path.join(PROJECT_DIR, 'engine', 'facebook.js'))});
      const tt = require(${JSON.stringify(path.join(PROJECT_DIR, 'engine', 'tiktok_uploader.js'))});
      const logFile = ${JSON.stringify(uploadMockLog)};
      const record = (name) => {
        const arr = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
        arr.push(name);
        fs.writeFileSync(logFile, JSON.stringify(arr), 'utf8');
      };
      cdp.assertCdpPublishIsolation = async () => ({ ok: true });
      yt.uploadVideo = async () => { record('youtube'); return { videoId: 'mock' }; };
      fb.uploadReel = async () => { record('facebook'); return { confirmed: true }; };
      tt.uploadSingleShortToTikTok = async () => { record('tiktok'); return { ok: true }; };
    `, 'utf8');

    const cliUpId = `cli_qc_up_${process.pid}`;
    const cliUpSb = path.join(tmpDir, `${cliUpId}.json`);
    const cliUpMaster = path.join(config.OUTPUT_DIR, `${cliUpId}_master_720p.mp4`);
    cleanupPaths.push(cliUpMaster);
    fs.writeFileSync(cliUpSb, JSON.stringify({
      project: { id: cliUpId, title: 'CLI QC Upload Test' },
      shots: [{ id: 'shot_01', duration_sec: 3, prompt: 'Test' }]
    }), 'utf8');
    fs.copyFileSync(clipBlackSilent, cliUpMaster);

    const runWithPreload = (cliArgs) => spawnSync(process.execPath, ['-r', uploadPreload, VIDEOGEN_BIN, ...cliArgs], {
      cwd: PROJECT_DIR,
      encoding: 'utf8',
      timeout: 30000
    });

    const readUploadLog = () => (fs.existsSync(uploadMockLog) ? JSON.parse(fs.readFileSync(uploadMockLog, 'utf8')) : []);

    // Without --skip-qc: all 3 direct upload commands MUST fail closed with 0 uploader calls
    for (const [cmdName, cmdArgs] of [
      ['upload', ['upload', cliUpSb]],
      ['facebook', ['facebook', cliUpSb, clipBlackSilent]],
      ['tiktok', ['tiktok', clipBlackSilent]]
    ]) {
      if (fs.existsSync(uploadMockLog)) fs.unlinkSync(uploadMockLog);
      const rBlock = runWithPreload(cmdArgs);
      assert.strictEqual(rBlock.status, 1, `CLI ${cmdName} must fail closed on black/silent clip`);
      assert.match(rBlock.stderr + rBlock.stdout, /QC_FAILED|QC_EXCESSIVE_BLACK/i);
      assert.deepStrictEqual(readUploadLog(), [], `CLI ${cmdName} must NOT invoke uploader when QC fails`);

      // With --skip-qc: uploader proceeds
      const rSkip = runWithPreload([...cmdArgs, '--skip-qc']);
      assert.strictEqual(rSkip.status, 0, `CLI ${cmdName} --skip-qc must succeed: ${rSkip.stderr}`);
      assert.strictEqual(readUploadLog().length, 1, `CLI ${cmdName} --skip-qc must invoke uploader`);
    }
    console.log('  [PASS] Pre-upload QC hook & --skip-qc verified across pipeline_loop and CLI upload/facebook/tiktok.\n');

    // =========================================================================
    // Test 5: Paid Video POST Disables Blind Multi-Retries (503 & ECONNRESET)
    // =========================================================================
    console.log('Test 5: gateway.js & gemini.js video POST submits at most ONCE on 503 or ECONNRESET (GET poll retries intact)...');
    const validMp4Buf = fs.readFileSync(clipGoodMovingTone);

    let gwVideoPostCount = 0;
    let gwPollCount = 0;
    let gwMode = '503_submit';
    const gwServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/videos/generations') {
          gwVideoPostCount++;
          if (gwMode === '503_submit') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Service temporarily unavailable' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_poll_retry', status: 'queued' }));
          return;
        }
        if (req.method === 'GET' && req.url === '/v1/videos/generations/job_poll_retry') {
          gwPollCount++;
          if (gwPollCount === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Transient poll 503' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'job_poll_retry',
            status: 'completed',
            video_url: `http://127.0.0.1:${gwServer.address().port}/media/ok.mp4`
          }));
          return;
        }
        if (req.method === 'GET' && req.url === '/media/ok.mp4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4' });
          res.end(validMp4Buf);
          return;
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise(r => gwServer.listen(0, '127.0.0.1', r));
    servers.push(gwServer);
    const gwBaseUrl = `http://127.0.0.1:${gwServer.address().port}`;
    const gwEnv = {
      VIDEOGEN_GATEWAY_URL: gwBaseUrl,
      VIDEOGEN_GATEWAY_API_KEY: SAMPLE_GW_KEY,
      VIDEOGEN_GATEWAY_MAX_RETRIES: '3',
      VIDEOGEN_GATEWAY_POLL_INTERVAL_MS: '10'
    };

    // 5a. Gateway video POST returns 503 -> MUST submit EXACTLY 1 POST (never 4!)
    gwVideoPostCount = 0;
    gwMode = '503_submit';
    await assert.rejects(
      () => gateway.generateVideo({
        prompt: 'Cinematic wave',
        outputPath: path.join(tmpDir, 'gw_503.mp4'),
        model: 'fal-ai/kling-v2',
        maxRetries: 3,
        retryBaseDelayMs: 5,
        env: gwEnv
      }),
      /HTTP 503/i
    );
    assert.strictEqual(gwVideoPostCount, 1, `Gateway video POST must NEVER retry on 503 (expected 1, got ${gwVideoPostCount})`);

    // 5b. Gateway video POST hits ECONNRESET -> MUST submit EXACTLY 1 POST
    let gwResetPosts = 0;
    await assert.rejects(
      () => gateway.generateVideo({
        prompt: 'Cinematic wave',
        outputPath: path.join(tmpDir, 'gw_reset.mp4'),
        model: 'fal-ai/kling-v2',
        maxRetries: 3,
        retryBaseDelayMs: 5,
        env: gwEnv,
        fetchFn: async () => {
          gwResetPosts++;
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
      }),
      /socket hang up|ECONNRESET/i
    );
    assert.strictEqual(gwResetPosts, 1, `Gateway video POST must NEVER retry on ECONNRESET (expected 1, got ${gwResetPosts})`);

    // 5c. Gateway video GET status polling STILL retries 503 cleanly
    gwVideoPostCount = 0;
    gwPollCount = 0;
    gwMode = 'ok_submit';
    const gwPollOkOut = path.join(tmpDir, 'gw_poll_retry_ok.mp4');
    const gwPollOkRes = await gateway.generateVideo({
      prompt: 'Cinematic wave',
      outputPath: gwPollOkOut,
      model: 'fal-ai/kling-v2',
      maxRetries: 3,
      retryBaseDelayMs: 5,
      env: gwEnv
    });
    assert.strictEqual(gwVideoPostCount, 1);
    assert.strictEqual(gwPollCount, 2, 'Gateway read-only GET poll must still retry on transient 503');
    assert.strictEqual(gwPollOkRes.probe.valid, true);

    // 5d. Gemini Interactions video POST returns 503 -> MUST submit EXACTLY 1 POST
    let gemVideoPostCount = 0;
    let gemPollCount = 0;
    let gemMode = '503_submit';
    const gemServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/interactions') {
          gemVideoPostCount++;
          if (gemMode === '503_submit') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Backend overloaded' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'inter_poll_ok', status: 'in_progress' }));
          return;
        }
        if (req.method === 'GET' && req.url === '/v1/interactions/inter_poll_ok') {
          gemPollCount++;
          if (gemPollCount === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Transient poll 503' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'inter_poll_ok',
            status: 'completed',
            usage_metadata: { total_output_tokens: 256 },
            steps: [{
              type: 'model_output',
              content: [{ type: 'video', uri: `http://127.0.0.1:${gemServer.address().port}/v1beta/files/vid1`, mime_type: 'video/mp4' }]
            }]
          }));
          return;
        }
        if (req.method === 'GET' && req.url.startsWith('/v1beta/files/vid1:download')) {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4Buf.length) });
          res.end(validMp4Buf);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise(r => gemServer.listen(0, '127.0.0.1', r));
    servers.push(gemServer);
    const gemBaseUrl = `http://127.0.0.1:${gemServer.address().port}`;
    const gemOpts = {
      baseUrl: gemBaseUrl,
      apiKey: SAMPLE_GEMINI_KEY,
      maxRetries: 3,
      pollIntervalMs: 10,
      retryBaseDelayMs: 5,
      timeoutMs: 15000
    };

    gemVideoPostCount = 0;
    gemMode = '503_submit';
    await assert.rejects(
      () => gemini.generateVideo({
        ...gemOpts,
        prompt: 'Misty valley dawn',
        outputPath: path.join(tmpDir, 'gem_503.mp4'),
        clipDuration: 6
      }),
      /HTTP 503/i
    );
    assert.strictEqual(gemVideoPostCount, 1, `Gemini video POST must NEVER retry on 503 (expected 1, got ${gemVideoPostCount})`);

    // 5e. Gemini video POST hits ECONNRESET -> MUST submit EXACTLY 1 POST
    let gemResetPosts = 0;
    await assert.rejects(
      () => gemini.generateVideo({
        ...gemOpts,
        prompt: 'Misty valley dawn',
        outputPath: path.join(tmpDir, 'gem_reset.mp4'),
        clipDuration: 6,
        fetchFn: async () => {
          gemResetPosts++;
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }
      }),
      /socket hang up|ECONNRESET/i
    );
    assert.strictEqual(gemResetPosts, 1, `Gemini video POST must NEVER retry on ECONNRESET (expected 1, got ${gemResetPosts})`);

    // 5f. Gemini video GET polling STILL retries 503 cleanly
    gemVideoPostCount = 0;
    gemPollCount = 0;
    gemMode = 'ok_submit';
    const gemPollOkOut = path.join(tmpDir, 'gem_poll_retry_ok.mp4');
    const gemPollRes = await gemini.generateVideo({
      ...gemOpts,
      prompt: 'Misty valley dawn',
      outputPath: gemPollOkOut,
      clipDuration: 6
    });
    assert.strictEqual(gemVideoPostCount, 1);
    assert.strictEqual(gemPollCount, 2, 'Gemini read-only GET poll must still retry on transient 503');
    assert.strictEqual(gemPollRes.probe.valid, true);
    console.log('  [PASS] Video POST single-submit safety (503 & ECONNRESET) + GET polling retries verified.\n');

    // =========================================================================
    // Test 6: Hard --max-paid-calls <N> / VIDEOGEN_MAX_PAID_CALLS Guardrail
    // =========================================================================
    console.log('Test 6: --max-paid-calls guardrail (0/1/cached/free/loop/invalid values)...');

    // 6a. --max-paid-calls 0 blocks BEFORE any HTTP call on generateVideo / generateText / renderStoryboard
    gwVideoPostCount = 0;
    await assert.rejects(
      () => providers.generateVideo({
        prompt: 'Blocked by zero budget',
        outputPath: path.join(tmpDir, 'budget_0_vid.mp4'),
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        maxPaidCalls: 0,
        env: gwEnv
      }),
      (err) => err && err.code === 'MAX_PAID_CALLS_EXCEEDED' && err.limit === 0 && err.used === 0 && err.provider === 'gateway'
    );
    assert.strictEqual(gwVideoPostCount, 0, 'maxPaidCalls=0 must fire 0 HTTP requests');

    await assert.rejects(
      () => providers.generateText({
        prompt: 'Blocked by env zero budget',
        provider: 'gateway',
        model: 'gpt-4o-mini',
        env: { ...gwEnv, VIDEOGEN_MAX_PAID_CALLS: '0' }
      }),
      (err) => err && err.code === 'MAX_PAID_CALLS_EXCEEDED' && err.limit === 0 && err.used === 0
    );

    // 6b. --max-paid-calls 1 on a 2-shot paid storyboard: shot 1 succeeds, shot 2 fails closed BEFORE 2nd POST
    const budgetRendersDir = path.join(tmpDir, 'budget_renders');
    const twoShotSb = {
      project_name: 'budget_cap_ep',
      provider: 'gateway',
      model: 'fal-ai/kling-v2',
      shots: [
        { id: 'shot_01', flow_prompt: 'First paid shot', duration_sec: 4 },
        { id: 'shot_02', flow_prompt: 'Second paid shot', duration_sec: 4 }
      ]
    };
    gwVideoPostCount = 0;
    gwMode = 'ok_submit';
    await assert.rejects(
      () => providers.renderStoryboard(twoShotSb, {
        rendersDir: budgetRendersDir,
        maxPaidCalls: 1,
        retryBaseDelayMs: 5,
        env: gwEnv
      }),
      (err) => err && err.code === 'MAX_PAID_CALLS_EXCEEDED' && err.limit === 1 && err.used === 1 && err.shotId === 'shot_02'
    );
    assert.strictEqual(gwVideoPostCount, 1, 'maxPaidCalls=1 must send exactly 1 POST before halting shot_02');

    // 6c. Re-running with shot_01 CACHED and maxPaidCalls=1: cache hit does NOT burn budget, so shot_02 succeeds!
    // Use a distinct synthetic clip for shot_02 so MD5 dedup accepts it cleanly.
    const validMp4Buf2 = fs.readFileSync(makeClip(path.join(tmpDir, 'good_moving_tone_2.mp4'), {
      videoFilter: 'testsrc2=s=320x180:r=24:d=3',
      audioFilter: 'sine=f=660:d=3',
      duration: 3
    }));
    const origBuf = validMp4Buf;
    // Create a fresh mock server returning validMp4Buf2 for shot_02
    let cachedRunPosts = 0;
    const gwServer2 = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/videos/generations') {
        cachedRunPosts++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'job_shot2',
          status: 'completed',
          video_url: `http://127.0.0.1:${gwServer2.address().port}/media/s2.mp4`
        }));
        return;
      }
      if (req.method === 'GET' && req.url === '/media/s2.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(validMp4Buf2);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(r => gwServer2.listen(0, '127.0.0.1', r));
    servers.push(gwServer2);
    const gwEnv2 = {
      ...gwEnv,
      VIDEOGEN_GATEWAY_URL: `http://127.0.0.1:${gwServer2.address().port}`
    };

    const cachedRunRes = await providers.renderStoryboard(twoShotSb, {
      rendersDir: budgetRendersDir,
      maxPaidCalls: 1,
      env: gwEnv2
    });
    assert.strictEqual(cachedRunRes.failedCount, 0);
    assert.strictEqual(cachedRunRes.results[0].status, 'cached');
    assert.strictEqual(cachedRunRes.results[1].status, 'rendered');
    assert.strictEqual(cachedRunPosts, 1, 'Cache hit on shot_01 must not burn budget; shot_02 uses the 1 allowed call');
    assert.strictEqual(cachedRunRes.paidCallsUsed, 1);
    assert.strictEqual(cachedRunRes.maxPaidCalls, 1);
    assert.ok(origBuf.length > 0);

    // 6d. Non-paid providers (`isPaid: false`, `google-flow`, `offline`) do NOT burn paid budget even at maxPaidCalls: 0
    let freeCalls = 0;
    providers.registerProvider({
      id: 'free-local-mock',
      name: 'Free Local Mock',
      requiresBridge: false,
      isPaid: false,
      capabilities: { image: false, video: true },
      async generateVideo({ outputPath }) {
        freeCalls++;
        fs.copyFileSync(clipGoodMovingTone, outputPath);
        return { path: outputPath };
      }
    });
    try {
      assert.strictEqual(providers.isPaidProvider('gemini'), true);
      assert.strictEqual(providers.isPaidProvider('gateway'), true);
      assert.strictEqual(providers.isPaidProvider('google-flow'), false);
      assert.strictEqual(providers.isPaidProvider('offline'), false);
      assert.strictEqual(providers.isPaidProvider('free-local-mock'), false);

      const freeRes = await providers.renderStoryboard({
        project_name: 'free_local_ep',
        provider: 'free-local-mock',
        model: 'local-v1',
        shots: [{ id: 'shot_01', flow_prompt: 'Local render' }]
      }, {
        rendersDir: path.join(tmpDir, 'free_renders'),
        maxPaidCalls: 0
      });
      assert.strictEqual(freeCalls, 1);
      assert.strictEqual(freeRes.paidCallsUsed, 0);
    } finally {
      providers.unregisterProvider('free-local-mock');
    }

    // 6e. Invalid --max-paid-calls values fail closed cleanly
    for (const badVal of ['-1', 'abc', '1.5']) {
      assert.throws(
        () => providers.parseMaxPaidCalls(badVal),
        (err) => err && err.code === 'INVALID_MAX_PAID_CALLS'
      );
      const cliBadCap = runCli(['render', 'examples/storyboards/hello_world_offline.json', '--max-paid-calls', badVal]);
      assert.strictEqual(cliBadCap.status, 1, `CLI must reject invalid --max-paid-calls ${badVal}`);
    }

    // 6f. Shared budget in pipelineLoop.runLoop halts fail-closed across episodes
    const loopEp1 = {
      project: { id: `loop_cap_1_${process.pid}`, title: 'Loop Cap 1' },
      provider: 'gateway',
      model: 'fal-ai/kling-v2',
      tts: false,
      shots: [{ id: 's1', duration_sec: 3, prompt: 'Episode 1 shot' }]
    };
    const loopEp2 = {
      project: { id: `loop_cap_2_${process.pid}`, title: 'Loop Cap 2' },
      provider: 'gateway',
      model: 'fal-ai/kling-v2',
      tts: false,
      shots: [{ id: 's1', duration_sec: 3, prompt: 'Episode 2 shot' }]
    };
    cleanupPaths.push(
      path.join(config.RENDERS_DIR, loopEp1.project.id),
      path.join(config.AUDIO_DIR, loopEp1.project.id),
      path.join(config.RENDERS_DIR, loopEp2.project.id),
      path.join(config.AUDIO_DIR, loopEp2.project.id)
    );
    cachedRunPosts = 0;
    const origCompLoop = compositor.assembleStoryboard;
    try {
      compositor.assembleStoryboard = async () => ({ outputVideoPath: clipGoodMovingTone, duration: 3.0 });
      await assert.rejects(
        () => pipelineLoop.runLoop([loopEp1, loopEp2], {
          skipBridge: true,
          skipVoice: true,
          noUpload: true,
          maxPaidCalls: 1,
          delayMs: 0,
          lockDir: path.join(tmpDir, 'loop_cap_locks'),
          env: gwEnv2
        }),
        (err) => err && err.code === 'MAX_PAID_CALLS_EXCEEDED' && err.limit === 1 && err.used === 1
      );
      assert.strictEqual(cachedRunPosts, 1, 'runLoop must enforce shared maxPaidCalls across episodes and halt episode 2 before POST');
    } finally {
      compositor.assembleStoryboard = origCompLoop;
    }

    // 6g. generateThumbnails enforces one shared PaidCallBudget across its multi-image loop
    const samplePngPath = path.join(tmpDir, 'thumb_src.png');
    execFileSync('ffmpeg', [
      '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=steelblue:s=64x36:d=1',
      '-frames:v', '1', config.toWinPath(samplePngPath)
    ], { stdio: 'ignore' });
    const samplePngB64 = fs.readFileSync(samplePngPath).toString('base64');
    let thumbImagePosts = 0;
    const thumbGwServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/images/generations') {
          thumbImagePosts++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: samplePngB64 }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise(r => thumbGwServer.listen(0, '127.0.0.1', r));
    servers.push(thumbGwServer);
    const thumbPid = `thumb_budget_${process.pid}`;
    cleanupPaths.push(path.join(PROJECT_DIR, 'assets', 'thumbnails', thumbPid));
    await assert.rejects(
      () => thumbnail.generateThumbnails({
        prompt: 'High-contrast editorial thumbnail',
        projectId: thumbPid,
        count: 4,
        provider: 'gateway',
        imageModel: 'dall-e-3',
        env: {
          VIDEOGEN_GATEWAY_URL: `http://127.0.0.1:${thumbGwServer.address().port}`,
          VIDEOGEN_GATEWAY_API_KEY: SAMPLE_GW_KEY,
          VIDEOGEN_MAX_PAID_CALLS: '1'
        }
      }),
      (err) => err && err.code === 'MAX_PAID_CALLS_EXCEEDED' && err.limit === 1 && err.used === 1
    );
    assert.strictEqual(thumbImagePosts, 1, 'generateThumbnails must halt after 1 paid call when VIDEOGEN_MAX_PAID_CALLS=1');
    console.log('  [PASS] --max-paid-calls & VIDEOGEN_MAX_PAID_CALLS budget enforcement verified.\n');

    // =========================================================================
    // Test 7: `./videogen plan --json` estimated_paid_calls & max_paid_calls
    // =========================================================================
    console.log('Test 7: ./videogen plan --json reports estimated_paid_calls and enforces --max-paid-calls...');
    const paidPlanSbPath = path.join(tmpDir, 'paid_plan_sb.json');
    fs.writeFileSync(paidPlanSbPath, JSON.stringify({
      version: '2.0',
      project_name: 'paid_plan_demo',
      mode: 'cinema_silent',
      tts: false,
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      audio_mix: { bgm_volume: 0 },
      shots: [
        { id: 'shot_01', duration_sec: 6, prompt: 'Dawn forest. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' },
        { id: 'shot_02', duration_sec: 6, prompt: 'Mountain lake. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }
      ]
    }), 'utf8');

    const planOver = runCli(['plan', paidPlanSbPath, '--stage-only', '--max-paid-calls', '1', '--json'], {
      GEMINI_API_KEY: SAMPLE_GEMINI_KEY
    });
    assert.strictEqual(planOver.status, 0);
    const planOverJson = JSON.parse(planOver.stdout);
    assert.strictEqual(planOverJson.summary.estimated_paid_calls, 2);
    assert.strictEqual(planOverJson.summary.max_paid_calls, 1);
    assert.strictEqual(planOverJson.readiness, 'needs_setup');
    const budgetReq = planOverJson.requirements.find(r => r.id === 'budget:max_paid_calls');
    assert.ok(budgetReq && budgetReq.ok === false && budgetReq.status === 'budget_exceeded');
    assert.ok(planOverJson.next_step.includes('--max-paid-calls 2'), `Expected next_step to suggest --max-paid-calls 2, got: ${planOverJson.next_step}`);
    assert.ok(!planOverJson.next_step.includes('--max-paid-calls 1'), `Expected next_step not to echo failing --max-paid-calls 1, got: ${planOverJson.next_step}`);

    const planWithin = runCli(['plan', paidPlanSbPath, '--stage-only', '--max-paid-calls', '2', '--json'], {
      GEMINI_API_KEY: SAMPLE_GEMINI_KEY
    });
    assert.strictEqual(planWithin.status, 0);
    const planWithinJson = JSON.parse(planWithin.stdout);
    assert.strictEqual(planWithinJson.summary.estimated_paid_calls, 2);
    assert.strictEqual(planWithinJson.summary.max_paid_calls, 2);
    assert.strictEqual(planWithinJson.readiness, 'ready');
    assert.ok(planWithinJson.next_step.includes('--max-paid-calls 2'), `Expected passing plan next_step to preserve --max-paid-calls 2, got: ${planWithinJson.next_step}`);

    const planOfflineZero = await planMod.planStoryboard('examples/storyboards/hello_world_offline.json', {
      projectDir: PROJECT_DIR,
      stageOnly: true,
      maxPaidCalls: 0,
      env: {}
    });
    assert.strictEqual(planOfflineZero.summary.estimated_paid_calls, 0);
    assert.strictEqual(planOfflineZero.summary.max_paid_calls, 0);
    assert.strictEqual(planOfflineZero.readiness, 'ready');
    console.log('  [PASS] ./videogen plan --json paid-call estimation & budget flagging verified.\n');

    console.log('=== ALL PR-4 PRE-UPLOAD QC GATE & PAID-CALL SAFETY TESTS PASSED ===');
  } finally {
    for (const srv of servers) {
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      await new Promise(r => srv.close(r));
    }
    for (const p of cleanupPaths) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch((err) => {
  console.error('\n[FAIL] PR-4 QC & Paid-Call Safety test suite failed:', err);
  process.exit(1);
});

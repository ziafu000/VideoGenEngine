/**
 * PR2 Reliability, Subtitles, Shorts, Compositor, Pipeline Loop, CDP,
 * Uploaders, TTS, Clipper, Previz & Config Regression Test Suite.
 *
 * Covers audit findings F-11, F-13 through F-31 offline with synthetic fixtures.
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync, spawn } = require('child_process');

const config = require('../engine/config');
const subtitles = require('../engine/subtitles');
const shorts = require('../engine/shorts');
const compositor = require('../engine/compositor');
const pipelineLoop = require('../engine/pipeline_loop');
const bridge = require('../engine/bridge');
const cdp = require('../engine/cdp');
const ytUploader = require('../engine/youtube_uploader');
const fbUploader = require('../engine/facebook_uploader');
const ttUploader = require('../engine/tiktok_uploader');
const tts = require('../engine/tts');
const podcastClipper = require('../engine/podcast_clipper');
const youtube = require('../engine/youtube');

console.log('=== RUNNING SUBTITLES & RELIABILITY TEST SUITE (PR2) ===\n');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-pr2-reliability-'));

function createSyntheticMp4(outPath, durationSec, color = 'blue', freq = 440) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x240:d=${durationSec}`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${durationSec}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-shortest',
    outPath
  ], { stdio: 'pipe' });
}

function createSyntheticAudio(outPath, durationSec, freq = 520) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const codecArgs = outPath.endsWith('.wav')
    ? ['-c:a', 'pcm_s16le']
    : ['-c:a', 'libmp3lame', '-b:a', '128k'];
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${durationSec}`,
    ...codecArgs,
    outPath
  ], { stdio: 'pipe' });
}

async function runAllTests() {
  try {
    // -------------------------------------------------------------------------
    // Test 1: subtitles.js inverted-timestamp clamp & ASS/SRT parity (F-23, F-24, F-26)
    // -------------------------------------------------------------------------
    console.log('Test 1: subtitles.js inverted-timestamp clamp & ASS/SRT text parity...');
    for (const [dur, delay, aDur] of [
      [0.25, 0.3, 0.1],
      [0.10, 0.3, 0],
      [0.05, 0.5, 0.02],
      [0.40, 0.3, 0.5],
      [4.0, 0.3, 2.2]
    ]) {
      const win = subtitles.computeSubtitleWindow(1.0, dur, delay, aDur);
      assert.ok(win.subEnd >= win.subStart, `Timestamp inverted for dur=${dur}, delay=${delay}: ${win.subStart} > ${win.subEnd}`);
      assert.ok(win.subStart >= 1.0, 'subStart must not precede clip start');
      assert.ok(win.subEnd <= 1.0 + dur + 1e-9, 'subEnd must not exceed clip end');
    }

    const subAssPath = path.join(tmpRoot, 'short_clamp.ass');
    const subSrtPath = path.join(tmpRoot, 'short_clamp.srt');
    subtitles.generateSubtitles(
      {
        aspect_ratio: '16:9',
        shots: [
          {
            id: 's1',
            voice: { text: 'Canonical voice text' },
            audio: { sub_text: 'Legacy sub text', voice_delay_sec: 0.3 }
          },
          {
            id: 's2',
            dialogue: 'Second ultra short shot',
            audio: { voice_delay_sec: 0.4, sub_layer: 'dual', sys_sub: 'HUD TOP' }
          }
        ]
      },
      [
        { shotId: 's1', duration: 0.25, audioDuration: 0.1 },
        { shotId: 's2', duration: 0.35, audioDuration: 0.2 }
      ],
      subAssPath
    );

    const assText = fs.readFileSync(subAssPath, 'utf8');
    const srtText = fs.readFileSync(subSrtPath, 'utf8');
    assert.ok(assText.includes('Canonical voice text'), 'ASS must include canonical voice.text');
    assert.ok(srtText.includes('Canonical voice text'), 'SRT must match ASS canonical voice.text');
    assert.ok(!srtText.includes('Legacy sub text'), 'SRT must not diverge from ASS priority order');

    // Parse ASS timestamps to ensure every Dialogue line has Start <= End
    const assLines = assText.split(/\r?\n/).filter(l => l.startsWith('Dialogue:'));
    assert.ok(assLines.length >= 3, 'Expected at least 3 ASS dialogue lines');
    const parseAssSec = (ts) => {
      const [h, m, s] = ts.split(':').map(Number);
      return h * 3600 + m * 60 + s;
    };
    for (const line of assLines) {
      const parts = line.split(',');
      const st = parseAssSec(parts[1]);
      const en = parseAssSec(parts[2]);
      assert.ok(en >= st, `ASS dialogue inverted: ${parts[1]} -> ${parts[2]}`);
    }

    const lineBreakAssPath = path.join(tmpRoot, 'linebreak.ass');
    const lineBreakSrtPath = path.join(tmpRoot, 'linebreak.srt');
    subtitles.generateSubtitles(
      {
        aspect_ratio: '16:9',
        shots: [{ id: 's1', voice: { text: 'First line\\NSecond line' } }]
      },
      [{ shotId: 's1', duration: 2.0, audioDuration: 1.2 }],
      lineBreakAssPath
    );
    assert.ok(fs.readFileSync(lineBreakAssPath, 'utf8').includes('First line\\NSecond line'), 'ASS must preserve \\N line break');
    assert.ok(fs.readFileSync(lineBreakSrtPath, 'utf8').includes('First line\nSecond line'), 'SRT must render \\N as newline');

    const subGraphOut = execFileSync(process.execPath, ['-e', `
      require(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'subtitles.js'))});
      const cfgPath = require.resolve(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'config.js'))});
      console.log(JSON.stringify({ configLoaded: Boolean(require.cache[cfgPath]) }));
    `], { encoding: 'utf8' }).trim();
    assert.strictEqual(JSON.parse(subGraphOut).configLoaded, false, 'Requiring engine/subtitles must not load engine/config');
    console.log('  [PASS] subtitles.js clamps short-shot timestamps and aligns ASS/SRT text.\n');

    // -------------------------------------------------------------------------
    // Test 2: shorts.js neutral English CTA, ASS escaping & single-quote path escaping (F-11, F-28)
    // -------------------------------------------------------------------------
    console.log('Test 2: shorts.js neutral CTA, ASS escaping & single-quote filter path...');
    const shortsAssOut = path.join(tmpRoot, "creator's_short.ass");
    shorts.generateShortsOverlayASS({
      badge: 'Series {\\fs999}Title',
      hookMain: 'Line 1\nLine 2',
      hookAccent: 'Moment \\N Safe',
      outAssPath: shortsAssOut
    });
    const shortsAssContent = fs.readFileSync(shortsAssOut, 'utf8');
    assert.ok(shortsAssContent.includes('WATCH FULL EPISODE'), 'Default CTA must be neutral English');
    assert.ok(!shortsAssContent.includes('XEM TRỌN BỘ'), 'Shorts default CTA must not contain hardcoded Vietnamese');
    assert.ok(!shortsAssContent.includes('{\\fs999}'), 'ASS injection braces must be stripped from interpolated text');
    assert.ok(shortsAssContent.includes('Line 1\\NLine 2'), 'Newlines must be converted to ASS \\N');

    const escapedQuotePath = shorts.escapeFfmpegSubtitlePath(shortsAssOut);
    assert.ok(escapedQuotePath.includes("'\\\\\\''"), `Expected escaped single quote in filter path, got: ${escapedQuotePath}`);

    const shortsMaster = path.join(tmpRoot, 'shorts_master.mp4');
    const shortsOutDir = path.join(tmpRoot, 'shorts_default_out');
    createSyntheticMp4(shortsMaster, 1.0, 'navy', 440);
    const defaultShortsSb = { project: { title: 'Neutral Series' }, shorts: [] };
    const defaultShortsRes = await shorts.generateAllShorts({
      storyboard: defaultShortsSb,
      masterVideoPath: shortsMaster,
      outputDir: shortsOutDir
    });
    assert.strictEqual(defaultShortsRes.length, 1, 'generateAllShorts must produce default highlight short');
    assert.ok(fs.existsSync(defaultShortsRes[0].outputVideoPath), 'Default rendered 9:16 short must exist on disk');
    assert.strictEqual(defaultShortsSb.shorts[0].cta_button, 'WATCH FULL EPISODE', 'generateAllShorts default CTA must be neutral English');
    assert.strictEqual(defaultShortsSb.shorts[0].cta_sub, 'LINK IN PINNED COMMENT', 'generateAllShorts default CTA sub must be neutral English');
    console.log('  [PASS] shorts.js neutral defaults, ASS escaping & single-quote path escaping verified.\n');

    // -------------------------------------------------------------------------
    // Test 3: compositor.js durationCache invalidation, bgm_start_sec=0, single-quote ASS, verifyRenderedShots (F-11)
    // -------------------------------------------------------------------------
    console.log('Test 3: compositor.js durationCache invalidation, short BGM default start=0 & episode verifyRenderedShots...');
    const dynClip = path.join(tmpRoot, 'dynamic_clip.mp4');
    createSyntheticMp4(dynClip, 1.0, 'red', 440);
    const d1 = compositor.getDuration(dynClip);
    assert.ok(d1 >= 0.8 && d1 <= 1.3, `Expected ~1.0s initial duration, got ${d1}`);

    // Overwrite same path in-place with a 2.4s clip
    createSyntheticMp4(dynClip, 2.4, 'green', 660);
    const d2 = compositor.getDuration(dynClip);
    assert.ok(d2 >= 2.1 && d2 <= 2.7, `durationCache must invalidate after overwrite; expected ~2.4s, got ${d2}`);

    // Short (< 8.5s) BGM track + ASS path with single quote in compositeVideo
    const shortBgm = path.join(tmpRoot, 'short_bgm.mp3');
    createSyntheticAudio(shortBgm, 1.5, 330);
    const compOut = path.join(tmpRoot, 'comp_short_bgm.mp4');
    const compRes = await compositor.compositeVideo({
      videoFiles: [dynClip],
      audioFiles: [],
      assSubtitlePath: shortsAssOut,
      outputVideoPath: compOut,
      bgmPath: shortBgm,
      bgmVolume: 0.2,
      bgmStartSec: -3, // negative must clamp safely to 0
      burnSubtitles: true
    });
    assert.ok(fs.existsSync(compOut), 'compositeVideo with short BGM and quoted ASS path must produce output');
    assert.ok(compRes.duration >= 2.0, `Expected output duration >= 2.0s, got ${compRes.duration}`);

    // verifyRenderedShots resolves episode-scoped and top-level clips
    const mockRendersRoot = path.join(tmpRoot, 'renders_verify');
    const epSubDir = path.join(mockRendersRoot, 'episode_42');
    fs.mkdirSync(epSubDir, { recursive: true });
    createSyntheticMp4(path.join(mockRendersRoot, 'shot_00_legacy.mp4'), 1.0, 'black', 440);
    createSyntheticMp4(path.join(epSubDir, 'shot_01_ep.mp4'), 1.0, 'white', 550);
    const verified = compositor.verifyRenderedShots(mockRendersRoot, path.join(tmpRoot, 'qa_out'));
    assert.strictEqual(verified.length, 2, `verifyRenderedShots must find both legacy and episode clips, found ${verified.length}`);
    assert.ok(verified.some(v => v.shotId === 'shot_00_legacy' && !v.episode), 'Should include legacy top-level shot');
    assert.ok(verified.some(v => v.shotId === 'shot_01_ep' && v.episode === 'episode_42'), 'Should include episode-scoped shot');
    console.log('  [PASS] compositor.js durationCache, short BGM, quoted ASS, and verifyRenderedShots verified.\n');

    // -------------------------------------------------------------------------
    // Test 4: pipeline_loop.js atomic manifest lock, case-insensitive isQuotaError & fail-fast ensureBridge (F-13)
    // -------------------------------------------------------------------------
    console.log('Test 4: pipeline_loop.js atomic manifest lock, isQuotaError & ensureBridge fail-fast...');
    assert.strictEqual(pipelineLoop.isQuotaError(new Error('HTTP 429 Too Many Requests')), true);
    assert.strictEqual(pipelineLoop.isQuotaError(new Error('Quota Exceeded on project')), true);
    assert.strictEqual(pipelineLoop.isQuotaError(new Error('Rate Limit hit')), true);
    assert.strictEqual(pipelineLoop.isQuotaError(new Error('Insufficient Credit balance')), true);
    assert.strictEqual(pipelineLoop.isQuotaError({ status: 429, message: 'slow down' }), true);
    assert.strictEqual(pipelineLoop.isQuotaError(new Error('ENOENT file not found')), false);

    // Concurrent multi-process writes to publication_manifest.json must not lose updates
    const concurrentManifest = path.join(tmpRoot, 'concurrent_manifest', 'publication_manifest.json');
    const workerCount = 6;
    const workerPromises = [];
    const pipelineLoopPath = path.join(config.PROJECT_DIR, 'engine', 'pipeline_loop.js');
    for (let i = 0; i < workerCount; i++) {
      workerPromises.push(new Promise((resolve, reject) => {
        const script = `
          const pl = require(${JSON.stringify(pipelineLoopPath)});
          for (let k = 0; k < 3; k++) {
            pl.recordPublication(
              { episode: 'ep_' + ${i} + '_' + k, platform: 'youtube', artifactHash: 'hash_' + ${i} + '_' + k, success: true },
              { manifestPath: ${JSON.stringify(concurrentManifest)} }
            );
          }
        `;
        const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
        let stderr = '';
        child.stderr.on('data', d => { stderr += d.toString(); });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Manifest worker ${i} exited ${code}: ${stderr}`));
        });
      }));
    }
    await Promise.all(workerPromises);
    const finalManifest = pipelineLoop.loadPublicationManifest(concurrentManifest);
    assert.strictEqual(
      Object.keys(finalManifest).length,
      workerCount * 3,
      `Atomic manifest lock must preserve all ${workerCount * 3} concurrent writes, got ${Object.keys(finalManifest).length}`
    );

    // ensureBridge failure must fail fast when skipBridge=false and a browser step is needed
    const origEnsureBridge = bridge.ensureBridge;
    try {
      bridge.ensureBridge = async () => {
        throw new Error('Simulated Chrome CDP offline');
      };
      await assert.rejects(
        () => pipelineLoop.runPipelineForStoryboard(
          {
            project: { id: 'bridge_fail_fast_ep', title: 'Bridge Test' },
            provider: 'google-flow',
            shots: [{ id: 'shot_01', flow_prompt: 'Scene 1' }]
          },
          { skipBridge: false, skipRender: false, skipVoice: true, noUpload: true }
        ),
        /CDP render bridge preflight failed.*Simulated Chrome CDP offline/i,
        'ensureBridge failure must throw fail-closed when browser bridge is required'
      );
    } finally {
      bridge.ensureBridge = origEnsureBridge;
    }
    console.log('  [PASS] pipeline_loop.js atomic manifest lock, isQuotaError & ensureBridge fail-fast verified.\n');

    // -------------------------------------------------------------------------
    // Test 5: cdp.js screenshot containment, error retention cap & bounded onopen dialog handling (F-14, F-24)
    // -------------------------------------------------------------------------
    console.log('Test 5: cdp.js diagnostic screenshot containment, error retention & bounded dialog handling...');
    const diagDir = path.join(tmpRoot, 'diag_screenshots');
    fs.mkdirSync(diagDir, { recursive: true });
    await assert.rejects(
      () => cdp.captureDiagnosticScreenshot('../../escape.png', diagDir, null),
      /Unsafe diagnostic screenshot path outside targetDir/i,
      'captureDiagnosticScreenshot must reject path traversal'
    );

    // Seed 52 uploader error + diagnostic screenshots and verify pruner caps at <= 50
    for (let i = 0; i < 52; i++) {
      const fname = i % 2 === 0 ? `yt_error_${1000 + i}.png` : `diagnostic_${1000 + i}.png`;
      const fpath = path.join(diagDir, fname);
      fs.writeFileSync(fpath, Buffer.alloc(16));
      const t = (Date.now() / 1000) - (100 - i);
      fs.utimesSync(fpath, t, t);
    }
    const fakeShotClient = {
      send: async (method) => {
        if (method === 'Page.captureScreenshot') return { data: Buffer.from('PNGDATA').toString('base64') };
        return {};
      }
    };
    const savedShot = await cdp.captureDiagnosticScreenshot('tt_error_latest.png', diagDir, fakeShotClient);
    assert.ok(savedShot && fs.existsSync(savedShot), 'captureDiagnosticScreenshot must save valid png');
    const remainingPngs = fs.readdirSync(diagDir).filter(f => f.endsWith('.png'));
    assert.ok(remainingPngs.length <= 50, `Diagnostic + *_error_*.png retention must stay <= 50, got ${remainingPngs.length}`);

    // Verify CDPClient ws.onopen bounds slow enableDialogHandling well below connectTimeoutMs
    const OrigWS = global.WebSocket;
    try {
      class FakeHangingPageEnableWS {
        constructor() {
          this.readyState = 1;
          setTimeout(() => { if (this.onopen) this.onopen(); }, 10);
        }
        send() {
          // Deliberately never respond to Page.enable so timeout path is exercised
        }
        close() {
          this.readyState = 3;
        }
      }
      global.WebSocket = FakeHangingPageEnableWS;
      const client = new cdp.CDPClient('ws://127.0.0.1:9223/devtools/page/test', { connectTimeoutMs: 1200 });
      const t0 = Date.now();
      await client.ready;
      const elapsed = Date.now() - t0;
      client.forceClose();
      assert.ok(elapsed < 1000, `CDPClient.ready must resolve despite slow Page.enable (elapsed=${elapsed}ms)`);
    } finally {
      global.WebSocket = OrigWS;
    }
    console.log('  [PASS] cdp.js screenshot containment, retention cap, and bounded dialog init verified.\n');

    // -------------------------------------------------------------------------
    // Test 6: Uploaders fixes (F-15, F-16, F-17, F-25)
    // -------------------------------------------------------------------------
    console.log('Test 6: youtube_uploader, facebook_uploader & tiktok_uploader fixes...');
    // 6a. YouTube English confirmation ("Video published" / "Saved") + thumbnail staging + fallback desc
    const confirmExpr = ytUploader.buildPublishConfirmEval();
    for (const shareMsg of ['Video published', 'Video saved as unlisted', 'Video scheduled for tomorrow']) {
      const fakeDom = {
        querySelector: (sel) => {
          if (sel === 'ytcp-prechecks-warning-dialog') return null;
          if (sel === 'ytcp-uploads-dialog') {
            return {
              hasAttribute: () => true,
              getBoundingClientRect: () => ({ width: 600, height: 500 }),
              innerText: ''
            };
          }
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel.includes('ytcp-video-share-dialog')) {
            return [{
              innerText: shareMsg,
              getBoundingClientRect: () => ({ width: 400, height: 300 }),
              hasAttribute: () => true,
              querySelector: (q) => {
                if (q.includes('youtu.be')) return { href: 'https://youtu.be/dQw4w9WgXcQ' };
                return null;
              }
            }];
          }
          return [];
        }
      };
      const evalRes = vm.runInNewContext(confirmExpr, {
        document: fakeDom,
        getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
      });
      assert.strictEqual(evalRes.state, 'CONFIRMED', `YouTube confirm eval must recognize "${shareMsg}"`);
      assert.strictEqual(evalRes.url, 'https://youtu.be/dQw4w9WgXcQ');
    }

    // Verify YouTube stages thumbnail via stageUploadFile and cleans it up in finally, and accepts 'Original AI Video Production'
    const dummyVid = path.join(tmpRoot, 'yt_vid.mp4');
    const dummyThumb = path.join(tmpRoot, 'yt_thumb.png');
    fs.writeFileSync(dummyVid, Buffer.alloc(64));
    fs.writeFileSync(dummyThumb, Buffer.alloc(64));
    const stagedCalls = [];
    const removedCalls = [];
    const ytFilesPassed = [];
    let ytMetaAttempts = 0;
    const ytMockClient = {
      ready: Promise.resolve(),
      enableDialogHandling: async () => {},
      dismissModals: async () => [],
      captureDiagnosticScreenshot: async () => null,
      close: () => {},
      send: async (method, params) => {
        if (method === 'Runtime.evaluate') return { result: { objectId: '1' } };
        if (method === 'DOM.requestNode') return { nodeId: 11 };
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelector') return { nodeId: 22 };
        if (method === 'DOM.setFileInputFiles') ytFilesPassed.push(...params.files);
        return {};
      },
      eval: async (expr) => {
        if (expr.includes('accounts.google.com')) return true;
        if (expr === 'window.location.href') return 'https://studio.youtube.com/channel/test';
        if (expr.includes('#create-icon') || expr.includes('text-item-0')) return 'clicked';
        if (expr.includes('fillPolymerBox')) {
          ytMetaAttempts++;
          return { actualTitle: 'Demo Title', actualDesc: 'Original AI Video Production' };
        }
        if (expr.includes('ytcp-video-title') && expr.includes('ytcp-video-description')) {
          return { title: 'Demo Title', desc: 'Original AI Video Production' };
        }
        if (expr.includes('readUploadStateInDom')) {
          return { footer: 'Checks complete. No issues found.', panels: [], quotaExceeded: false };
        }
        if (expr.includes('next-button')) return 'next';
        if (expr.includes('tp-yt-paper-radio-button[name=')) return true;
        if (expr.includes('#done-button')) return 'clicked';
        if (expr.includes('ytcp-video-share-dialog')) return { state: 'CONFIRMED', url: 'https://youtu.be/stagedThumb1' };
        return null;
      }
    };
    const ytRes = await ytUploader.runUpload(
      {
        video: dummyVid,
        thumbnail: dummyThumb,
        title: 'Demo Title',
        description: 'Original AI Video Production',
        visibility: 'unlisted'
      },
      {
        verifyIsolation: async () => ({ ok: true }),
        openTab: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/fake' }),
        createClient: () => ytMockClient,
        sleep: async () => {},
        stageUpload: (p) => {
          stagedCalls.push(p);
          return { winPath: `C:\\Staged\\${path.basename(p)}`, stagedPath: `${p}.staged` };
        },
        removeStagedUpload: (stagedPath, sourcePath) => {
          removedCalls.push({ stagedPath, sourcePath });
          return true;
        }
      }
    );
    assert.strictEqual(ytRes.success, true);
    assert.strictEqual(ytMetaAttempts, 1, 'Default fallback description "Original AI Video Production" must be accepted on 1st attempt');
    assert.strictEqual(stagedCalls.includes(dummyThumb), true, 'YouTube uploader must stage thumbnail via stageUploadFile');
    assert.ok(ytFilesPassed.includes('C:\\Staged\\yt_thumb.png'), 'YouTube uploader must pass staged thumbnail path to Chrome');
    assert.ok(removedCalls.some(c => c.sourcePath === dummyThumb), 'YouTube uploader must clean up staged thumbnail in finally');

    // YouTube uploader must fail closed on invalid explicit schedule before opening Chrome
    let ytInvalidSchedOpenedTab = false;
    await assert.rejects(
      () => ytUploader.runUpload(
        { video: dummyVid, title: 'Bad Schedule', schedule: 'not-a-valid-schedule', visibility: 'public' },
        {
          verifyIsolation: async () => ({ ok: true }),
          openTab: async () => {
            ytInvalidSchedOpenedTab = true;
            return { webSocketDebuggerUrl: 'ws://127.0.0.1:9224/fake' };
          }
        }
      ),
      /Invalid YouTube schedule format/i,
      'YouTube uploader must fail closed on invalid explicit schedule'
    );
    assert.strictEqual(ytInvalidSchedOpenedTab, false, 'YouTube uploader must reject invalid schedule before opening Chrome');

    // If thumbnail DOM.setFileInputFiles fails and the upload fails before completion, staged thumbnail must still be cleaned up
    const thumbFailRemoved = [];
    const ytThumbFailClient = {
      ready: Promise.resolve(),
      enableDialogHandling: async () => {},
      dismissModals: async () => [],
      captureDiagnosticScreenshot: async () => null,
      close: () => {},
      send: async (method, params) => {
        if (method === 'Runtime.evaluate') return { result: { objectId: '1' } };
        if (method === 'DOM.requestNode') return { nodeId: 11 };
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelector') return { nodeId: 22 };
        if (method === 'DOM.setFileInputFiles' && params.nodeId === 22) {
          throw new Error('Simulated thumbnail setFileInputFiles failure');
        }
        return {};
      },
      eval: async (expr) => {
        if (expr.includes('accounts.google.com')) return true;
        if (expr === 'window.location.href') return 'https://studio.youtube.com/channel/test';
        if (expr.includes('#create-icon') || expr.includes('text-item-0')) return 'clicked';
        if (expr.includes('fillPolymerBox')) return { actualTitle: 'Thumb Fail', actualDesc: '' };
        if (expr.includes('ytcp-video-title') && expr.includes('ytcp-video-description')) {
          return { title: 'Thumb Fail', desc: '' };
        }
        if (expr.includes('readUploadStateInDom')) {
          return { footer: 'Daily upload limit reached', panels: [], quotaExceeded: true };
        }
        if (expr.includes('next-button')) return 'next';
        if (expr.includes('tp-yt-paper-radio-button[name=')) return true;
        return null;
      }
    };
    await assert.rejects(
      () => ytUploader.runUpload(
        { video: dummyVid, thumbnail: dummyThumb, title: 'Thumb Fail', visibility: 'unlisted' },
        {
          verifyIsolation: async () => ({ ok: true }),
          openTab: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/fake' }),
          createClient: () => ytThumbFailClient,
          sleep: async () => {},
          stageUpload: (p) => ({ winPath: `C:\\Staged\\${path.basename(p)}`, stagedPath: `${p}.staged` }),
          removeStagedUpload: (stagedPath, sourcePath) => {
            thumbFailRemoved.push({ stagedPath, sourcePath });
            return true;
          }
        }
      ),
      /Daily upload limit reached/i
    );
    assert.ok(
      thumbFailRemoved.some(c => c.sourcePath === dummyThumb),
      'Staged thumbnail must be cleaned up when DOM.setFileInputFiles fails before upload completion'
    );
    assert.strictEqual(
      thumbFailRemoved.some(c => c.sourcePath === dummyVid),
      false,
      'Staged video handed to Chrome must be preserved when upload did not complete'
    );

    // 6b. Facebook object parseScheduleTime + short captions + dead code removal
    const fbSchedDmy = fbUploader.parseScheduleTime({ date: '25/12/2026', time: '09:30' });
    assert.deepStrictEqual(fbSchedDmy, {
      date: '25/12/2026',
      time: '09:30',
      hour: '09',
      min: '30',
      day: '25',
      month: '12',
      year: '2026'
    });
    const fbSchedIso = fbUploader.parseScheduleTime({ date: '2026-12-05', time: '8:05' });
    assert.deepStrictEqual(fbSchedIso, {
      date: '05/12/2026',
      time: '08:05',
      hour: '08',
      min: '05',
      day: '05',
      month: '12',
      year: '2026'
    });
    assert.strictEqual(fbUploader.parseScheduleTime({ date: 'invalid-date', time: '09:30' }), null);

    // Short Reel caption (e.g. "Hi!" = 3 chars) must succeed in uploadReel
    const fbClient = new EventEmitter();
    fbClient.ready = Promise.resolve();
    fbClient.enableDialogHandling = async () => {};
    fbClient.dismissModals = async () => [];
    fbClient.captureDiagnosticScreenshot = async () => null;
    fbClient.captureScreenshot = async () => null;
    fbClient.close = () => {};
    fbClient.send = async (method, params = {}) => {
      if (method === 'Runtime.evaluate' && params.userGesture) {
        fbClient.emit('Page.fileChooserOpened', { backendNodeId: 99 });
      }
      return {};
    };
    fbClient.evaluate = async (expr) => {
      if (expr === 'window.location.href') return 'https://business.facebook.com/latest/reels_composer';
      if (expr.includes("t === 'Tạo thước phim'")) return true;
      if (expr.includes("!url.includes('/login')")) return true;
      if (expr.includes("includes('Thêm video')")) return true;
      if (expr.includes('has100Pct')) return { has100Pct: true, isNextEnabled: true };
      if (expr.includes('r.x + 20')) return { x: 100, y: 100 };
      if (expr.includes('Chi tiết về thước phim')) return { x: 10, y: 10 };
      if (expr.includes('editor ? (editor.innerText')) return 'Hi!';
      if (expr.includes("t === 'Tiếp' || t === 'Next'")) return true;
      if (expr.includes("action: 'PUBLISH'")) return { clicked: true, action: 'PUBLISH', text: 'Publish' };
      if (expr.includes('hasCompletionModalText')) return { closed: true, text: 'Done' };
      if (expr.includes('hasSuccessToast')) return { hasSuccessToast: true, toast: 'reel published', closedComposer: true };
      return null;
    };
    const fbShortRes = await fbUploader.uploadReel(
      { videoPath: dummyVid, caption: 'Hi!' },
      {
        verifyIsolation: async () => ({ ok: true }),
        openTab: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/fb' }),
        createClient: () => fbClient,
        sleep: async () => {},
        jev: { screenPrompt: () => ({ safe: true }) },
        stageUpload: (p) => ({ winPath: p, stagedPath: null })
      }
    );
    assert.strictEqual(fbShortRes.confirmed, true, 'Short 3-char Facebook Reel caption must succeed');

    // Invalid explicit Facebook schedule must fail closed before touching Chrome (never fall back to Publish)
    let fbInvalidSchedOpenedTab = false;
    await assert.rejects(
      () => fbUploader.uploadReel(
        { videoPath: dummyVid, caption: 'Scheduled Reel', schedule: { date: '2026-02-30', time: '09:30' } },
        {
          verifyIsolation: async () => ({ ok: true }),
          openTab: async () => {
            fbInvalidSchedOpenedTab = true;
            return { webSocketDebuggerUrl: 'ws://127.0.0.1:9224/fb' };
          },
          jev: { screenPrompt: () => ({ safe: true }) }
        }
      ),
      /Invalid Facebook schedule format/i,
      'Facebook uploader must fail closed on invalid calendar object schedule'
    );
    assert.strictEqual(fbInvalidSchedOpenedTab, false, 'Facebook uploader must reject invalid schedule before opening Chrome');

    // 6c. TikTok ISO & DMY schedule parsing + fail-closed invalid schedule
    assert.deepStrictEqual(
      ttUploader.parseTikTokScheduleTime('2026-12-25 18:30'),
      { day: 25, month: 12, year: 2026, hour: '18', minute: '30' }
    );
    assert.deepStrictEqual(
      ttUploader.parseTikTokScheduleTime('25/12/2026 07:15'),
      { day: 25, month: 12, year: 2026, hour: '07', minute: '15' }
    );
    assert.strictEqual(ttUploader.parseTikTokScheduleTime('not-a-valid-schedule'), null);
    assert.strictEqual(ttUploader.parseTikTokScheduleTime('2026-13-40 25:99'), null);

    // Invalid scheduleTime in uploadSingleShortToTikTok must fail closed without clicking Post/Schedule
    let clickedScheduleOrPost = false;
    const fakeTtCdp = {
      enableDialogHandling: async () => {},
      send: async (method) => {
        if (method === 'Runtime.evaluate') return { result: { objectId: '1' } };
        if (method === 'DOM.requestNode') return { nodeId: 5 };
        return {};
      },
      evaluate: async (expr) => {
        if (expr.includes('postSchedule') || expr.includes('data-e2e="post_video_button"')) {
          clickedScheduleOrPost = true;
        }
        if (expr.includes('Uploaded') || expr.includes('DraftEditor')) return true;
        if (expr.includes('/4000')) return '10/4000';
        return null;
      },
      captureDiagnosticScreenshot: async () => null,
      close: async () => {}
    };
    await assert.rejects(
      () => ttUploader.uploadSingleShortToTikTok({
        videoPath: dummyVid,
        caption: 'Test short',
        scheduleTime: 'invalid-schedule-value'
      }, {
        verifyIsolation: async () => ({ ok: true }),
        getClient: async () => fakeTtCdp,
        sleep: async () => {},
        stageUpload: (p) => ({ winPath: p, stagedPath: null })
      }),
      /Invalid TikTok scheduleTime format/i,
      'TikTok uploader must fail closed on unparseable scheduleTime'
    );
    assert.strictEqual(clickedScheduleOrPost, false, 'Must not click Schedule or Post when scheduleTime is invalid');
    console.log('  [PASS] YouTube, Facebook, and TikTok uploader reliability fixes verified.\n');

    // -------------------------------------------------------------------------
    // Test 7: TTS batch fail-closed + videogen subs .wav support + Python timeout/device (F-18, F-21, F-27, F-29)
    // -------------------------------------------------------------------------
    console.log('Test 7: TTS batch fail-closed, videogen subs .wav lookup & Python engine checks...');
    const ttsTestSb = {
      project: { id: `tts_failclosed_${process.pid}` },
      shots: [
        { id: 'shot_01', dialogue: 'First line' },
        { id: 'shot_02', dialogue: 'Second line' }
      ]
    };
    const ttsFailDir = path.join(config.AUDIO_DIR, ttsTestSb.project.id);
    try {
      await assert.rejects(
        () => tts.generateAllVoicesVieNeu(ttsTestSb, null, null, {
          execFn: () => { /* exits 0 without writing outputs */ }
        }),
        /without valid audio/i,
        'generateAllVoicesVieNeu must fail closed when batch writes no audio'
      );
      await assert.rejects(
        () => tts.generateAllVoicesF5(ttsTestSb, null, null, {
          execFn: () => { /* exits 0 without writing outputs */ }
        }),
        /Sinh voice thất bại|Expected audio file missing/i,
        'generateAllVoicesF5 must fail closed when batch and fallback write no audio'
      );
    } finally {
      try { fs.rmSync(ttsFailDir, { recursive: true, force: true }); } catch {}
    }

    // Verify videogen subs resolves .wav voice files
    const wavSubEp = `subs_wav_test_${process.pid}`;
    const wavAudioDir = path.join(config.AUDIO_DIR, wavSubEp);
    const wavSbPath = path.join(tmpRoot, `${wavSubEp}.json`);
    const rootAss = path.join(config.RENDERS_DIR, 'subtitles.ass');
    const rootSrt = path.join(config.RENDERS_DIR, 'subtitles.srt');
    const prevRootAss = fs.existsSync(rootAss) ? fs.readFileSync(rootAss) : null;
    const prevRootSrt = fs.existsSync(rootSrt) ? fs.readFileSync(rootSrt) : null;
    try {
      fs.mkdirSync(wavAudioDir, { recursive: true });
      createSyntheticAudio(path.join(wavAudioDir, 'voice_shot_01.wav'), 2.0, 440);
      fs.writeFileSync(wavSbPath, JSON.stringify({
        project: { id: wavSubEp, title: 'WAV Subs Test' },
        shots: [{ id: 'shot_01', duration: 5.0, dialogue: 'Voice from WAV file.' }]
      }), 'utf8');
      execFileSync(process.execPath, [path.join(config.PROJECT_DIR, 'videogen'), 'subs', wavSbPath], {
        encoding: 'utf8',
        stdio: 'pipe'
      });
      const generatedAss = fs.readFileSync(rootAss, 'utf8');
      // With 2.0s audio + 0.3s delay + 0.3s tail = 2.60s (whereas missing audio would run to 4.90s)
      assert.ok(generatedAss.includes('0:00:02.60'), `videogen subs must measure .wav duration (~2.60s end), got:\n${generatedAss}`);
    } finally {
      try { fs.rmSync(wavAudioDir, { recursive: true, force: true }); } catch {}
      if (prevRootAss !== null) fs.writeFileSync(rootAss, prevRootAss);
      else if (fs.existsSync(rootAss)) fs.unlinkSync(rootAss);
      if (prevRootSrt !== null) fs.writeFileSync(rootSrt, prevRootSrt);
      else if (fs.existsSync(rootSrt)) fs.unlinkSync(rootSrt);
    }

    // Verify tts.handleObstacles logs parsed.action (never undefined) and dispatches Escape
    const obstacleWarnings = [];
    const sentCdpMethods = [];
    const origWarn = console.warn;
    try {
      console.warn = (...args) => obstacleWarnings.push(args.join(' '));
      const fakeObsCdp = {
        evaluate: async (expr) => (expr.includes('querySelector(\'[role="dialog"]') ? { text: 'Upgrade now modal' } : null),
        send: async (method, params) => { sentCdpMethods.push({ method, params }); return {}; }
      };
      await tts.handleObstacles(fakeObsCdp, {
        obstacle: () => ({ has_obstacle: true, obstacle_type: 'upgrade_modal', action: 'press_escape' })
      });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(
      obstacleWarnings.some(w => w.includes('upgrade_modal (press_escape)') && !w.includes('(undefined)')),
      `handleObstacles must log parsed.action, got: ${JSON.stringify(obstacleWarnings)}`
    );
    assert.ok(
      sentCdpMethods.some(m => m.method === 'Input.dispatchKeyEvent' && m.params.key === 'Escape'),
      'handleObstacles must dispatch Escape key when obstacle is detected'
    );

    // Verify Python TTS engines enforce explicit subprocess.run timeouts and log resolved device at runtime
    const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
    const pyHarnessDir = path.join(tmpRoot, 'py_tts_harness');
    fs.mkdirSync(pyHarnessDir, { recursive: true });
    const fakeRefWav = path.join(pyHarnessDir, 'ref.wav');
    fs.writeFileSync(fakeRefWav, Buffer.alloc(64));
    const fakeMzFfmpeg = path.join(pyHarnessDir, 'ffmpeg');
    fs.writeFileSync(fakeMzFfmpeg, Buffer.from('MZfakewinffmpeg'));
    const pyHarnessScript = `
import importlib.util, io, json, os, shutil, subprocess, sys, types
from contextlib import redirect_stdout
from pathlib import Path

vieneu_path, f5_path, ref_wav, out_dir, fake_mz_ffmpeg = sys.argv[1:6]

class FakeArray(list):
    def copy(self): return FakeArray(self)
    def __getitem__(self, idx):
        res = super().__getitem__(idx)
        return FakeArray(res) if isinstance(idx, slice) else res
    def __setitem__(self, idx, val):
        if isinstance(idx, slice):
            super().__setitem__(idx, list(val))
        else:
            super().__setitem__(idx, val)
    def __mul__(self, other):
        if isinstance(other, (list, FakeArray)):
            return FakeArray([a * b for a, b in zip(self, other)])
        return FakeArray([a * other for a in self])
    __imul__ = __mul__

np_mod = types.ModuleType("numpy")
np_mod.abs = lambda arr: FakeArray([abs(x) for x in arr])
np_mod.max = lambda arr: max(arr) if len(arr) else 0.0
np_mod.linspace = lambda a, b, n: FakeArray([a + (b - a) * i / max(1, n - 1) for i in range(n)])
np_mod.pad = lambda arr, pad_width, mode="constant": FakeArray(list(arr) + [0.0] * pad_width[1])
sys.modules["numpy"] = np_mod

sf_mod = types.ModuleType("soundfile")
sf_mod.write = lambda p, data, sr: Path(p).write_bytes(b"RIFF" + b"0" * 64)
sys.modules["soundfile"] = sf_mod

torch_mod = types.ModuleType("torch")
torch_mod.cuda = types.SimpleNamespace(is_available=lambda: False)
sys.modules["torch"] = torch_mod

class FakeVieneu:
    def __init__(self, **kwargs): self.kwargs = kwargs
    def infer(self, **kwargs): return [0.1] * 4800
    def save(self, audio, out_path): Path(out_path).write_bytes(b"RIFF" + b"0" * 64)

vieneu_pkg = types.ModuleType("vieneu")
vieneu_pkg.Vieneu = FakeVieneu
sys.modules["vieneu"] = vieneu_pkg

class FakeF5TTS:
    def __init__(self, device=None): self.device = device
    def infer(self, **kwargs): return FakeArray([0.5] * 2400), 24000, None

f5_pkg = types.ModuleType("f5_tts")
f5_api = types.ModuleType("f5_tts.api")
f5_api.F5TTS = FakeF5TTS
f5_pkg.api = f5_api
sys.modules["f5_tts"] = f5_pkg
sys.modules["f5_tts.api"] = f5_api

calls = []
def spy_run(cmd, *args, **kwargs):
    calls.append({"cmd": list(cmd), "timeout": kwargs.get("timeout")})
    if cmd and cmd[0] == "ffmpeg":
        Path(cmd[-1]).write_bytes(b"ID3" + b"0" * 64)
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")
    if cmd and cmd[0] == "wslpath":
        return types.SimpleNamespace(returncode=0, stdout="C:\\\\mock\\\\file", stderr="")
    return types.SimpleNamespace(returncode=0, stdout="", stderr="")

subprocess.run = spy_run

def load_mod(name, path_str):
    spec = importlib.util.spec_from_file_location(name, path_str)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

orig_which = shutil.which
orig_platform = sys.platform
shutil.which = lambda bin_name: fake_mz_ffmpeg if bin_name == "ffmpeg" else ("/usr/bin/wslpath" if bin_name == "wslpath" else orig_which(bin_name))

v_mod = load_mod("vieneu_engine_test", vieneu_path)
f_mod = load_mod("f5_engine_test", f5_path)
try:
    sys.platform = "linux"
    v_mod._FFMPEG_ELF = False
    v_mod.to_win_path(Path(ref_wav))
    f_mod._FFMPEG_ELF = False
    f_mod.to_win_path(Path(ref_wav))
finally:
    sys.platform = orig_platform
    shutil.which = orig_which
v_mod._FFMPEG_ELF = True
f_mod._FFMPEG_ELF = True

v_out = os.path.join(out_dir, "v_out.mp3")
sys.argv = ["vieneu_engine.py", "--text", "Hello.", "--output", v_out]
buf_v = io.StringIO()
with redirect_stdout(buf_v):
    v_mod.main()

f_out = os.path.join(out_dir, "f_out.mp3")
sys.argv = ["f5_engine.py", "--text", "Hello.", "--output", f_out, "--ref-audio", ref_wav]
buf_f = io.StringIO()
with redirect_stdout(buf_f):
    f_mod.main()

print(json.dumps({
    "calls": calls,
    "f5_stdout": buf_f.getvalue(),
    "v_exists": os.path.exists(v_out),
    "f_exists": os.path.exists(f_out)
}))
`;
    const pyHarnessRaw = execFileSync(
      pythonBin,
      ['-c', pyHarnessScript,
        path.join(config.PROJECT_DIR, 'engine', 'vieneu_engine.py'),
        path.join(config.PROJECT_DIR, 'engine', 'f5_engine.py'),
        fakeRefWav,
        pyHarnessDir,
        fakeMzFfmpeg
      ],
      { encoding: 'utf8', env: { ...process.env, VIDEOGEN_FFMPEG_TIMEOUT_SEC: '42' } }
    ).trim();
    const pyHarness = JSON.parse(pyHarnessRaw.split(/\r?\n/).pop());
    assert.strictEqual(pyHarness.v_exists, true, 'vieneu_engine.py harness must produce output mp3');
    assert.strictEqual(pyHarness.f_exists, true, 'f5_engine.py harness must produce output mp3');
    const ffmpegCalls = pyHarness.calls.filter(c => c.cmd[0] === 'ffmpeg');
    const wslpathCalls = pyHarness.calls.filter(c => c.cmd[0] === 'wslpath');
    assert.strictEqual(ffmpegCalls.length, 2, `Expected 2 ffmpeg subprocess.run calls, got ${ffmpegCalls.length}`);
    assert.ok(ffmpegCalls.every(c => c.timeout === 42), `All ffmpeg calls must pass configured timeout=42, got: ${JSON.stringify(ffmpegCalls)}`);
    assert.strictEqual(wslpathCalls.length, 2, `Expected 2 wslpath subprocess.run calls, got ${wslpathCalls.length}`);
    assert.ok(wslpathCalls.every(c => c.timeout === 10), `All wslpath calls must pass timeout=10, got: ${JSON.stringify(wslpathCalls)}`);
    assert.ok(pyHarness.f5_stdout.includes('Initializing engine on CPU'), `f5_engine.py must log resolved CPU device, got: ${pyHarness.f5_stdout}`);
    assert.ok(!pyHarness.f5_stdout.includes('CUDA'), `f5_engine.py must not log hardcoded CUDA on CPU, got: ${pyHarness.f5_stdout}`);
    console.log('  [PASS] TTS fail-closed, .wav subs lookup, obstacle action, and Python engine timeouts/logging verified.\n');

    // -------------------------------------------------------------------------
    // Test 8: podcast_clipper.js $& / $$ / $1 escaping & Windows shim, previz.js decoupling, config.js lazy import & dead imports
    // -------------------------------------------------------------------------
    console.log('Test 8: podcast_clipper $& escaping, previz decoupling, config lazy import & dead-code cleanup...');
    const specialWord = 'Price $& $$ $1';
    const assHl = podcastClipper.applyAssHighlights(`Check ${specialWord} now`, [{ word: specialWord, color: '#FFCC00' }]);
    assert.ok(assHl.includes(specialWord), `ASS highlight must preserve $& / $$ / $1 literally, got: ${assHl}`);
    assert.ok(!assHl.includes('Check Check'), 'ASS highlight must not expand $& replacement token');

    const htmlOut = podcastClipper.buildHyperFramesHtml({
      project_id: 'dollar_test',
      duration: 5,
      subtitles: [{
        start: 0,
        end: 3,
        lines: [`Check ${specialWord} now`],
        highlights: [{ word: specialWord, color: '#FFCC00' }]
      }],
      scenes: []
    });
    assert.ok(
      htmlOut.includes('<span class="hl" style="color:#FFCC00">Price $&amp; $$ $1</span>'),
      'HTML highlight must preserve HTML-escaped $& / $$ / $1 literally without JS replacement-token corruption'
    );

    assert.strictEqual(typeof podcastClipper.resolveNpxCommand, 'function', 'podcast_clipper must export resolveNpxCommand');
    const resolvedPosixNpx = podcastClipper.resolveNpxCommand({ platform: 'linux' });
    assert.deepStrictEqual(resolvedPosixNpx, { bin: 'npx', prefixArgs: [] });

    // previz.js must not load Chrome-CDP-heavy engine/flow.js at runtime (F-22)
    const previzGraphOut = execFileSync(process.execPath, ['-e', `
      require(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'previz.js'))});
      const flowPath = require.resolve(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'flow.js'))});
      console.log(JSON.stringify({ flowLoaded: Boolean(require.cache[flowPath]) }));
    `], { encoding: 'utf8' }).trim();
    assert.strictEqual(JSON.parse(previzGraphOut).flowLoaded, false, 'Requiring engine/previz must not load engine/flow into require.cache');

    // config.js must not spawn powershell.exe / ip / which on module import (F-20)
    const lazyProbeScript = `
      const cp = require('child_process');
      const spawned = [];
      const origExec = cp.execFileSync;
      cp.execFileSync = function(cmd, args, opts) {
        spawned.push(cmd);
        return origExec.call(this, cmd, args, opts);
      };
      const cfg = require(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'config.js'))});
      void cfg.PROJECT_DIR;
      void cfg.sanitizeIdentifier('hello');
      console.log(JSON.stringify({ spawned }));
    `;
    const lazyOut = execFileSync(process.execPath, ['-e', lazyProbeScript], { encoding: 'utf8' }).trim();
    const lazyData = JSON.parse(lazyOut.split(/\r?\n/).pop());
    assert.deepStrictEqual(lazyData.spawned, [], `config.js import must not spawn subprocesses, spawned: ${lazyData.spawned.join(', ')}`);

    // config.toWinPath must not cache non-existent files and must invalidate temp copies on create/overwrite/delete
    const realTmpRoot = fs.realpathSync(tmpRoot);
    const winTempDir = path.join(realTmpRoot, 'win_temp_fallback');
    fs.mkdirSync(winTempDir, { recursive: true });
    const stagedTarget = path.join(realTmpRoot, 'deferred_output.mp4');
    const winPathCacheProbe = execFileSync(process.execPath, ['-e', `
      const fs = require('fs');
      const cfg = require(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'config.js'))});
      const target = ${JSON.stringify(stagedTarget)};
      const winTemp = ${JSON.stringify(winTempDir)};

      const beforeCreate = cfg.toWinPath(target, { forceWin: true, winTempDir: winTemp });
      fs.writeFileSync(target, 'first-version');
      const afterCreate = cfg.toWinPath(target, { forceWin: true, winTempDir: winTemp });
      const firstContent = fs.existsSync(afterCreate) ? fs.readFileSync(afterCreate, 'utf8') : null;

      fs.writeFileSync(target, 'second-version-updated');
      const afterOverwrite = cfg.toWinPath(target, { forceWin: true, winTempDir: winTemp });
      const secondContent = fs.existsSync(afterOverwrite) ? fs.readFileSync(afterOverwrite, 'utf8') : null;
      const firstRemovedAfterOverwrite = afterCreate !== afterOverwrite && !fs.existsSync(afterCreate);

      fs.unlinkSync(target);
      const afterDelete = cfg.toWinPath(target, { forceWin: true, winTempDir: winTemp });
      const secondRemovedAfterDelete = !fs.existsSync(afterOverwrite);

      console.log(JSON.stringify({
        beforeCreate,
        afterCreate,
        firstContent,
        afterOverwrite,
        secondContent,
        firstRemovedAfterOverwrite,
        afterDelete,
        secondRemovedAfterDelete
      }));
    `], {
      encoding: 'utf8',
      env: { ...process.env, WSL_DISTRO_NAME: 'TestWSL', PATH: '' }
    }).trim();
    const wpRes = JSON.parse(winPathCacheProbe.split(/\r?\n/).pop());
    const expectedDirectTarget = process.platform === 'win32'
      ? path.win32.normalize(stagedTarget)
      : stagedTarget;
    assert.strictEqual(wpRes.beforeCreate, expectedDirectTarget, 'Non-existent path should resolve directly before file exists');
    assert.strictEqual(wpRes.firstContent, 'first-version');
    assert.strictEqual(wpRes.secondContent, 'second-version-updated');
    assert.strictEqual(wpRes.afterDelete, expectedDirectTarget, 'Deleted file must resolve cleanly');
    if (process.platform === 'linux') {
      assert.ok(wpRes.afterCreate.startsWith(winTempDir), `Created file must bypass stale non-existent cache and stage to winTempDir, got: ${wpRes.afterCreate}`);
      assert.ok(wpRes.afterOverwrite.startsWith(winTempDir) && wpRes.afterOverwrite !== wpRes.afterCreate, 'Overwritten file must invalidate winPathCache');
      assert.strictEqual(wpRes.firstRemovedAfterOverwrite, true, 'Old temp copy must be unlinked on overwrite invalidation');
      assert.strictEqual(wpRes.secondRemovedAfterDelete, true, 'Temp copy must be unlinked when source file is deleted');
    } else {
      assert.strictEqual(wpRes.afterCreate, expectedDirectTarget, 'Non-Linux platform should resolve created file directly');
      assert.strictEqual(wpRes.afterOverwrite, expectedDirectTarget, 'Non-Linux platform should resolve overwritten file directly');
    }

    // youtube.uploadVideo() must work with its default jev import when deps.jev is omitted
    const ytWrapperRes = await youtube.uploadVideo(
      {
        videoPath: dummyVid,
        title: 'Default Jev Wrapper Test',
        description: 'Testing default jev import path',
        visibility: 'unlisted'
      },
      {
        fork: () => {
          const fakeChild = new EventEmitter();
          fakeChild.stdout = new EventEmitter();
          fakeChild.kill = () => {};
          setImmediate(() => {
            fakeChild.stdout.emit('data', Buffer.from('{"success":true,"video_id":"defaultJev1"}\n'));
            fakeChild.emit('exit', 0);
          });
          return fakeChild;
        }
      }
    );
    assert.deepStrictEqual(ytWrapperRes, { success: true, video_id: 'defaultJev1' });
    console.log('  [PASS] podcast_clipper escaping, previz decoupling, config cache/lazy import & youtube wrapper verified.\n');

    console.log('=== ALL SUBTITLES & RELIABILITY TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

runAllTests().catch(err => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});

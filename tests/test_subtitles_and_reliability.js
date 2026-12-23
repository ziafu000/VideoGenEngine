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
    const subSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'subtitles.js'), 'utf8');
    assert.ok(!subSrc.includes("require('./config')"), 'subtitles.js must not have unused config import (F-24)');
    assert.ok(!subSrc.includes(".replace(/\\\\N/g, '\\\\N')"), 'subtitles.js must not contain no-op \\N replace (F-26)');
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
    const shortsSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'shorts.js'), 'utf8');
    assert.ok(!shortsSrc.includes('XEM TRỌN BỘ'), 'shorts.js source must contain zero hardcoded Vietnamese CTA defaults');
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
    const cdpSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'cdp.js'), 'utf8');
    assert.ok(!cdpSrc.includes("require('http')"), 'cdp.js must not keep unused http import (F-24)');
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

    const fbSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'facebook_uploader.js'), 'utf8');
    assert.ok(!fbSrc.includes('FALLBACK_REELS_URL'), 'Dead FALLBACK_REELS_URL must be removed (F-25)');
    assert.ok(!fbSrc.includes('setSpinboxValue'), 'Dead setSpinboxValue must be removed (F-25)');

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

    // Verify Python TTS engines enforce explicit timeout= on every subprocess.run and dynamic device log
    const vieneuPy = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'vieneu_engine.py'), 'utf8');
    const f5Py = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'f5_engine.py'), 'utf8');
    for (const [name, src] of [['vieneu_engine.py', vieneuPy], ['f5_engine.py', f5Py]]) {
      const runs = src.match(/subprocess\.run\([\s\S]*?\)/g) || [];
      assert.ok(runs.length >= 2, `${name} should contain subprocess.run calls`);
      for (const call of runs) {
        assert.ok(call.includes('timeout='), `${name} subprocess.run call missing explicit timeout=: ${call}`);
      }
    }
    assert.ok(!f5Py.includes('Initializing engine on CUDA'), 'f5_engine.py must not hardcode CUDA in init log (F-29)');
    assert.ok(f5Py.includes('resolved_device.upper()'), 'f5_engine.py must log actual resolved device');

    const ttsSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'tts.js'), 'utf8');
    assert.ok(!ttsSrc.includes('parsed.suggested_action'), 'tts.js must use parsed.action instead of undefined parsed.suggested_action (F-27)');
    console.log('  [PASS] TTS fail-closed, .wav subs lookup, and Python engine timeouts/logging verified.\n');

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

    // previz.js must not import flow.js (F-22)
    const previzSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'previz.js'), 'utf8');
    assert.ok(!previzSrc.includes("require('./flow')"), 'previz.js must not import Chrome-CDP-heavy engine/flow.js (F-22)');
    assert.ok(previzSrc.includes("require('./providers/helpers')"), 'previz.js must import provider-neutral engine/providers/helpers.js');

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

    // Dead imports & doc nit checks (F-24, F-31)
    const ytSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'youtube.js'), 'utf8');
    const fbWrapSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'facebook.js'), 'utf8');
    const flowSrc = fs.readFileSync(path.join(config.PROJECT_DIR, 'engine', 'flow.js'), 'utf8');
    assert.ok(!ytSrc.includes("require('./config')"), 'youtube.js must not keep unused config import (F-24)');
    assert.ok(!fbWrapSrc.includes("require('./config')") && !fbWrapSrc.includes("require('./jev')"), 'facebook.js must not keep unused imports (F-24)');
    assert.ok(!flowSrc.includes('WORKFLOW.md §8.10'), 'flow.js must cite WORKFLOW.md §8.1 instead of §8.10 (F-31)');
    assert.ok(flowSrc.includes('WORKFLOW.md §8.1'), 'flow.js must cite WORKFLOW.md §8.1');
    console.log('  [PASS] podcast_clipper escaping, previz decoupling, config lazy import & dead-code cleanup verified.\n');

    console.log('=== ALL SUBTITLES & RELIABILITY TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

runAllTests().catch(err => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});

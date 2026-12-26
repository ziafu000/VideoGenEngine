/**
 * Wave 3 Headless Orchestration, Provider Decoupling, Selective Bridge Tabs,
 * Fail-Closed Default (VG-Q4) & TikTok Publication Accounting Test Suite.
 *
 * Completely offline, synthetic fixtures only, zero Chrome CDP required.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const bridge = require('../engine/bridge');
const cdp = require('../engine/cdp');
const flow = require('../engine/flow');
const tts = require('../engine/tts');
const compositor = require('../engine/compositor');
const providers = require('../engine/providers');
const helpers = require('../engine/providers/helpers');
const googleFlowProvider = require('../engine/providers/google_flow');
const gatewayProvider = require('../engine/providers/gateway');
const pipelineLoop = require('../engine/pipeline_loop');
const youtube = require('../engine/youtube');
const facebook = require('../engine/facebook');
const tiktok = require('../engine/tiktok_uploader');

console.log('=== RUNNING HEADLESS ORCHESTRATION & FAIL-CLOSED TEST SUITE ===\n');

function makeSolidPng(r, g, b, width = 32, height = 32) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = (r + x) & 0xff;
      row[2 + x * 3] = (g + y) & 0xff;
      row[3 + x * 3] = b & 0xff;
    }
    rows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rows));
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function createSyntheticMp4(outPath, color = 'navy', freq = 440) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=24:d=1.0`,
    '-f', 'lavfi', '-i', `sine=f=${freq}:d=1.0`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
}

function createSyntheticAudio(outPath, freq = 440, duration = 1.0) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const ext = path.extname(outPath).toLowerCase();
  const codecArgs = ext === '.mp3' ? ['-c:a', 'libmp3lame'] : ['-c:a', 'pcm_s16le'];
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `sine=f=${freq}:sample_rate=44100:d=${duration}`,
    ...codecArgs,
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-headless-test-'));
  const cleanupPaths = [];
  const origWinDownloads = config.WIN_DOWNLOADS_DIR;
  config.WIN_DOWNLOADS_DIR = null;
  const manifestPath = path.join(config.OUTPUT_DIR, 'publication_manifest.json');
  const prevManifestRaw = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;

  try {
    // =========================================================================
    // Test 1: Provider-neutral helpers extraction & flow.js backward re-exports
    // =========================================================================
    console.log('Test 1: Provider-neutral helpers extraction & registry decoupling...');
    const exportedHelperNames = [
      'normalizeIngredientSpec',
      'resolveShotIngredients',
      'computeIngredientFingerprint',
      'computeShotContentHash',
      'verifyVideoFileWithFfprobe',
      'shouldSkipCachedVideo',
      'isFatalProviderError'
    ];
    for (const fnName of exportedHelperNames) {
      assert.strictEqual(typeof helpers[fnName], 'function', `helpers.${fnName} must be exported`);
      assert.strictEqual(flow[fnName], helpers[fnName], `flow.${fnName} must re-export helpers.${fnName}`);
    }

    // Behavioral decoupling test: providers.renderStoryboard with a headless provider
    // must handle rendering, content-hash cache hits, and fatal error classification
    // without invoking engine/flow.js functions.
    const origFlowGetClient = flow.getFlowClient;
    const origFlowClassifyErr = flow.classifyFlowShotError;
    const origFlowHash = flow.computeShotContentHash;
    const origFlowSkipCache = flow.shouldSkipCachedVideo;
    let mockRenderCalls = 0;
    providers.registerProvider({
      id: 'decoupled-headless',
      name: 'Decoupled Headless Test Provider',
      requiresBridge: false,
      bridgeTabs: [],
      capabilities: { image: true, video: true },
      async generateVideo({ outputPath, prompt }) {
        mockRenderCalls++;
        if (prompt.includes('TRIGGER_FATAL')) {
          const err = new Error('Gateway HTTP 401 Unauthorized');
          err.statusCode = 401;
          throw err;
        }
        createSyntheticMp4(outputPath, 'darkblue', 330 + mockRenderCalls * 50);
        return { path: outputPath };
      }
    });
    try {
      flow.getFlowClient = () => { throw new Error('flow.getFlowClient must not be called for headless provider'); };
      flow.classifyFlowShotError = () => { throw new Error('flow.classifyFlowShotError must not be called for headless provider'); };
      flow.computeShotContentHash = () => { throw new Error('flow.computeShotContentHash must not be called by providers/index.js'); };
      flow.shouldSkipCachedVideo = () => { throw new Error('flow.shouldSkipCachedVideo must not be called by providers/index.js'); };

      const decoupledRendersDir = path.join(tmpDir, 'decoupled_renders');
      const decoupledSb = {
        project_name: 'decoupled_ep',
        provider: 'decoupled-headless',
        model: 'headless-v1',
        shots: [{ id: 'shot_01', flow_prompt: 'Headless synthetic clip' }]
      };
      const firstPass = await providers.renderStoryboard(decoupledSb, { rendersDir: decoupledRendersDir });
      assert.strictEqual(firstPass.failedCount, 0);
      assert.strictEqual(firstPass.results[0].status, 'rendered');
      assert.strictEqual(mockRenderCalls, 1);

      const secondPass = await providers.renderStoryboard(decoupledSb, { rendersDir: decoupledRendersDir });
      assert.strictEqual(secondPass.failedCount, 0);
      assert.strictEqual(secondPass.results[0].status, 'cached', 'Second pass must hit cache via helpers without calling flow.js');
      assert.strictEqual(mockRenderCalls, 1, 'Cached video must not re-invoke generateVideo');

      await assert.rejects(
        () => providers.renderStoryboard({
          project_name: 'decoupled_fatal_ep',
          provider: 'decoupled-headless',
          model: 'headless-v1',
          shots: [
            { id: 'shot_01', flow_prompt: 'TRIGGER_FATAL' },
            { id: 'shot_02', flow_prompt: 'Should never run after fatal error' }
          ]
        }, { rendersDir: decoupledRendersDir }),
        /401 Unauthorized/i,
        'Fatal provider error must abort renderStoryboard immediately without calling flow.classifyFlowShotError'
      );
      assert.strictEqual(mockRenderCalls, 2, 'Fatal error on shot_01 must prevent shot_02 from running');
    } finally {
      flow.getFlowClient = origFlowGetClient;
      flow.classifyFlowShotError = origFlowClassifyErr;
      flow.computeShotContentHash = origFlowHash;
      flow.shouldSkipCachedVideo = origFlowSkipCache;
      providers.unregisterProvider('decoupled-headless');
    }

    assert.strictEqual(helpers.isFatalProviderError(Object.assign(new Error('boom'), { fatal: true })), true);
    assert.strictEqual(helpers.isFatalProviderError(Object.assign(new Error('auth'), { statusCode: 401 })), true);
    assert.strictEqual(helpers.isFatalProviderError(new Error('[Provider Capability Error] unsupported')), true);
    assert.strictEqual(helpers.isFatalProviderError(new Error('[Provider Config Error] missing model')), true);
    assert.strictEqual(helpers.isFatalProviderError(new Error('VIDEOGEN_GATEWAY_URL not configured')), true);
    assert.strictEqual(helpers.isFatalProviderError(new Error('Gateway HTTP 403 Forbidden')), true);
    assert.strictEqual(helpers.isFatalProviderError(new Error('temporary network hiccup')), false);

    // Provider capability metadata
    assert.strictEqual(googleFlowProvider.requiresBridge, true);
    assert.deepStrictEqual(googleFlowProvider.bridgeTabs, ['flow']);
    assert.strictEqual(googleFlowProvider.postImageDelayMs, 3500);
    assert.strictEqual(typeof googleFlowProvider.isFatalError, 'function');
    assert.strictEqual(googleFlowProvider.isFatalError(new Error('Insufficient credits')), true);
    assert.strictEqual(googleFlowProvider.isFatalError(new Error('[Flow Preflight Error] missing trigger')), true);
    assert.strictEqual(googleFlowProvider.isFatalError(new Error('Timeout waiting for render')), false);

    assert.strictEqual(gatewayProvider.requiresBridge, false);
    assert.deepStrictEqual(gatewayProvider.bridgeTabs, []);

    // Custom provider metadata drives storyboardRequiresBridge & getRequiredBridgeTabs
    providers.registerProvider({
      id: 'custom-cdp-prov',
      name: 'Custom CDP Provider',
      requiresBridge: true,
      bridgeTabs: ['flow'],
      capabilities: { image: true, video: true }
    });
    providers.registerProvider({
      id: 'custom-headless-prov',
      name: 'Custom Headless Provider',
      requiresBridge: false,
      bridgeTabs: [],
      capabilities: { image: true, video: true }
    });
    try {
      const sbCustomCdp = { shots: [{ id: 's1', provider: 'custom-cdp-prov', flow_prompt: 'test' }] };
      const sbCustomHeadless = { shots: [{ id: 's1', provider: 'custom-headless-prov', flow_prompt: 'test' }] };
      assert.strictEqual(providers.storyboardRequiresBridge(sbCustomCdp), true);
      assert.deepStrictEqual(providers.getRequiredBridgeTabs(sbCustomCdp), ['flow']);
      assert.strictEqual(providers.storyboardRequiresBridge(sbCustomHeadless), false);
      assert.deepStrictEqual(providers.getRequiredBridgeTabs(sbCustomHeadless), []);
    } finally {
      providers.unregisterProvider('custom-cdp-prov');
      providers.unregisterProvider('custom-headless-prov');
    }
    console.log('  [PASS] Provider-neutral helpers, flow re-exports & provider bridge metadata verified.\n');

    // =========================================================================
    // Test 2: Selective tab opening in engine/bridge.js
    // =========================================================================
    console.log('Test 2: Selective tab opening in engine/bridge.js...');
    const origFetch = global.fetch;
    let openedUrls = [];
    let mockOpenPages = [];
    try {
      global.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.endsWith('/json/version')) {
          return { ok: true, status: 200, json: async () => ({ Browser: 'Chrome/Mock' }) };
        }
        if (u.endsWith('/json/list')) {
          return { ok: true, status: 200, json: async () => mockOpenPages };
        }
        if (u.includes('/json/new?')) {
          const targetUrl = u.slice(u.indexOf('/json/new?') + '/json/new?'.length);
          openedUrls.push(targetUrl);
          mockOpenPages = [...mockOpenPages, { id: `tab_${openedUrls.length}`, type: 'page', title: 'Mock', url: targetUrl }];
          return { ok: true, status: 200, json: async () => ({ id: `tab_${openedUrls.length}` }) };
        }
        throw new Error(`Unexpected fetch URL: ${u} (${opts.method || 'GET'})`);
      };

      // Case 2a: tabs: ['flow'] opens ONLY Flow, never ElevenLabs
      openedUrls = [];
      mockOpenPages = [];
      await bridge.ensureBridge({ tabs: ['flow'] });
      assert.strictEqual(openedUrls.length, 1, 'tabs=["flow"] must open exactly 1 tab');
      assert.ok(openedUrls[0].includes('flow.google.com'), 'Must open flow.google.com');
      assert.ok(!openedUrls.some(u => u.includes('elevenlabs.io')), 'Must NOT open elevenlabs.io');

      // Case 2b: Idempotency — Flow already open opens 0 new tabs
      openedUrls = [];
      await bridge.ensureBridge({ tabs: ['flow'] });
      assert.strictEqual(openedUrls.length, 0, 'Already-open Flow tab must not be reopened');

      // Case 2c: tabs: ['elevenlabs'] opens ONLY ElevenLabs
      openedUrls = [];
      mockOpenPages = [];
      await bridge.ensureBridge({ tabs: ['elevenlabs'] });
      assert.strictEqual(openedUrls.length, 1);
      assert.ok(openedUrls[0].includes('elevenlabs.io'));
      assert.ok(!openedUrls.some(u => u.includes('flow.google.com')));

      // Case 2d: tabs: [] opens NEITHER Flow nor ElevenLabs
      openedUrls = [];
      mockOpenPages = [];
      await bridge.ensureBridge({ tabs: [] });
      assert.strictEqual(openedUrls.length, 0, 'tabs=[] must open neither Flow nor ElevenLabs');

      // Case 2e: Omitted options defaults to ['flow', 'elevenlabs'] (backward compatible)
      openedUrls = [];
      mockOpenPages = [];
      await bridge.ensureBridge();
      assert.strictEqual(openedUrls.length, 2, 'Default ensureBridge() must open both Flow and ElevenLabs');
      assert.ok(openedUrls.some(u => u.includes('flow.google.com')));
      assert.ok(openedUrls.some(u => u.includes('elevenlabs.io')));
    } finally {
      global.fetch = origFetch;
    }
    console.log('  [PASS] Selective tab opening & idempotency in bridge.ensureBridge verified.\n');

    // =========================================================================
    // Test 3: TTS provider resolution & fail-fast on unknown provider
    // =========================================================================
    console.log('Test 3: TTS provider resolution & fail-fast on unknown voice.provider...');
    assert.strictEqual(tts.resolveTtsProvider({}, {}), 'vieneu');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'vieneu' } }, {}), 'vieneu');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'f5-tts' } }, {}), 'f5-tts');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'f5' } }, {}), 'f5-tts');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'f5tts' } }, {}), 'f5-tts');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'kokoro' } }, {}), 'kokoro');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'omnivoice' } }, {}), 'omnivoice');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'qwen3-tts' } }, {}), 'qwen3-tts');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'elevenlabs' } }, {}), 'elevenlabs');

    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'vieneu' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'f5-tts' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'f5' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'kokoro' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'elevenlabs' } }, {}), true);

    assert.throws(
      () => tts.resolveTtsProvider({ voice: { provider: 'unknown-tts-engine' } }, {}),
      /vieneu.*f5-tts.*elevenlabs/i
    );
    assert.throws(
      () => tts.ttsProviderRequiresBridge({ voice: { provider: 'unknown-tts-engine' } }, {}),
      /vieneu.*f5-tts.*elevenlabs/i
    );
    await assert.rejects(
      () => tts.generateAllVoices({ voice: { provider: 'unknown-tts-engine' }, shots: [] }),
      /vieneu.*f5-tts.*elevenlabs/i
    );
    console.log('  [PASS] TTS provider resolution & fail-fast verified.\n');

    // =========================================================================
    // Test 4: Pure headless pipeline (0 Chrome CDP calls) for video & image/static-cuts
    // =========================================================================
    console.log('Test 4: Pure headless gateway + local TTS + --no-upload invokes bridge 0 times...');
    const origEnsureBridge = bridge.ensureBridge;
    const origRenderStoryboard = providers.renderStoryboard;
    const origGenerateAllVoices = tts.generateAllVoices;

    let bridgeCalls = [];
    bridge.ensureBridge = async (opts) => {
      bridgeCalls.push(opts);
    };

    try {
      // 4a. Video-mode headless storyboard (gateway + f5-tts + noUpload, skipBridge: false!)
      const vidEpId = `headless_vid_${process.pid}`;
      const vidRenderDir = path.join(config.RENDERS_DIR, vidEpId);
      const vidAudioDir = path.join(config.AUDIO_DIR, vidEpId);
      cleanupPaths.push(vidRenderDir, vidAudioDir);

      const videoSb = {
        _filePath: path.join(tmpDir, `${vidEpId}.json`),
        project: { id: vidEpId, title: 'Headless Video Test', aspect_ratio: '16:9' },
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        voice: { provider: 'f5-tts' },
        subtitles: { enabled: false },
        audio_mix: { bgm_volume: 0 },
        shots: [
          { id: 'shot_01', flow_prompt: 'Scene one', audio: { voiceover: 'Line one.' } },
          { id: 'shot_02', flow_prompt: 'Scene two', audio: { voiceover: 'Line two.' } }
        ]
      };

      providers.renderStoryboard = async (sb) => {
        const epDir = path.join(config.RENDERS_DIR, vidEpId);
        fs.mkdirSync(epDir, { recursive: true });
        const f1 = path.join(epDir, 'shot_01.mp4');
        const f2 = path.join(epDir, 'shot_02.mp4');
        createSyntheticMp4(f1, 'steelblue', 330);
        createSyntheticMp4(f2, 'darkgreen', 440);
        return {
          episodeName: vidEpId,
          renderDir: epDir,
          results: [
            { shotId: 'shot_01', status: 'rendered', file: f1, provider: 'gateway', model: 'fal-ai/kling-v2' },
            { shotId: 'shot_02', status: 'rendered', file: f2, provider: 'gateway', model: 'fal-ai/kling-v2' }
          ],
          failedCount: 0,
          failedShotIds: []
        };
      };
      tts.generateAllVoices = async () => {
        fs.mkdirSync(vidAudioDir, { recursive: true });
        createSyntheticAudio(path.join(vidAudioDir, 'voice_shot_01.mp3'), 440, 0.8);
        createSyntheticAudio(path.join(vidAudioDir, 'voice_shot_02.mp3'), 550, 0.8);
        return vidAudioDir;
      };

      bridgeCalls = [];
      const vidReport = await pipelineLoop.runPipelineForStoryboard(videoSb, {
        skipBridge: false,
        noUpload: true,
        resolution: '720p'
      });
      cleanupPaths.push(vidReport.masterVideo, path.join(config.OUTPUT_DIR, `${vidEpId}_master.mp4`));
      assert.strictEqual(bridgeCalls.length, 0, 'Headless video-mode run MUST invoke bridge.ensureBridge 0 times');
      assert.ok(fs.existsSync(vidReport.masterVideo), 'Headless video master must exist');
      assert.ok(vidReport.duration > 0, 'Headless video duration must be > 0');
      assert.strictEqual(fs.existsSync(path.join(vidRenderDir, 'subtitles.ass')), false, 'subtitles.enabled=false must skip subtitle generation');

      // 4b. Image-mode / static_cuts headless storyboard (gateway + vieneu + noUpload, no .mp4 clips!)
      const imgEpId = `headless_img_${process.pid}`;
      const imgRenderDir = path.join(config.RENDERS_DIR, imgEpId);
      const imgAudioDir = path.join(config.AUDIO_DIR, imgEpId);
      cleanupPaths.push(imgRenderDir, imgAudioDir);

      const imageSb = {
        _filePath: path.join(tmpDir, `${imgEpId}.json`),
        project: { id: imgEpId, title: 'Headless Image Static Cuts', aspect_ratio: '16:9' },
        render_mode: 'image',
        visuals: { pacing: 'static_cuts', engine: 'image_mode' },
        provider: 'gateway',
        image_model: 'openai/gpt-image-1',
        voice: { provider: 'vieneu' },
        shots: [
          { id: 'shot_01', duration: 0.6, image_prompt: 'Minimal frame 1', voice: { text: 'First clause.' } },
          { id: 'shot_02', duration: 0.6, image_prompt: 'Minimal frame 2', voice: { text: 'Second clause.' } }
        ]
      };

      providers.renderStoryboard = async () => {
        fs.mkdirSync(imgRenderDir, { recursive: true });
        const p1 = path.join(imgRenderDir, 'shot_01.png');
        const p2 = path.join(imgRenderDir, 'shot_02.png');
        fs.writeFileSync(p1, makeSolidPng(20, 40, 120));
        fs.writeFileSync(p2, makeSolidPng(140, 50, 30));
        return {
          episodeName: imgEpId,
          renderDir: imgRenderDir,
          results: [
            { shotId: 'shot_01', status: 'rendered', file: p1, provider: 'gateway', model: 'openai/gpt-image-1' },
            { shotId: 'shot_02', status: 'rendered', file: p2, provider: 'gateway', model: 'openai/gpt-image-1' }
          ],
          failedCount: 0,
          failedShotIds: []
        };
      };
      tts.generateAllVoices = async () => {
        fs.mkdirSync(imgAudioDir, { recursive: true });
        createSyntheticAudio(path.join(imgAudioDir, 'master_voice_tight.wav'), 440, 1.2);
        return imgAudioDir;
      };

      bridgeCalls = [];
      const imgReport = await pipelineLoop.runPipelineForStoryboard(imageSb, {
        skipBridge: false,
        noUpload: true,
        resolution: '720p'
      });
      cleanupPaths.push(imgReport.masterVideo);
      assert.strictEqual(bridgeCalls.length, 0, 'Headless image-mode/static-cuts run MUST invoke bridge.ensureBridge 0 times');
      assert.ok(fs.existsSync(imgReport.masterVideo), 'Static-cuts master video must exist with no .mp4 clips');
      assert.ok(imgReport.duration > 0, 'Static-cuts master duration must be > 0');

      // Direct assembleStoryboard check for normalized static_cuts return object
      const directStaticRes = await compositor.assembleStoryboard(imageSb, { resolution: '720p' });
      assert.strictEqual(directStaticRes.mode, 'static_cuts');
      assert.strictEqual(directStaticRes.outputVideoPath, imgReport.masterVideo);
      assert.ok(directStaticRes.duration > 0);

      // 4c. Unknown voice.provider in runPipelineForStoryboard MUST fail fast without invoking Chrome CDP
      bridgeCalls = [];
      await assert.rejects(
        () => pipelineLoop.runPipelineForStoryboard({
          ...videoSb,
          voice: { provider: 'unsupported_tts_xyz' }
        }, { skipBridge: false, noUpload: true }),
        /Unsupported TTS provider/i
      );
      assert.strictEqual(bridgeCalls.length, 0, 'Unknown voice.provider must fail fast without invoking bridge.ensureBridge');

      // 4d. Selective bridge tabs: google-flow render + local f5-tts + noUpload -> ONLY ['flow']
      bridgeCalls = [];
      providers.renderStoryboard = async () => ({
        episodeName: vidEpId,
        renderDir: vidRenderDir,
        results: [
          { shotId: 'shot_01', status: 'cached', file: path.join(vidRenderDir, 'shot_01.mp4') },
          { shotId: 'shot_02', status: 'cached', file: path.join(vidRenderDir, 'shot_02.mp4') }
        ],
        failedCount: 0,
        failedShotIds: []
      });
      tts.generateAllVoices = async () => vidAudioDir;
      await pipelineLoop.runPipelineForStoryboard({
        ...videoSb,
        provider: 'google-flow',
        model: 'Omni 1.2 Flash'
      }, { skipBridge: false, noUpload: true, resolution: '720p' });
      assert.strictEqual(bridgeCalls.length, 1);
      assert.deepStrictEqual(bridgeCalls[0], { tabs: ['flow'] }, 'google-flow + local TTS must request ONLY ["flow"] tab');

      // 4e. Upload-only headless run (gateway render + local f5-tts + upload) verifies publish isolation without invoking render bridge
      const origYt = youtube.uploadVideo;
      const origFb = facebook.uploadReel;
      const origAssertIsolation = cdp.assertCdpPublishIsolation;
      let isolationChecks = 0;
      try {
        youtube.uploadVideo = async () => ({ ok: true });
        facebook.uploadReel = async () => ({ confirmed: true });
        cdp.assertCdpPublishIsolation = async () => {
          isolationChecks++;
          return { ok: true };
        };
        bridgeCalls = [];
        await pipelineLoop.runPipelineForStoryboard(videoSb, {
          skipBridge: false,
          noUpload: false,
          targetPlatform: 'youtube',
          resolution: '720p'
        });
        assert.strictEqual(bridgeCalls.length, 0, 'Upload-only run must NOT invoke render bridge.ensureBridge');
        assert.strictEqual(isolationChecks, 1, 'Upload-only run must verify publish CDP isolation before pipeline steps');
      } finally {
        youtube.uploadVideo = origYt;
        facebook.uploadReel = origFb;
        cdp.assertCdpPublishIsolation = origAssertIsolation;
      }

      // =========================================================================
      // Test 5: Fail-Closed Default (VG-Q4) & --allow-partial Opt-In
      // =========================================================================
      console.log('Test 5: Fail-closed default on shot/TTS failure & --allow-partial opt-in...');
      const fcEpId = `fail_closed_${process.pid}`;
      const fcRenderDir = path.join(config.RENDERS_DIR, fcEpId);
      const fcAudioDir = path.join(config.AUDIO_DIR, fcEpId);
      cleanupPaths.push(fcRenderDir, fcAudioDir);
      fs.mkdirSync(fcRenderDir, { recursive: true });
      fs.mkdirSync(fcAudioDir, { recursive: true });
      createSyntheticMp4(path.join(fcRenderDir, 'shot_01.mp4'), 'blue', 300);
      createSyntheticAudio(path.join(fcAudioDir, 'voice_shot_01.mp3'), 400, 0.8);

      const fcSb = {
        _filePath: path.join(tmpDir, `${fcEpId}.json`),
        project: { id: fcEpId, title: 'Fail Closed Test', aspect_ratio: '16:9' },
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        voice: { provider: 'f5-tts' },
        hardsub: false,
        audio_mix: { bgm_volume: 0 },
        shots: [
          { id: 'shot_01', flow_prompt: 'Shot 1 OK', audio: { voiceover: 'One.' } },
          { id: 'shot_02', flow_prompt: 'Shot 2 FAIL', audio: { voiceover: 'Two.' } }
        ]
      };

      // 5a. Shot render failure fails closed BEFORE assembly/upload by default
      let assembleCalled = false;
      const origAssembleStoryboard = compositor.assembleStoryboard;
      providers.renderStoryboard = async () => ({
        episodeName: fcEpId,
        renderDir: fcRenderDir,
        results: [
          { shotId: 'shot_01', status: 'rendered', file: path.join(fcRenderDir, 'shot_01.mp4') },
          { shotId: 'shot_02', status: 'failed', error: 'Simulated render error' }
        ],
        failedCount: 1,
        failedShotIds: ['shot_02']
      });
      tts.generateAllVoices = async () => fcAudioDir;
      compositor.assembleStoryboard = async (...args) => {
        assembleCalled = true;
        return origAssembleStoryboard(...args);
      };

      try {
        await assert.rejects(
          () => pipelineLoop.runPipelineForStoryboard(fcSb, { skipBridge: true, noUpload: true }),
          /shot_02/i,
          'Default run must fail closed naming failed shot_02'
        );
        assert.strictEqual(assembleCalled, false, 'Fail-closed render failure must stop BEFORE assembly');

        // 5b. Opt-in allowPartial: true allows partial assembly of surviving shot_01
        const partialRenderRes = await pipelineLoop.runPipelineForStoryboard(fcSb, {
          skipBridge: true,
          noUpload: true,
          allowPartial: true,
          resolution: '720p'
        });
        cleanupPaths.push(partialRenderRes.masterVideo, path.join(config.OUTPUT_DIR, `${fcEpId}_master.mp4`));
        assert.strictEqual(assembleCalled, true, 'allowPartial=true must proceed to assembly');
        assert.ok(fs.existsSync(partialRenderRes.masterVideo), 'Partial master video must be produced');

        // 5c. Direct compositor.assembleStoryboard fails closed on missing shot_02 by default
        await assert.rejects(
          () => origAssembleStoryboard(fcSb, { resolution: '720p' }),
          /shot_02/i,
          'compositor.assembleStoryboard must fail closed on missing shot_02 by default'
        );

        // 5d. TTS failure fails closed by default, allowed with allowPartial: true
        providers.renderStoryboard = async () => {
          createSyntheticMp4(path.join(fcRenderDir, 'shot_02.mp4'), 'red', 520);
          return {
            episodeName: fcEpId,
            renderDir: fcRenderDir,
            results: [
              { shotId: 'shot_01', status: 'cached', file: path.join(fcRenderDir, 'shot_01.mp4') },
              { shotId: 'shot_02', status: 'rendered', file: path.join(fcRenderDir, 'shot_02.mp4') }
            ],
            failedCount: 0,
            failedShotIds: []
          };
        };
        tts.generateAllVoices = async () => {
          throw new Error('Simulated local TTS failure');
        };
        assembleCalled = false;

        await assert.rejects(
          () => pipelineLoop.runPipelineForStoryboard(fcSb, { skipBridge: true, noUpload: true }),
          /Simulated local TTS failure/i,
          'Default run must fail closed when TTS throws'
        );
        assert.strictEqual(assembleCalled, false, 'Fail-closed TTS failure must stop BEFORE assembly');

        const partialTtsRes = await pipelineLoop.runPipelineForStoryboard(fcSb, {
          skipBridge: true,
          noUpload: true,
          allowPartial: true,
          resolution: '720p'
        });
        cleanupPaths.push(partialTtsRes.masterVideo);
        assert.strictEqual(assembleCalled, true, 'allowPartial=true must allow assembly when TTS fails');
        assert.ok(fs.existsSync(partialTtsRes.masterVideo));
      } finally {
        compositor.assembleStoryboard = origAssembleStoryboard;
      }
      console.log('  [PASS] Fail-closed defaults & --allow-partial opt-in verified for shot render and TTS failures.\n');

      // =========================================================================
      // Test 6: TikTok publication accounting when targetPlatform === 'all'
      // =========================================================================
      console.log('Test 6: TikTok publication accounting when targetPlatform === "all"...');
      const ttEpId = `tt_acct_${process.pid}`;
      const ttRenderDir = path.join(config.RENDERS_DIR, ttEpId);
      const ttAudioDir = path.join(config.AUDIO_DIR, ttEpId);
      cleanupPaths.push(ttRenderDir, ttAudioDir);
      fs.mkdirSync(ttRenderDir, { recursive: true });
      fs.writeFileSync(path.join(ttRenderDir, 's1.mp4'), Buffer.alloc(2048));

      const ttSb = {
        _filePath: path.join(tmpDir, `${ttEpId}.json`),
        series_id: ttEpId,
        youtube: { title: 'All-Platform Test', visibility: 'private' },
        hardsub: false,
        shots: [{ id: 's1', duration: 1.0 }]
      };

      const origYtUp = youtube.uploadVideo;
      const origFbUp = facebook.uploadReel;
      const origTtUp = tiktok.uploadSingleShortToTikTok;
      const origCompVid = compositor.compositeVideo;
      const origAssertIsoTt = cdp.assertCdpPublishIsolation;

      try {
        cdp.assertCdpPublishIsolation = async () => ({ ok: true });
        youtube.uploadVideo = async () => ({ videoId: 'mock_yt_id' });
        facebook.uploadReel = async () => ({ success: true, confirmed: true });
        tiktok.uploadSingleShortToTikTok = async () => {
          throw new Error('Synthetic TikTok Studio failure');
        };
        compositor.compositeVideo = async (opts) => {
          fs.mkdirSync(path.dirname(opts.outputVideoPath), { recursive: true });
          fs.writeFileSync(opts.outputVideoPath, `synthetic_tt_video_${Date.now()}`);
          return { outputVideoPath: opts.outputVideoPath, duration: 1.0 };
        };

        const reportFailTt = await pipelineLoop.runPipelineForStoryboard(ttSb, {
          skipBridge: true,
          skipRender: true,
          skipVoice: true,
          skipQc: true,
          noUpload: false,
          targetPlatform: 'all'
        });
        cleanupPaths.push(reportFailTt.masterVideo, path.join(config.OUTPUT_DIR, `${ttEpId}_master.mp4`));
        assert.strictEqual(reportFailTt.uploads.youtube.success, true);
        assert.strictEqual(reportFailTt.uploads.facebook.success, true);
        assert.strictEqual(reportFailTt.uploads.tiktok.success, false);
        assert.strictEqual(reportFailTt.publicationSuccess, false, 'targetPlatform="all" MUST mark publicationSuccess=false when TikTok fails');

        const loopFailTt = await pipelineLoop.runLoop([ttSb], {
          skipBridge: true,
          skipRender: true,
          skipVoice: true,
          skipQc: true,
          noUpload: false,
          targetPlatform: 'all',
          delayMs: 0
        });
        assert.strictEqual(loopFailTt.success, false, 'runLoop must fail when TikTok fails under targetPlatform="all"');
        assert.strictEqual(loopFailTt.failed.length, 1);
        assert.strictEqual(loopFailTt.completed.length, 0);

        // When TikTok also succeeds, publicationSuccess must be true
        tiktok.uploadSingleShortToTikTok = async () => ({ ok: true });
        const reportPassAll = await pipelineLoop.runPipelineForStoryboard(ttSb, {
          skipBridge: true,
          skipRender: true,
          skipVoice: true,
          skipQc: true,
          noUpload: false,
          targetPlatform: 'all'
        });
        assert.strictEqual(reportPassAll.uploads.tiktok.success, true);
        assert.strictEqual(reportPassAll.publicationSuccess, true, 'targetPlatform="all" must succeed when YT, FB, and TikTok all succeed');
      } finally {
        cdp.assertCdpPublishIsolation = origAssertIsoTt;
        youtube.uploadVideo = origYtUp;
        facebook.uploadReel = origFbUp;
        tiktok.uploadSingleShortToTikTok = origTtUp;
        compositor.compositeVideo = origCompVid;
      }
      console.log('  [PASS] TikTok publication accounting under targetPlatform="all" verified.\n');

      // =========================================================================
      // Test 7: Behavioral CLI execution (videogen assemble|run|loop) & renderStoryboard failedCount
      // =========================================================================
      console.log('Test 7: Behavioral CLI tests for videogen assemble|run|loop & renderStoryboard failedCount...');
      const videogenBin = path.join(config.PROJECT_DIR, 'videogen');
      const cliEpId = `cli_partial_${process.pid}`;
      const cliRenderDir = path.join(config.RENDERS_DIR, cliEpId);
      const cliAudioDir = path.join(config.AUDIO_DIR, cliEpId);
      const cliMaster720 = path.join(config.OUTPUT_DIR, `${cliEpId}_master_720p.mp4`);
      const cliMaster1080 = path.join(config.OUTPUT_DIR, `${cliEpId}_master_1080p.mp4`);
      const cliMasterAlias = path.join(config.OUTPUT_DIR, `${cliEpId}_master.mp4`);
      cleanupPaths.push(cliRenderDir, cliAudioDir, cliMaster720, cliMaster1080, cliMasterAlias);

      fs.mkdirSync(cliRenderDir, { recursive: true });
      createSyntheticMp4(path.join(cliRenderDir, 'shot_01.mp4'), 'teal', 360);

      const cliSbFile = path.join(tmpDir, `${cliEpId}.json`);
      fs.writeFileSync(cliSbFile, JSON.stringify({
        project: { id: cliEpId, title: 'CLI Partial Fixture', aspect_ratio: '16:9', resolution: '720p' },
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        voice: { provider: 'f5-tts' },
        hardsub: false,
        audio_mix: { bgm_volume: 0 },
        shots: [
          { id: 'shot_01', flow_prompt: 'Present shot' },
          { id: 'shot_02', flow_prompt: 'Missing shot' }
        ]
      }), 'utf8');

      // Guard preload script that fails immediately with exit code 99 if bridge.ensureBridge is invoked
      const bridgeGuardLog = path.join(tmpDir, 'bridge_guard_calls.json');
      const bridgeGuardPreload = path.join(tmpDir, 'bridge_guard_preload.js');
      fs.writeFileSync(bridgeGuardPreload, `
        const fs = require('fs');
        const config = require(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'config.js'))});
        const bridge = require(${JSON.stringify(path.join(config.PROJECT_DIR, 'engine', 'bridge.js'))});
        config.WIN_DOWNLOADS_DIR = null;
        if (process.env.VG_TEST_STORYBOARDS_DIR) config.STORYBOARDS_DIR = process.env.VG_TEST_STORYBOARDS_DIR;
        if (process.env.VG_TEST_PROJECT_DIR) config.PROJECT_DIR = process.env.VG_TEST_PROJECT_DIR;
        bridge.ensureBridge = async (opts) => {
          const logFile = process.env.VG_TEST_BRIDGE_LOG;
          if (logFile) {
            const existing = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
            existing.push(opts || null);
            fs.writeFileSync(logFile, JSON.stringify(existing), 'utf8');
          }
          if (process.env.VG_TEST_FORBID_BRIDGE === '1') {
            process.stderr.write('FORBIDDEN_BRIDGE_CALL\\n');
            process.exit(99);
          }
          if (process.env.VG_TEST_EXIT_ON_BRIDGE === '1') {
            process.exit(0);
          }
          throw new Error('MOCK_BRIDGE_REACHED:' + JSON.stringify(opts || null));
        };
      `, 'utf8');

      // 7a. `node videogen assemble` fails closed on missing shot by default, exits 0 with --allow-partial
      const cliAssembleFail = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'assemble', cliSbFile], {
        encoding: 'utf8',
        env: { ...process.env, VG_TEST_FORBID_BRIDGE: '1' },
        timeout: 20000
      });
      assert.notStrictEqual(cliAssembleFail.status, 0, 'CLI videogen assemble must exit non-zero on missing shot by default');
      assert.notStrictEqual(cliAssembleFail.status, 99, 'CLI videogen assemble must not touch Chrome bridge');
      assert.match(cliAssembleFail.stderr + cliAssembleFail.stdout, /shot_02/i);

      const cliAssembleAllow = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'assemble', cliSbFile, '--allow-partial'], {
        encoding: 'utf8',
        env: { ...process.env, VG_TEST_FORBID_BRIDGE: '1' },
        timeout: 20000
      });
      assert.strictEqual(cliAssembleAllow.status, 0, `CLI videogen assemble --allow-partial must succeed: ${cliAssembleAllow.stderr}`);
      assert.ok(fs.existsSync(cliMaster720), 'CLI assemble --allow-partial must write 720p master video');
      fs.unlinkSync(cliMaster720);

      // 7b. `node videogen run corrupt.json --no-upload` fails fast with JSON error without launching Chrome bridge
      const corruptSbFile = path.join(tmpDir, 'corrupt_storyboard.json');
      fs.writeFileSync(corruptSbFile, '{ "project": { "id": "broken" ', 'utf8');
      const cliRunCorrupt = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'run', corruptSbFile, '--no-upload'], {
        encoding: 'utf8',
        env: { ...process.env, VG_TEST_FORBID_BRIDGE: '1' },
        timeout: 10000
      });
      assert.notStrictEqual(cliRunCorrupt.status, 0, 'CLI videogen run on corrupt JSON must exit non-zero');
      assert.notStrictEqual(cliRunCorrupt.status, 99, 'CLI videogen run on corrupt JSON must NOT launch Chrome bridge');
      assert.ok(!cliRunCorrupt.stderr.includes('FORBIDDEN_BRIDGE_CALL'), 'Corrupt JSON must fail fast before ensureBridge');
      assert.match(cliRunCorrupt.stderr, /JSON|Unexpected end|SyntaxError/i);

      // 7c. `node videogen run` & `node videogen loop` fail closed by default and succeed with --allow-partial (0 bridge calls)
      const cliRunFail = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'run', cliSbFile, '--skip-render', '--skip-voice', '--no-upload', '--720p'], {
        encoding: 'utf8',
        env: { ...process.env, VG_TEST_FORBID_BRIDGE: '1' },
        timeout: 20000
      });
      assert.notStrictEqual(cliRunFail.status, 0, 'CLI videogen run must fail closed on missing shot by default');
      assert.notStrictEqual(cliRunFail.status, 99, 'Headless CLI videogen run must not invoke Chrome bridge');

      const cliRunAllow = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'run', cliSbFile, '--skip-render', '--skip-voice', '--no-upload', '--720p', '--allow-partial'], {
        encoding: 'utf8',
        env: { ...process.env, VG_TEST_FORBID_BRIDGE: '1' },
        timeout: 20000
      });
      assert.strictEqual(cliRunAllow.status, 0, `CLI videogen run --allow-partial must succeed: ${cliRunAllow.stderr}`);
      assert.ok(fs.existsSync(cliMaster720), 'CLI run --allow-partial must produce master video');
      fs.unlinkSync(cliMaster720);

      const cliLoopAllow = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'loop', cliSbFile, '--skip-render', '--skip-voice', '--no-upload', '--720p', '--allow-partial'], {
        encoding: 'utf8',
        env: { ...process.env, VG_TEST_FORBID_BRIDGE: '1' },
        timeout: 20000
      });
      assert.strictEqual(cliLoopAllow.status, 0, `CLI videogen loop --allow-partial must succeed: ${cliLoopAllow.stderr}`);
      assert.ok(fs.existsSync(cliMaster720), 'CLI loop --allow-partial must produce master video');

      // 7d. `node videogen loop --no-upload` with empty sbArgs defers bridge checks:
      // (i) empty discovery invokes bridge 0 times; (ii) browser-backed discovery invokes bridge per storyboard with ['flow']
      const cliEmptyProj = path.join(tmpDir, 'cli_empty_proj');
      const cliEmptySbDir = path.join(cliEmptyProj, 'storyboards');
      fs.mkdirSync(cliEmptySbDir, { recursive: true });
      const cliLoopEmpty = spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'loop', '--no-upload'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          VG_TEST_FORBID_BRIDGE: '1',
          VG_TEST_STORYBOARDS_DIR: cliEmptySbDir,
          VG_TEST_PROJECT_DIR: cliEmptyProj
        },
        timeout: 10000
      });
      assert.notStrictEqual(cliLoopEmpty.status, 0, 'Empty CLI videogen loop must exit non-zero');
      assert.notStrictEqual(cliLoopEmpty.status, 99, 'Empty CLI videogen loop must never invoke Chrome bridge');

      const cliFlowSbDir = path.join(tmpDir, 'cli_flow_disc_sb');
      fs.mkdirSync(cliFlowSbDir, { recursive: true });
      const cliFlowEpId = `cli_flow_disc_${process.pid}`;
      cleanupPaths.push(path.join(config.RENDERS_DIR, cliFlowEpId), path.join(config.AUDIO_DIR, cliFlowEpId));
      fs.writeFileSync(path.join(cliFlowSbDir, `${cliFlowEpId}.json`), JSON.stringify({
        project: { id: cliFlowEpId, title: 'Flow Discovered CLI Test' },
        provider: 'google-flow',
        voice: { provider: 'f5-tts' },
        shots: [{ id: 'shot_01', flow_prompt: 'Needs flow bridge' }]
      }), 'utf8');
      if (fs.existsSync(bridgeGuardLog)) fs.unlinkSync(bridgeGuardLog);
      spawnSync(process.execPath, ['-r', bridgeGuardPreload, videogenBin, 'loop', '--no-upload', '--skip-voice'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          VG_TEST_FORBID_BRIDGE: '0',
          VG_TEST_EXIT_ON_BRIDGE: '1',
          VG_TEST_BRIDGE_LOG: bridgeGuardLog,
          VG_TEST_STORYBOARDS_DIR: cliFlowSbDir
        },
        timeout: 10000
      });
      assert.ok(fs.existsSync(bridgeGuardLog), 'Auto-discovered google-flow storyboard in CLI loop must defer and invoke bridge inside pipeline_loop');
      const recordedCliBridgeCalls = JSON.parse(fs.readFileSync(bridgeGuardLog, 'utf8'));
      assert.deepStrictEqual(recordedCliBridgeCalls, [{ tabs: ['flow'] }], 'Deferred CLI loop must request only ["flow"] for google-flow + --skip-voice');

      // Verify providers.renderStoryboard returns failedCount & failedShotIds on non-fatal shot error
      providers.renderStoryboard = origRenderStoryboard;
      providers.registerProvider({
        id: 'mock-flaky',
        name: 'Mock Flaky Provider',
        requiresBridge: false,
        bridgeTabs: [],
        capabilities: { image: true, video: false },
        async generateImage({ outputPath, prompt }) {
          if (prompt.includes('FAIL')) {
            throw new Error('Transient image failure');
          }
          fs.mkdirSync(path.dirname(outputPath), { recursive: true });
          const buf = makeSolidPng(10, 200, 30);
          fs.writeFileSync(outputPath, buf);
          return { path: outputPath, size: buf.length };
        }
      });
      try {
        const flakyDir = path.join(tmpDir, 'flaky_renders');
        const flakyRes = await providers.renderStoryboard({
          project_name: 'flaky_ep',
          render_mode: 'image',
          provider: 'mock-flaky',
          image_model: 'v1',
          shots: [
            { id: 'shot_01', image_prompt: 'OK frame' },
            { id: 'shot_02', image_prompt: 'FAIL frame' }
          ]
        }, { rendersDir: flakyDir });
        assert.strictEqual(flakyRes.failedCount, 1);
        assert.deepStrictEqual(flakyRes.failedShotIds, ['shot_02']);
      } finally {
        providers.unregisterProvider('mock-flaky');
      }

      // Empty runLoop (when storyboards/ and examples/storyboards/ are empty) must never invoke bridge.ensureBridge
      bridgeCalls = [];
      const origSbDir = config.STORYBOARDS_DIR;
      const origProjDir = config.PROJECT_DIR;
      const emptyProjDir = path.join(tmpDir, 'empty_proj');
      const emptySbDir = path.join(emptyProjDir, 'storyboards');
      fs.mkdirSync(emptySbDir, { recursive: true });
      try {
        config.STORYBOARDS_DIR = emptySbDir;
        config.PROJECT_DIR = emptyProjDir;
        const emptyLoopRes = await pipelineLoop.runLoop([], { noUpload: true, skipBridge: false });
        assert.strictEqual(bridgeCalls.length, 0, 'Empty loop must invoke bridge.ensureBridge 0 times');
        assert.strictEqual(emptyLoopRes.total, 0);
        assert.strictEqual(emptyLoopRes.success, false);
      } finally {
        config.STORYBOARDS_DIR = origSbDir;
        config.PROJECT_DIR = origProjDir;
      }

      // Discovered headless storyboard via runLoop([]) must also invoke bridge.ensureBridge 0 times
      const discSbDir = path.join(tmpDir, 'disc_sb');
      fs.mkdirSync(discSbDir, { recursive: true });
      const discSbFile = path.join(discSbDir, `${vidEpId}.json`);
      fs.writeFileSync(discSbFile, JSON.stringify({
        project: { id: vidEpId, title: 'Discovered Headless Test', aspect_ratio: '16:9' },
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        voice: { provider: 'f5-tts' },
        subtitles: { enabled: false },
        audio_mix: { bgm_volume: 0 },
        shots: [
          { id: 'shot_01', flow_prompt: 'Scene one', audio: { voiceover: 'Line one.' } },
          { id: 'shot_02', flow_prompt: 'Scene two', audio: { voiceover: 'Line two.' } }
        ]
      }), 'utf8');
      providers.renderStoryboard = async () => ({
        episodeName: vidEpId,
        renderDir: vidRenderDir,
        results: [
          { shotId: 'shot_01', status: 'cached', file: path.join(vidRenderDir, 'shot_01.mp4') },
          { shotId: 'shot_02', status: 'cached', file: path.join(vidRenderDir, 'shot_02.mp4') }
        ],
        failedCount: 0,
        failedShotIds: []
      });
      tts.generateAllVoices = async () => vidAudioDir;
      bridgeCalls = [];
      try {
        config.STORYBOARDS_DIR = discSbDir;
        const discLoopRes = await pipelineLoop.runLoop([], { noUpload: true, skipBridge: false, resolution: '720p', delayMs: 0 });
        assert.strictEqual(bridgeCalls.length, 0, 'Auto-discovered headless loop must invoke bridge.ensureBridge 0 times');
        assert.strictEqual(discLoopRes.success, true);
        assert.strictEqual(discLoopRes.completed.length, 1);
      } finally {
        config.STORYBOARDS_DIR = origSbDir;
      }
      console.log('  [PASS] CLI behavioral tests, empty loop, discovered headless loop & renderStoryboard failedCount verified.\n');

      // =========================================================================
      // Test 8: Compositor identifier sanitization & shotId parity across modes
      // =========================================================================
      console.log('Test 8: compositor.assembleStoryboard identifier sanitization & shotId consistency...');
      const sanEpSlug = `san_ep_${process.pid}`;
      const sanRenderDir = path.join(config.RENDERS_DIR, sanEpSlug);
      const sanAudioDir = path.join(config.AUDIO_DIR, sanEpSlug);
      const sanVidOut = path.join(config.OUTPUT_DIR, `${sanEpSlug}_master_720p.mp4`);
      const sanVidAlias = path.join(config.OUTPUT_DIR, `${sanEpSlug}_master.mp4`);
      const sanStaticOut = path.join(config.OUTPUT_DIR, `${sanEpSlug}_Master_720p.mp4`);
      cleanupPaths.push(sanRenderDir, sanAudioDir, sanVidOut, sanVidAlias, sanStaticOut);

      fs.mkdirSync(sanRenderDir, { recursive: true });
      fs.mkdirSync(sanAudioDir, { recursive: true });
      // Providers/pipeline_loop sanitize "shot.01" -> "shot_01" and "scene 2" -> "scene_2"
      createSyntheticMp4(path.join(sanRenderDir, 'shot_01.mp4'), 'indigo', 340);
      createSyntheticMp4(path.join(sanRenderDir, 'scene_2.mp4'), 'maroon', 480);

      const traversalVidSb = {
        project: { id: `../${sanEpSlug}`, title: 'Traversal Video Test', aspect_ratio: '16:9', resolution: '../../720p' },
        hardsub: false,
        audio_mix: { bgm_volume: 0 },
        shots: [
          { id: 'shot.01', flow_prompt: 'Dotted shot id' },
          { id: 'scene 2', flow_prompt: 'Spaced shot id' }
        ]
      };
      const sanVidRes = await compositor.assembleStoryboard(traversalVidSb);
      assert.ok(config.isPathContained(config.OUTPUT_DIR, sanVidRes.outputVideoPath), 'Video master path must stay contained inside OUTPUT_DIR');
      assert.strictEqual(sanVidRes.outputVideoPath, sanVidOut, 'Sanitized project.id and resolution must produce safe filename inside OUTPUT_DIR');
      assert.ok(fs.existsSync(sanVidRes.outputVideoPath), 'Sanitized video master must exist');

      // Static cuts with traversal project.id, traversal resolution, and dotted/spaced shot IDs
      fs.writeFileSync(path.join(sanRenderDir, 'shot_01.png'), makeSolidPng(30, 80, 160));
      fs.writeFileSync(path.join(sanRenderDir, 'scene_2.png'), makeSolidPng(180, 60, 40));
      createSyntheticAudio(path.join(sanAudioDir, 'master_voice_tight.wav'), 440, 1.2);
      const traversalStaticSb = {
        project: { id: `../../${sanEpSlug}`, title: 'Traversal Static Test', aspect_ratio: '16:9' },
        resolution: '../720p',
        pacing: 'static_cuts',
        shots: [
          { id: 'shot.01', duration: 0.6 },
          { id: 'scene 2', duration: 0.6 }
        ]
      };
      const sanStaticRes = await compositor.assembleStoryboard(traversalStaticSb);
      assert.strictEqual(sanStaticRes.mode, 'static_cuts');
      assert.ok(config.isPathContained(config.OUTPUT_DIR, sanStaticRes.outputVideoPath), 'Static-cuts master path must stay contained inside OUTPUT_DIR');
      assert.strictEqual(sanStaticRes.outputVideoPath, sanStaticOut, 'Static-cuts must sanitize project.id and resolution');
      assert.ok(fs.existsSync(sanStaticRes.outputVideoPath));
      console.log('  [PASS] Identifier sanitization & shotId parity verified for video and static-cuts assembly.\n');

      // =========================================================================
      // Test 9: Image-mode motion stills & silent-cinema routing (non-hijack regression)
      // =========================================================================
      console.log('Test 9: Image-mode motion stills (Ken Burns + subs + BGM) & silent-cinema image storyboards...');
      // 9a. visuals.engine === 'image_mode' with visuals.pacing === 'motion_video' routes to Ken Burns + subtitles + BGM
      const motionEpId = `img_motion_${process.pid}`;
      const motionRenderDir = path.join(config.RENDERS_DIR, motionEpId);
      const motionAudioDir = path.join(config.AUDIO_DIR, motionEpId);
      const motionOut = path.join(config.OUTPUT_DIR, `${motionEpId}_master_720p.mp4`);
      const motionAlias = path.join(config.OUTPUT_DIR, `${motionEpId}_master.mp4`);
      cleanupPaths.push(motionRenderDir, motionAudioDir, motionOut, motionAlias);

      fs.mkdirSync(motionRenderDir, { recursive: true });
      fs.mkdirSync(motionAudioDir, { recursive: true });
      fs.writeFileSync(path.join(motionRenderDir, 'shot_01.png'), makeSolidPng(40, 120, 200));
      fs.writeFileSync(path.join(motionRenderDir, 'shot_02.png'), makeSolidPng(200, 90, 40));
      const bgmFile = path.join(tmpDir, 'test_bgm.wav');
      createSyntheticAudio(bgmFile, 220, 3.0);

      const motionImageSb = {
        project: { id: motionEpId, title: 'Image Motion Video Test', aspect_ratio: '16:9', resolution: '720p' },
        visuals: { engine: 'image_mode', pacing: 'motion_video' },
        hardsub: true,
        audio_mix: { bgm_path: bgmFile, bgm_volume: 0.2 },
        shots: [
          { id: 'shot_01', duration: 0.6, voice: { text: 'First motion line.' } },
          { id: 'shot_02', duration: 0.6, voice: { text: 'Second motion line.' } }
        ]
      };
      const motionRes = await compositor.assembleStoryboard(motionImageSb);
      assert.notStrictEqual(motionRes.mode, 'static_cuts', 'image_mode + pacing=motion_video must NOT be hijacked into static_cuts');
      assert.ok(fs.existsSync(path.join(motionRenderDir, 'shot_01.mp4')), 'Ken Burns renderMotionStill must generate shot_01.mp4 inside epRenderDir');
      assert.ok(fs.existsSync(path.join(motionRenderDir, 'shot_02.mp4')), 'Ken Burns renderMotionStill must generate shot_02.mp4 inside epRenderDir');
      assert.ok(fs.existsSync(path.join(motionRenderDir, 'subtitles.ass')), 'Motion stills route must generate subtitles.ass');
      assert.ok(fs.existsSync(motionRes.outputVideoPath), 'Motion stills master MP4 must exist');
      assert.ok(motionRes.duration > 0);

      // 9b. render_mode === 'image' with per-shot motion_effect routes to Ken Burns (not static_cuts)
      const effectEpId = `img_effect_${process.pid}`;
      const effectRenderDir = path.join(config.RENDERS_DIR, effectEpId);
      const effectOut = path.join(config.OUTPUT_DIR, `${effectEpId}_master_720p.mp4`);
      const effectAlias = path.join(config.OUTPUT_DIR, `${effectEpId}_master.mp4`);
      cleanupPaths.push(effectRenderDir, effectOut, effectAlias);

      fs.mkdirSync(effectRenderDir, { recursive: true });
      fs.writeFileSync(path.join(effectRenderDir, 'shot_01.png'), makeSolidPng(90, 40, 180));
      const effectImageSb = {
        project: { id: effectEpId, title: 'Per-Shot Motion Effect Test', aspect_ratio: '16:9', resolution: '720p' },
        render_mode: 'image',
        hardsub: false,
        audio_mix: { bgm_volume: 0 },
        shots: [
          { id: 'shot_01', duration: 0.6, motion_effect: 'pan_left' }
        ]
      };
      const effectRes = await compositor.assembleStoryboard(effectImageSb);
      assert.notStrictEqual(effectRes.mode, 'static_cuts', 'render_mode=image with shot.motion_effect must NOT route to static_cuts');
      assert.ok(fs.existsSync(path.join(effectRenderDir, 'shot_01.mp4')), 'Per-shot motion_effect must render Ken Burns clip in epRenderDir');
      assert.ok(fs.existsSync(effectRes.outputVideoPath));

      // 9c. render_mode === 'image' + mode === 'cinema_silent' (no voice audio) routes to Silent-Cinema without failing
      const silentImgEpId = `img_silent_${process.pid}`;
      const silentImgRenderDir = path.join(config.RENDERS_DIR, silentImgEpId);
      const silentImgOut = path.join(config.OUTPUT_DIR, `${silentImgEpId}_Master.mp4`);
      const silentImgAlias = path.join(config.OUTPUT_DIR, `${silentImgEpId}_master.mp4`);
      cleanupPaths.push(silentImgRenderDir, silentImgOut, silentImgAlias);

      fs.mkdirSync(silentImgRenderDir, { recursive: true });
      fs.writeFileSync(path.join(silentImgRenderDir, 'shot_01.png'), makeSolidPng(25, 110, 90));
      fs.writeFileSync(path.join(silentImgRenderDir, 'shot_02.png'), makeSolidPng(170, 80, 120));
      const silentImageSb = {
        project: { id: silentImgEpId, title: 'Silent Cinema Image Test', aspect_ratio: '16:9' },
        render_mode: 'image',
        mode: 'cinema_silent',
        output_resolution: { width: 320, height: 180 },
        fps: 24,
        xfade_duration: 0.2,
        audio_mix: { bgm_path: bgmFile, bgm_volume: 0.5 },
        shots: [
          { id: 'shot_01', duration: 0.8 },
          { id: 'shot_02', duration: 0.8 }
        ]
      };
      const silentImgRes = await compositor.assembleStoryboard(silentImageSb);
      assert.notStrictEqual(silentImgRes.mode, 'static_cuts', 'render_mode=image + mode=cinema_silent must NOT route to static_cuts');
      assert.strictEqual(silentImgRes.outputVideoPath, silentImgOut);
      assert.ok(fs.existsSync(silentImgRes.outputVideoPath), 'Silent-cinema image storyboard must assemble master MP4 without voice audio');
      assert.ok(silentImgRes.duration > 0);
      console.log('  [PASS] Image-mode motion stills & silent-cinema image storyboards verified.\n');

    } finally {
      bridge.ensureBridge = origEnsureBridge;
      providers.renderStoryboard = origRenderStoryboard;
      tts.generateAllVoices = origGenerateAllVoices;
    }

    console.log('=== ALL HEADLESS ORCHESTRATION & FAIL-CLOSED TESTS PASSED ===');
  } finally {
    config.WIN_DOWNLOADS_DIR = origWinDownloads;
    if (prevManifestRaw !== null) {
      fs.writeFileSync(manifestPath, prevManifestRaw, 'utf8');
    } else if (fs.existsSync(manifestPath)) {
      try { fs.unlinkSync(manifestPath); } catch {}
    }
    for (const p of cleanupPaths) {
      try {
        if (p && fs.existsSync(p)) {
          fs.rmSync(p, { recursive: true, force: true });
        }
      } catch {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] Headless orchestration test suite failed:', err);
  process.exit(1);
});

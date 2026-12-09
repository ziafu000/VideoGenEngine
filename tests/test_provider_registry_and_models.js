const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const config = require('../engine/config');
const flow = require('../engine/flow');
const explainer = require('../engine/explainer');
const thumbnail = require('../engine/thumbnail');
const doctor = require('../engine/doctor');
const providers = require('../engine/providers');
const catalog = require('../engine/providers/catalog');
const gateway = require('../engine/providers/gateway');

console.log('=== RUNNING UNIFIED PROVIDER REGISTRY & FLOW MODELS TEST SUITE ===\n');

function makeSolidPng(r, g, b, width = 64, height = 64) {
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

function createSyntheticMp4Buffer(tmpDir, name = 'mock_gw.mp4', color = 'navy') {
  const out = path.join(tmpDir, name);
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=24:d=1.0`,
    '-f', 'lavfi', '-i', 'sine=f=440:d=1.0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    config.toWinPath(out)
  ], { stdio: 'ignore' });
  return fs.readFileSync(out);
}

class MockFlowDomCdp {
  constructor(state = {}) {
    this.state = {
      triggerText: state.triggerText || '🍌 Nano Banana Pro crop_16_9 x1',
      modelTriggerText: state.modelTriggerText || '🍌 Nano Banana Pro arrow_drop_down',
      dropdownOptions: state.dropdownOptions || [
        { index: 0, text: '🍌 Nano Banana Pro Sẽ ngừng hoạt động vào ngày 22 thg 12', rawText: '🍌 Nano Banana Pro\nSẽ ngừng hoạt động vào ngày 22 thg 12' },
        { index: 1, text: '🍌 Nano Banana 2 Lite', rawText: '🍌 Nano Banana 2 Lite' },
        { index: 2, text: '🍌 Nano Banana 2.1', rawText: '🍌 Nano Banana 2.1' },
        { index: 3, text: '🍌 Nano Banana 3', rawText: '🍌 Nano Banana 3' }
      ],
      hasRatioDropdown: Boolean(state.hasRatioDropdown),
      hasSlider: Boolean(state.hasSlider),
      sliderValue: state.sliderValue !== undefined ? state.sliderValue : 7,
      dropdownOpenedCount: 0,
      clickedModelIndices: [],
      clickedRatio: null,
      popoverOpenedCount: 0
    };
    this._verifiedFlowSettings = null;
  }

  isOpen() { return true; }
  retain() { return this; }
  close() {}
  async send() { return {}; }
  async clickMouse() {}

  async evaluate(expr) {
    const s = String(expr || '');

    // Trigger exists check
    if (s.includes('return !!document.querySelector(\'.settings-trigger-button') || s.includes('clicked_create')) {
      return true;
    }

    // Read settings trigger text
    if (s.includes('b ? b.innerText.replace') && s.includes('.settings-trigger-button')) {
      return this.state.triggerText;
    }

    // Open settings popover
    if (s.includes('if (open) return true') || s.includes('return { opened: true }')) {
      this.state.popoverOpenedCount++;
      return { opened: true };
    }

    // Ratio dropdown or radio in image mode
    if (s.includes('dropdown_opened') && s.includes('tỷ lệ khung hình')) {
      return this.state.hasRatioDropdown ? { mode: 'dropdown_opened' } : { mode: 'radio_clicked' };
    }
    if (s.includes('menuitemradio') && s.includes('targetRatio')) {
      const m = s.match(/\)\(("[^"]+")\)\s*$/);
      if (m) this.state.clickedRatio = JSON.parse(m[1]);
      return true;
    }

    // Read model selector trigger text (selectFlowModel)
    if (s.includes('btn.getAttribute(\'aria-label\')') && s.includes('raw.closest(\'button\')')) {
      return { text: this.state.modelTriggerText, ariaLabel: 'Chọn nhóm mô hình' };
    }

    // Click model selector trigger to open dropdown
    if (s.includes('raw.closest(\'button\')') && s.includes('if (btn) btn.click()')) {
      this.state.dropdownOpenedCount++;
      return true;
    }

    // Discover dropdown options
    if (s.includes('targetPane.querySelectorAll(\'button[role="menuitem"]')) {
      if (s.includes('hit.click()')) {
        const idxMatch = s.match(/\}\)\((\d+)\)\s*$/);
        const idx = idxMatch ? parseInt(idxMatch[1], 10) : -1;
        this.state.clickedModelIndices.push(idx);
        const opt = this.state.dropdownOptions.find(o => o.index === idx);
        if (opt) {
          const clean = catalog.cleanDomModelLabel(opt.rawText || opt.text);
          this.state.modelTriggerText = `${clean} arrow_drop_down`;
          if (this.state.triggerText.includes('Video')) {
            // Video trigger does not show model name
          } else {
            const ratioTok = this.state.clickedRatio ? `crop_${this.state.clickedRatio.replace(':', '_')}` : 'crop_16_9';
            this.state.triggerText = `🍌 ${clean} ${ratioTok} x1`;
          }
        }
        return true;
      }
      return this.state.dropdownOptions;
    }

    // Read model trigger text after click
    if (s.includes('raw.closest(\'button\')') && !s.includes('ariaLabel') && !s.includes('btn.click()')) {
      return this.state.modelTriggerText;
    }

    // Duration range slider
    if (s.includes('input[type="range"]') && s.includes('secNum - 3')) {
      if (!this.state.hasSlider) return false;
      const m = s.match(/\}\)\((\d+)\)\s*$/);
      if (m) {
        const sec = parseInt(m[1], 10);
        this.state.sliderValue = Math.max(0, Math.min(12, sec - 3));
        this.state.triggerText = this.state.triggerText.replace(/\d+\s*giây/, `${sec} giây`);
      }
      return true;
    }

    // Radio toggle checks
    if (s.includes('alreadyChecked')) {
      if (s.includes('d.label') && this.state.hasSlider) {
        return null; // Force slider path
      }
      return { clicked: true };
    }

    return true;
  }
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-providers-test-'));
  let mockServer = null;

  try {
    // =========================================================================
    // Test 1: Zero runtime dependencies invariant
    // =========================================================================
    console.log('Test 1: package.json remains zero-dependency pure headless...');
    const pkg = JSON.parse(fs.readFileSync(path.join(config.PROJECT_DIR, 'package.json'), 'utf8'));
    assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, 'Core package.json must have zero runtime dependencies');
    console.log('  [PASS] Zero runtime npm dependencies verified.\n');

    // =========================================================================
    // Test 2: 5-Level Override Chain (CLI > Shot > Storyboard > .env > Default)
    // =========================================================================
    console.log('Test 2: 5-level override chain & legacy backward compatibility...');
    const emptyEnv = {};

    // Level 5: Defaults
    const defImg = catalog.resolveGenerationTarget({}, { render_mode: 'image' }, {}, emptyEnv);
    assert.strictEqual(defImg.provider, 'google-flow');
    assert.strictEqual(defImg.modelId, 'nano-banana-3');
    assert.strictEqual(defImg.model, 'Nano Banana 3');
    assert.strictEqual(defImg.sources.provider, 'default');
    assert.strictEqual(defImg.sources.model, 'default');

    const defVid = catalog.resolveGenerationTarget({}, {}, {}, emptyEnv);
    assert.strictEqual(defVid.provider, 'google-flow');
    assert.strictEqual(defVid.modelId, 'omni-1.2');
    assert.strictEqual(defVid.model, 'Omni 1.2 Flash');
    assert.strictEqual(defVid.sources.model, 'default');

    const defLlm = catalog.resolveGenerationTarget({}, {}, { modality: 'llm' }, emptyEnv);
    assert.strictEqual(defLlm.provider, 'gateway');
    assert.strictEqual(defLlm.modelId, 'gpt-4o-mini');

    // Level 4: .env overrides Default
    const customEnv = {
      VIDEOGEN_DEFAULT_PROVIDER: 'gateway',
      VIDEOGEN_DEFAULT_VIDEO_MODEL: 'fal-ai/kling-v2',
      VIDEOGEN_DEFAULT_IMAGE_MODEL: 'openai/gpt-image-1',
      VIDEOGEN_DEFAULT_LLM_MODEL: 'anthropic/claude-3-5-haiku'
    };
    const envVid = catalog.resolveGenerationTarget({}, {}, {}, customEnv);
    assert.strictEqual(envVid.provider, 'gateway');
    assert.strictEqual(envVid.modelId, 'fal-ai/kling-v2');
    assert.strictEqual(envVid.sources.provider, 'env');
    assert.strictEqual(envVid.sources.model, 'env');

    const envImg = catalog.resolveGenerationTarget({}, { render_mode: 'image' }, {}, customEnv);
    assert.strictEqual(envImg.provider, 'gateway');
    assert.strictEqual(envImg.modelId, 'openai/gpt-image-1');

    const envLlm = catalog.resolveGenerationTarget({}, {}, { modality: 'llm' }, customEnv);
    assert.strictEqual(envLlm.modelId, 'anthropic/claude-3-5-haiku');

    // Level 3: Storyboard overrides .env (including legacy engine: nano_banana_pro & model: Omni 1.1 Flash)
    const sbLegacyImg = catalog.resolveGenerationTarget({}, { engine: 'nano_banana_pro' }, {}, { VIDEOGEN_DEFAULT_IMAGE_MODEL: 'nano-banana-3' });
    assert.strictEqual(sbLegacyImg.modality, 'image');
    assert.strictEqual(sbLegacyImg.modelId, 'nano-banana-pro');
    assert.strictEqual(sbLegacyImg.model, 'Nano Banana Pro');
    assert.strictEqual(sbLegacyImg.sources.model, 'storyboard');

    const sbLegacyVid = catalog.resolveGenerationTarget({}, { project: { model: 'Omni 1.1 Flash' } }, {}, { VIDEOGEN_DEFAULT_VIDEO_MODEL: 'omni-1.2' });
    assert.strictEqual(sbLegacyVid.modelId, 'omni-1.1-flash');
    assert.strictEqual(sbLegacyVid.model, 'Omni 1.1 Flash');
    assert.strictEqual(sbLegacyVid.sources.model, 'storyboard');

    // Level 2: Shot overrides Storyboard
    const shotOverride = catalog.resolveGenerationTarget(
      { model: 'gateway/fal-ai/kling-v2' },
      { provider: 'google-flow', model: 'Omni 1.1 Flash' },
      {},
      customEnv
    );
    assert.strictEqual(shotOverride.provider, 'gateway');
    assert.strictEqual(shotOverride.modelId, 'fal-ai/kling-v2');
    assert.strictEqual(shotOverride.sources.provider, 'shot');
    assert.strictEqual(shotOverride.sources.model, 'shot');

    // Level 1: CLI overrides Shot, Storyboard, .env, Default
    const cliOverride = catalog.resolveGenerationTarget(
      { provider: 'gateway', model: 'fal-ai/kling-v2' },
      { provider: 'google-flow', model: 'Omni 1.1 Flash' },
      { provider: 'google-flow', model: 'google-flow/omni-1.2' },
      customEnv
    );
    assert.strictEqual(cliOverride.provider, 'google-flow');
    assert.strictEqual(cliOverride.modelId, 'omni-1.2');
    assert.strictEqual(cliOverride.sources.provider, 'cli');
    assert.strictEqual(cliOverride.sources.model, 'cli');

    // <provider>/<model> syntax with nested slashes & pass-through models
    const gwNested = catalog.resolveGenerationTarget({}, { render_mode: 'image' }, { imageModel: 'gateway/openai/gpt-image-1' }, emptyEnv);
    assert.strictEqual(gwNested.provider, 'gateway');
    assert.strictEqual(gwNested.modelId, 'openai/gpt-image-1');
    assert.strictEqual(gwNested.qualifiedModel, 'gateway/openai/gpt-image-1');

    const passthrough = catalog.resolveGenerationTarget({}, {}, { model: 'google-flow/Omni 1.3 Experimental' }, emptyEnv);
    assert.strictEqual(passthrough.provider, 'google-flow');
    assert.strictEqual(passthrough.model, 'Omni 1.3 Experimental');
    assert.strictEqual(passthrough.spec.isCatalogEntry, false);
    assert.deepStrictEqual(passthrough.spec.domLabels, ['Omni 1.3 Experimental']);
    console.log('  [PASS] 5-level precedence, legacy fields, <provider>/<model>, and pass-through verified.\n');

    // =========================================================================
    // Test 3: Cache Hash Invalidation on Provider / Model Switch
    // =========================================================================
    console.log('Test 3: computeShotContentHash & shouldSkipCachedVideo invalidation on model/provider switch...');
    const shotA = { id: 'shot_01', flow_prompt: 'Wide tracking shot across misty forest' };
    const hOmni12 = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Omni 1.2' });
    const hOmni12Flash = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Omni 1.2 Flash' });
    const hOmni11 = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Omni 1.1 Flash' });
    const hGateway = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'gateway', model: 'Omni 1.2 Flash' });

    assert.strictEqual(hOmni12, hOmni12Flash, 'Equivalent model aliases must produce identical content hash');
    assert.notStrictEqual(hOmni12, hOmni11, 'Switching model from Omni 1.1 Flash to Omni 1.2 must invalidate content hash');
    assert.notStrictEqual(hOmni12, hGateway, 'Switching provider must invalidate content hash');

    const cachedMp4 = path.join(tmpDir, 'cached_shot.mp4');
    const cachedHashFile = path.join(tmpDir, '.cached_shot.hash');
    fs.writeFileSync(cachedMp4, createSyntheticMp4Buffer(tmpDir, 'cached_src.mp4', 'green'));
    fs.writeFileSync(cachedHashFile, hOmni11, 'utf8');

    const skipSameModel = flow.shouldSkipCachedVideo(cachedMp4, cachedHashFile, hOmni11, false);
    assert.strictEqual(skipSameModel.skip, true);
    const skipSwitchedModel = flow.shouldSkipCachedVideo(cachedMp4, cachedHashFile, hOmni12, false);
    assert.strictEqual(skipSwitchedModel.skip, false);
    assert.strictEqual(skipSwitchedModel.reason, 'content_hash_changed');
    console.log('  [PASS] Provider/model cache hash invalidation verified.\n');

    // =========================================================================
    // Test 4: Capability Fail-Fast Guards & Multi-Provider Storyboard Routing
    // =========================================================================
    console.log('Test 4: Pre-render capability fail-fast guards & multi-provider routing...');

    // 4a. Video shot with characters/ingredients on gateway MUST fail fast
    await assert.rejects(
      () => providers.renderStoryboard({
        project_name: 'cap_fail_test',
        shots: [{ id: 'shot_01', characters: ['Hero_A'], flow_prompt: 'Test prompt' }]
      }, { provider: 'gateway', model: 'fal-ai/kling-v2', rendersDir: path.join(tmpDir, 'renders_cap') }),
      /Provider Capability Error.*video_ingredients/i
    );

    // 4b. Character sheet on gateway MUST fail fast
    await assert.rejects(
      () => providers.createCharacterAssets({
        characters: [{ name: 'Hero', portrait_prompt: 'Portrait' }]
      }, { provider: 'gateway' }),
      /Provider Capability Error.*character_sheet/i
    );

    // 4c. LLM text on google-flow MUST fail fast
    await assert.rejects(
      () => providers.generateText({ prompt: 'Hello', provider: 'google-flow' }),
      /Provider Capability Error.*llm/i
    );

    // 4d. Unknown provider MUST fail fast listing registered providers
    assert.throws(
      () => providers.resolveProvider('nonexistent-provider-xyz'),
      /google-flow.*gateway/i
    );
    console.log('  [PASS] Capability fail-fast guards verified.\n');

    // =========================================================================
    // Test 5: flow.js Generic DOM Model Selection & Preflight Unit Tests
    // =========================================================================
    console.log('Test 5: flow.js generic selectFlowModel, ensureFlowSettings & ensureVideoSettings...');

    // 5a. Image preflight MUST NOT skip when trigger shows Nano Banana Pro but Nano Banana 3 is requested
    const imgCdp = new MockFlowDomCdp({
      triggerText: '🍌 Nano Banana Pro crop_16_9 x1',
      modelTriggerText: '🍌 Nano Banana Pro arrow_drop_down',
      hasRatioDropdown: true
    });
    await flow.ensureFlowSettings({ mode: 'image', ratio: '9:16', model: 'Nano Banana 3', cdp: imgCdp });
    assert.strictEqual(imgCdp.state.dropdownOpenedCount, 1, 'Must open model dropdown to switch from Pro to Nano Banana 3');
    assert.deepStrictEqual(imgCdp.state.clickedModelIndices, [3], 'Must select index 3 (Nano Banana 3)');
    assert.strictEqual(imgCdp.state.clickedRatio, '9:16', 'Must select 9:16 via aspect ratio dropdown');
    assert.ok(imgCdp.state.triggerText.includes('Nano Banana 3'), 'Trigger must confirm Nano Banana 3');

    // Subsequent call with exact same model + ratio skips popover!
    const opensBefore = imgCdp.state.popoverOpenedCount;
    await flow.ensureFlowSettings({ mode: 'image', ratio: '9:16', model: 'nano-banana-3', cdp: imgCdp });
    assert.strictEqual(imgCdp.state.popoverOpenedCount, opensBefore, 'Matching trigger model + ratio should skip popover');

    // Backward-compatible switch back to Nano Banana Pro (even with deprecation notice suffix)
    await flow.ensureFlowSettings({ mode: 'image', ratio: '16:9', model: 'Nano Banana Pro', cdp: imgCdp });
    assert.deepStrictEqual(imgCdp.state.clickedModelIndices, [3, 0], 'Must select index 0 (Nano Banana Pro with deprecation notice)');

    // 5b. Video preflight with Omni 1.2 Flash + duration slider + backward-compatible Omni 1.1 Flash
    const vidCdp = new MockFlowDomCdp({
      triggerText: 'Video · 720p · 10 giây crop_16_9 x1',
      modelTriggerText: 'Veo 3.1 - Lite arrow_drop_down',
      hasSlider: true,
      dropdownOptions: [
        { index: 0, text: 'Omni 1.2 Flash', rawText: 'Omni 1.2 Flash' },
        { index: 1, text: 'Omni 1.1 Flash', rawText: 'Omni 1.1 Flash' },
        { index: 2, text: 'Veo 3.1 - Lite', rawText: 'Veo 3.1 - Lite' }
      ]
    });
    await flow.ensureVideoSettings({ ratio: '16:9', resolution: '720p', clipDuration: 6, duration: '6 giây', model: 'omni-1.2', cdp: vidCdp });
    assert.deepStrictEqual(vidCdp.state.clickedModelIndices, [0], 'omni-1.2 alias must select Omni 1.2 Flash');
    assert.strictEqual(vidCdp.state.sliderValue, 3, '6 seconds must map to slider value 3 (6 - 3)');

    // Backward-compatible switch to Omni 1.1 Flash when available in dropdown
    await flow.ensureVideoSettings({ ratio: '16:9', resolution: '720p', clipDuration: 10, duration: '10 giây', model: 'Omni 1.1 Flash', cdp: vidCdp });
    assert.deepStrictEqual(vidCdp.state.clickedModelIndices, [0, 1], 'Must switch to Omni 1.1 Flash and not skip due to model change');

    // 5c. Fail-fast when requested model is absent from live dropdown (lists discovered options!)
    const missingModelCdp = new MockFlowDomCdp({
      triggerText: 'Video · 720p · 10 giây crop_16_9 x1',
      modelTriggerText: 'Omni 1.2 Flash arrow_drop_down',
      dropdownOptions: [
        { index: 0, text: 'Omni 1.2 Flash', rawText: 'Omni 1.2 Flash' },
        { index: 1, text: 'Veo 3.1 - Lite', rawText: 'Veo 3.1 - Lite' }
      ]
    });
    await assert.rejects(
      () => flow.selectFlowModel(missingModelCdp, 'Omni 1.1 Flash', { modality: 'video', scope: 'overlay', dropdownWaitMs: 5, selectWaitMs: 5 }),
      /Không tìm thấy model "Omni 1\.1 Flash".*Omni 1\.2 Flash, Veo 3\.1 - Lite/
    );
    console.log('  [PASS] Generic Flow DOM selector, preflight verification, slider & fail-fast error verified.\n');

    // =========================================================================
    // Test 6: Local HTTP Mock Server Tests for gateway.js (Image, Video, LLM, SSRF, Key Redaction)
    // =========================================================================
    console.log('Test 6: gateway.js local HTTP mock server (Image, Video async poll, LLM Text+Vision, SSRF, Key Redaction)...');
    const SECRET_TEST_KEY = ['sk', 'proj', 'MockGatewaySecretKey9876543210ABCDEF'].join('-');
    const pngBuf1 = makeSolidPng(20, 120, 220);
    const pngBuf2 = makeSolidPng(220, 80, 40);
    const mp4Buf = createSyntheticMp4Buffer(tmpDir, 'mock_video_payload.mp4', 'blue');

    let pollHits = 0;
    const seenRequests = [];

    mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch {}
        seenRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: jsonBody });

        if (req.url === '/v1/images/generations' && req.method === 'POST') {
          if (jsonBody && jsonBody.prompt === 'USE_URL_MODE') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${mockServer.address().port}/media/img2.png` }] }));
            return;
          }
          if (jsonBody && jsonBody.prompt === 'TRIGGER_SECRET_LEAK_ERROR') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `Invalid key ${SECRET_TEST_KEY} with Bearer ${SECRET_TEST_KEY}` } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: pngBuf1.toString('base64') }] }));
          return;
        }

        if (req.url === '/media/img2.png') {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(pngBuf2);
          return;
        }

        if (req.url === '/v1/videos/generations' && req.method === 'POST') {
          if (jsonBody && jsonBody.prompt === 'FAIL_JOB') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'job_fail_1', status: 'queued' }));
            return;
          }
          pollHits = 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_ok_1', status: 'queued' }));
          return;
        }

        if (req.url === '/v1/videos/generations/job_ok_1' && req.method === 'GET') {
          pollHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (pollHits < 2) {
            res.end(JSON.stringify({ id: 'job_ok_1', status: 'processing' }));
          } else {
            res.end(JSON.stringify({
              id: 'job_ok_1',
              status: 'completed',
              video_url: `http://127.0.0.1:${mockServer.address().port}/media/video_ok.mp4`
            }));
          }
          return;
        }

        if (req.url === '/v1/videos/generations/job_fail_1' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_fail_1', status: 'failed', error: { message: `Policy rejected for ${SECRET_TEST_KEY}` } }));
          return;
        }

        if (req.url === '/media/video_ok.mp4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4' });
          res.end(mp4Buf);
          return;
        }

        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-mock',
            model: jsonBody.model,
            choices: [{
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: Array.isArray(jsonBody.messages[jsonBody.messages.length - 1].content)
                  ? 'VISION_OK'
                  : 'TEXT_OK'
              }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
          }));
          return;
        }

        res.writeHead(404);
        res.end('not found');
      });
    });

    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const mockBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    const mockEnv = {
      VIDEOGEN_GATEWAY_URL: mockBaseUrl,
      VIDEOGEN_GATEWAY_API_KEY: SECRET_TEST_KEY,
      VIDEOGEN_GATEWAY_TIMEOUT_MS: '15000',
      VIDEOGEN_GATEWAY_POLL_INTERVAL_MS: '20'
    };

    // 6a. SSRF & URL Security checks
    assert.throws(() => gateway.validateGatewayUrl('http://api.openai.com'), /loopback/i);
    assert.throws(() => gateway.validateGatewayUrl('file:///etc/passwd'), /giao thức/i);
    assert.throws(() => gateway.validateGatewayUrl('https://169.254.169.254/latest'), /metadata|nội bộ/i);
    assert.throws(() => gateway.validateGatewayUrl('https://10.0.0.5/v1'), /metadata|nội bộ/i);
    assert.throws(() => gateway.validateGatewayUrl('https://user:pass@gateway.example.com'), /xác thực/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('http://evil.example.com/a.mp4', mockBaseUrl), /HTTP không an toàn/i);
    assert.strictEqual(gateway.validateGatewayUrl('https://ai-gateway.vercel.sh/'), 'https://ai-gateway.vercel.sh');
    assert.strictEqual(gateway.validateGatewayUrl(mockBaseUrl), mockBaseUrl);

    // 6b. generateImage (b64_json & URL modes) via unified providers.generateImage
    const gwImg1 = path.join(tmpDir, 'gw_img_b64.png');
    const imgRes1 = await providers.generateImage({
      prompt: 'Minimalist mountain sunrise',
      outputPath: gwImg1,
      provider: 'gateway',
      model: 'openai/gpt-image-1',
      ratio: '16:9',
      env: mockEnv
    });
    assert.ok(fs.existsSync(gwImg1) && fs.statSync(gwImg1).size === pngBuf1.length);
    assert.strictEqual(imgRes1.provider, 'gateway');
    assert.strictEqual(imgRes1.model, 'openai/gpt-image-1');

    const gwImg2 = path.join(tmpDir, 'gw_img_url.png');
    await providers.generateImage({
      prompt: 'USE_URL_MODE',
      outputPath: gwImg2,
      model: 'gateway/openai/gpt-image-1',
      ratio: '9:16',
      env: mockEnv
    });
    assert.ok(fs.existsSync(gwImg2) && fs.statSync(gwImg2).size === pngBuf2.length);

    // 6c. API key MUST be redacted from error messages
    let caughtSecretErr = '';
    try {
      await providers.generateImage({
        prompt: 'TRIGGER_SECRET_LEAK_ERROR',
        outputPath: path.join(tmpDir, 'gw_err.png'),
        provider: 'gateway',
        model: 'openai/gpt-image-1',
        env: mockEnv
      });
    } catch (e) {
      caughtSecretErr = e.message;
    }
    assert.ok(caughtSecretErr.includes('HTTP 401'), 'Must propagate HTTP 401 status');
    assert.ok(!caughtSecretErr.includes(SECRET_TEST_KEY), 'API key must NEVER appear in error messages');
    assert.ok(caughtSecretErr.includes('[REDACTED]'), 'Redacted marker must replace secret key');

    // 6d. generateVideo (async submit -> processing -> completed -> ffprobe verified)
    const gwVid = path.join(tmpDir, 'gw_vid.mp4');
    const vidRes = await providers.generateVideo({
      prompt: 'Ocean waves crashing at dusk',
      outputPath: gwVid,
      provider: 'gateway',
      model: 'fal-ai/kling-v2',
      ratio: '16:9',
      resolution: '720p',
      clipDuration: 5,
      env: mockEnv
    });
    assert.ok(fs.existsSync(gwVid));
    assert.strictEqual(vidRes.probe.valid, true);
    assert.strictEqual(vidRes.probe.width, 320);
    assert.strictEqual(pollHits, 2, 'Must poll until completed');

    // 6e. generateVideo failure with redacted secret
    let caughtVidErr = '';
    try {
      await providers.generateVideo({
        prompt: 'FAIL_JOB',
        outputPath: path.join(tmpDir, 'gw_vid_fail.mp4'),
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        env: mockEnv
      });
    } catch (e) {
      caughtVidErr = e.message;
    }
    assert.ok(caughtVidErr.includes('thất bại'));
    assert.ok(!caughtVidErr.includes(SECRET_TEST_KEY), 'API key must never leak in async video failure');

    // 6f. generateText (text + multimodal vision)
    const txtRes = await providers.generateText({
      system: 'You are a concise QA helper.',
      prompt: 'Summarize this frame.',
      model: 'gateway/openai/gpt-4o-mini',
      env: mockEnv
    });
    assert.strictEqual(txtRes.text, 'TEXT_OK');
    assert.strictEqual(txtRes.provider, 'gateway');

    const visionRes = await providers.generateText({
      prompt: 'Inspect this rendered frame for artifacts.',
      images: [{ path: gwImg1 }, { url: 'https://example.invalid/frame.png' }],
      model: 'gateway/openai/gpt-4o-mini',
      env: mockEnv
    });
    assert.strictEqual(visionRes.text, 'VISION_OK');
    const lastChatReq = seenRequests.filter(r => r.url === '/v1/chat/completions').pop();
    const userContent = lastChatReq.body.messages[0].content;
    assert.ok(Array.isArray(userContent) && userContent.length === 3, 'Vision payload must contain text + 2 image_url parts');
    assert.ok(userContent[1].image_url.url.startsWith('data:image/png;base64,'), 'Local file image must be encoded as data URI');
    assert.strictEqual(userContent[2].image_url.url, 'https://example.invalid/frame.png');

    // 6g. Multi-provider renderStoryboard (custom mock provider + gateway in same storyboard)
    let customCalls = 0;
    providers.registerProvider({
      id: 'mock-local',
      name: 'Mock Local Provider',
      capabilities: { image: true, video: false, video_ingredients: false, character_sheet: false, llm: false },
      async generateImage({ outputPath }) {
        customCalls++;
        const buf = makeSolidPng(90, 90, 90);
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, buf);
        return { path: outputPath, size: buf.length, provider: 'mock-local', model: 'mock-v1' };
      }
    });
    try {
      const multiRenderDir = path.join(tmpDir, 'multi_renders');
      const multiRes = await providers.renderStoryboard({
        project_name: 'multi_prov_demo',
        shots: [
          { id: 'shot_01', type: 'image', provider: 'mock-local', model: 'mock-v1', image_prompt: 'Scene 1' },
          { id: 'shot_02', type: 'video', model: 'gateway/fal-ai/kling-v2', flow_prompt: 'Scene 2' }
        ]
      }, { rendersDir: multiRenderDir, env: mockEnv });
      assert.strictEqual(customCalls, 1);
      assert.strictEqual(multiRes.results.length, 2);
      assert.strictEqual(multiRes.results[0].status, 'rendered');
      assert.strictEqual(multiRes.results[1].status, 'rendered');
      assert.ok(fs.existsSync(path.join(multiRenderDir, 'multi_prov_demo', 'shot_01.png')));
      assert.ok(fs.existsSync(path.join(multiRenderDir, 'multi_prov_demo', 'shot_02.mp4')));
    } finally {
      providers.unregisterProvider('mock-local');
    }
    console.log('  [PASS] gateway.js image/video/llm/vision, SSRF guard, key redaction & multi-provider storyboard verified.\n');

    // =========================================================================
    // Test 7: Callers (explainer, thumbnail, doctor, CLI ./videogen providers)
    // =========================================================================
    console.log('Test 7: explainer.js, thumbnail.js, doctor.js & ./videogen providers CLI...');

    // 7a. explainer emits generic render_mode + provider + Nano Banana 3 (no hardcoded nano_banana_pro)
    const expSb = explainer.createExplainerStoryboard({
      title: 'Test Explainer Generic',
      seriesId: 'exp_generic',
      episodeId: 'ep01',
      transcriptText: 'Your brain reacts in milliseconds.'
    });
    assert.strictEqual(expSb.render_mode, 'image');
    assert.strictEqual(expSb.provider, 'google-flow');
    assert.strictEqual(expSb.image_model, 'Nano Banana 3');
    assert.strictEqual(expSb.engine, undefined, 'explainer must no longer hardcode engine: nano_banana_pro');

    // 7b. thumbnail.generateThumbnails routed through gateway provider (zero Chrome CDP needed!)
    const thumbPid = `test_gw_thumb_${Date.now()}`;
    const thumbOutDir = path.join(config.PROJECT_DIR, 'assets', 'thumbnails', thumbPid);
    const thumbDlDir = path.join(config.WIN_DOWNLOADS_DIR, `thumbnails_${thumbPid}`);
    try {
      const thumbs = await thumbnail.generateThumbnails({
        prompt: 'Bold 2D comic thumbnail',
        projectId: thumbPid,
        count: 1,
        provider: 'gateway',
        imageModel: 'openai/gpt-image-1',
        env: mockEnv
      });
      assert.strictEqual(thumbs.length, 1);
      assert.strictEqual(thumbs[0].provider, 'gateway');
      assert.ok(fs.existsSync(thumbs[0].local), 'Upscaled 1080p thumbnail JPG must exist');
    } finally {
      if (fs.existsSync(thumbOutDir)) fs.rmSync(thumbOutDir, { recursive: true, force: true });
      if (fs.existsSync(thumbDlDir)) fs.rmSync(thumbDlDir, { recursive: true, force: true });
    }

    // 7c. doctor.checkOptionalProviders & Zero-Leak gateway key pattern detection
    const gwHealth = await gateway.healthCheck({ env: mockEnv });
    assert.strictEqual(gwHealth.ready, true);
    assert.strictEqual(gwHealth.hasApiKey, true);
    assert.ok(!JSON.stringify(gwHealth).includes(SECRET_TEST_KEY), 'healthCheck must never expose API key');

    const unconfHealth = await gateway.healthCheck({ env: {} });
    assert.strictEqual(unconfHealth.configured, false);
    assert.strictEqual(unconfHealth.status, 'unconfigured');

    const leakPatterns = doctor.buildLeakPatterns(config.PROJECT_DIR);
    assert.ok(leakPatterns.some(p => p.regex.test(SECRET_TEST_KEY)), 'doctor Zero-Leak must detect sk-proj-* gateway key patterns');
    assert.ok(leakPatterns.some(p => p.regex.test(['vck', '0123456789abcdefghijkl'].join('_'))), 'doctor Zero-Leak must detect Vercel AI Gateway key patterns');

    // 7d. CLI `./videogen providers` runs cleanly and never leaks API key
    const cliPath = path.join(config.PROJECT_DIR, 'videogen');
    const provOut = execFileSync(process.execPath, [cliPath, 'providers'], {
      encoding: 'utf8',
      env: { ...process.env, ...mockEnv }
    });
    assert.ok(provOut.includes('google-flow'), './videogen providers must list google-flow');
    assert.ok(provOut.includes('gateway'), './videogen providers must list gateway');
    assert.ok(provOut.includes('nano-banana-3'), './videogen providers must display default image model');
    assert.ok(provOut.includes('omni-1.2'), './videogen providers must display default video model');
    assert.ok(!provOut.includes(SECRET_TEST_KEY), './videogen providers must NEVER print VIDEOGEN_GATEWAY_API_KEY');
    console.log('  [PASS] explainer, thumbnail, doctor & ./videogen providers CLI verified.\n');

    console.log('=== ALL UNIFIED PROVIDER REGISTRY & FLOW MODELS TESTS PASSED ===');
  } finally {
    if (mockServer) {
      await new Promise(resolve => mockServer.close(resolve));
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] Provider registry & models test suite failed:', err);
  process.exit(1);
});

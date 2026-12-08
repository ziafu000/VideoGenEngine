const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../engine/config');
const flow = require('../engine/flow');

console.log('=== RUNNING FLOW MEDIA & VIDEO REFERENCE INGREDIENTS TEST SUITE ===\n');

function createSyntheticMp4(outPath, pattern = 'testsrc', duration = 1.2) {
  const src = pattern === 'smptebars'
    ? `smptebars=duration=${duration}:size=640x360:rate=24`
    : `testsrc=duration=${duration}:size=640x360:rate=24`;
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', src,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
}

class MockCDPClient extends EventEmitter {
  constructor(scenario = {}) {
    super();
    this.scenario = scenario;
    this.calls = [];
    this.evalIndex = 0;
    this.pollCount = 0;
    this.closedCount = 0;
    this.interceptStates = [];
    this.fileInputCalls = [];
    this.overlayOpen = true;
  }

  isOpen() { return true; }
  retain() { return this; }
  close() { this.closedCount++; }

  async send(method, params = {}) {
    this.calls.push({ method, params });
    if (method === 'Page.setInterceptFileChooserDialog') {
      this.interceptStates.push(Boolean(params.enabled));
      return {};
    }
    if (method === 'Runtime.evaluate' && params.userGesture) {
      if (this.scenario.emitFileChooser !== false) {
        setTimeout(() => {
          this.emit('Page.fileChooserOpened', {
            frameId: 'frame-1',
            mode: 'selectSingle',
            backendNodeId: this.scenario.backendNodeId || 4242
          });
        }, 5);
      }
      return { result: { value: { clicked: true, label: 'Tải nội dung...' } } };
    }
    if (method === 'DOM.getDocument') {
      return { root: { nodeId: 1 } };
    }
    if (method === 'DOM.querySelector') {
      return { nodeId: this.scenario.fallbackInputNodeId || 777 };
    }
    if (method === 'DOM.setFileInputFiles') {
      this.fileInputCalls.push(params);
      return {};
    }
    return {};
  }

  async evaluate(expr) {
    this.calls.push({ method: 'evaluate', expr: String(expr).slice(0, 80) });

    // 1. Open picker button
    if (expr.includes('add-menu-trigger')) {
      return { opened: true };
    }
    // 2. Tab listing
    if (expr.includes('[role="tab"]') && expr.includes('ariaLabel')) {
      return [
        { index: 0, text: 'Tất cả', ariaLabel: '' },
        { index: 1, text: 'Video', ariaLabel: '' },
        { index: 2, text: 'Hình ảnh', ariaLabel: '' },
        { index: 3, text: 'Nhân vật', ariaLabel: '' },
        { index: 4, text: 'Tệp tải lên', ariaLabel: '' }
      ];
    }
    // 3. Click tab
    if (expr.includes('.cdk-overlay-pane [role="tab"]') && expr.includes('el.click()')) {
      return true;
    }
    // 4. Overlay option descriptors
    if (expr.includes('character-tile-container') && expr.includes('ariaLabel')) {
      return this.scenario.existingOptions || [];
    }
    // 5. Click matched overlay option
    if (expr.includes('scrollIntoView') && expr.includes('el.click()')) {
      return true;
    }
    // 6. Reuse click insert
    if (expr.includes('reused: true')) {
      return { ok: true, reused: true, name: 'reused_clip', chips: ['reused_clip'] };
    }
    // 7. Polling spinners + error snackbar + insert button enabled
    if (expr.includes('mat-progress-spinner') && expr.includes('insertEnabled')) {
      this.pollCount++;
      if (this.scenario.snackbarError) {
        return { errorText: this.scenario.snackbarError };
      }
      const readyAt = this.scenario.readyAtPoll || 2;
      if (this.pollCount < readyAt) {
        return { errorText: null, hasSpinner: true, insertFound: true, insertEnabled: false };
      }
      return { errorText: null, hasSpinner: false, insertFound: true, insertEnabled: true };
    }
    // 8. Final attach & chip verify
    if (expr.includes('insert_button_unavailable')) {
      return { ok: true, name: this.scenario.chipName || 'shot_01_previz', chips: [this.scenario.chipName || 'shot_01_previz'] };
    }
    // 9. Dismiss overlay check
    if (expr.includes('Tải nội dung') && expr.includes('.some')) {
      const wasOpen = this.overlayOpen;
      this.overlayOpen = false;
      return wasOpen;
    }
    return true;
  }
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-flow-media-test-'));
  try {
    // Test 1: Backward-compatible string & typed ingredient normalization + resolution
    console.log('Test 1: normalizeIngredientSpec & resolveShotIngredients...');
    const sampleVid = path.join(tmpDir, 'ref_motion.mp4');
    const sampleImg = path.join(tmpDir, 'ref_frame.png');
    createSyntheticMp4(sampleVid, 'navy', 1.0);
    fs.writeFileSync(sampleImg, Buffer.alloc(256, 0x89));

    const legacyStr = flow.normalizeIngredientSpec('Hero_A');
    assert.deepStrictEqual(legacyStr, {
      type: 'character',
      name: 'Hero_A',
      path: null,
      filename: null,
      reuseExisting: true
    });

    const typedVideo = flow.normalizeIngredientSpec({ type: 'video', path: sampleVid });
    assert.strictEqual(typedVideo.type, 'video');
    assert.strictEqual(typedVideo.path, sampleVid);
    assert.strictEqual(typedVideo.name, 'ref_motion');
    assert.strictEqual(typedVideo.filename, 'ref_motion.mp4');

    const typedImage = flow.normalizeIngredientSpec({ type: 'image', path: sampleImg, name: 'StyleRef' });
    assert.strictEqual(typedImage.type, 'image');
    assert.strictEqual(typedImage.name, 'StyleRef');
    assert.strictEqual(typedImage.path, sampleImg);

    assert.throws(() => flow.normalizeIngredientSpec({ type: 'video', path: path.join(tmpDir, 'bad.txt') }), /không được hỗ trợ/i);
    assert.throws(() => flow.normalizeIngredientSpec({ type: 'image', path: path.join(tmpDir, 'bad.mp4') }), /không được hỗ trợ/i);
    assert.throws(() => flow.normalizeIngredientSpec({ type: 'audio', name: 'x' }), /không được hỗ trợ/i);

    // Legacy characters[] fallback
    const legacyShotIngs = flow.resolveShotIngredients({ id: 'shot_01', characters: ['CharA', 'CharB'] });
    assert.strictEqual(legacyShotIngs.length, 2);
    assert.strictEqual(legacyShotIngs[0].type, 'character');
    assert.strictEqual(legacyShotIngs[0].name, 'CharA');

    // reference_video explicit path prepends ahead of ingredients[]
    const combinedIngs = flow.resolveShotIngredients({
      id: 'shot_01',
      reference_video: sampleVid,
      ingredients: ['CharA', { type: 'image', path: sampleImg }]
    });
    assert.strictEqual(combinedIngs.length, 3);
    assert.strictEqual(combinedIngs[0].type, 'video');
    assert.strictEqual(combinedIngs[0].path, sampleVid);
    assert.strictEqual(combinedIngs[1].type, 'character');
    assert.strictEqual(combinedIngs[2].type, 'image');

    // reference_video: "auto" resolution & missing-file failure
    const fakeRendersDir = path.join(tmpDir, 'renders');
    assert.throws(() => {
      flow.resolveShotIngredients(
        { id: 'shot_01', reference_video: 'auto' },
        { sb: { project_name: 'demo_ep' }, rendersDir: fakeRendersDir }
      );
    }, /Không tìm thấy video 3D previz tự động/i);

    const autoPrevizPath = path.join(fakeRendersDir, 'demo_ep', 'previz', 'shot_01_previz.mp4');
    fs.mkdirSync(path.dirname(autoPrevizPath), { recursive: true });
    fs.copyFileSync(sampleVid, autoPrevizPath);
    const autoIngs = flow.resolveShotIngredients(
      { id: 'shot_01', reference_video: 'auto' },
      { sb: { project_name: 'demo_ep' }, rendersDir: fakeRendersDir }
    );
    assert.strictEqual(autoIngs.length, 1);
    assert.strictEqual(autoIngs[0].type, 'video');
    assert.strictEqual(autoIngs[0].path, autoPrevizPath);
    console.log('  [PASS] Ingredient normalization, legacy compatibility & reference_video: "auto" verified.\n');

    // Test 2: Content hash invalidation when previz reference file changes
    console.log('Test 2: computeShotContentHash & shouldSkipCachedVideo invalidation...');
    const shotObj = { id: 'shot_01', flow_prompt: 'Test cinematic orbit' };
    const hash1 = flow.computeShotContentHash(shotObj, { isShotImage: false, resolution: '720p', ingredients: autoIngs });

    const outVideo = path.join(tmpDir, 'shot_01.mp4');
    const hashFile = path.join(tmpDir, '.shot_01.hash');
    fs.copyFileSync(sampleVid, outVideo);
    fs.writeFileSync(hashFile, hash1, 'utf8');

    const skipSame = flow.shouldSkipCachedVideo(outVideo, hashFile, hash1, true);
    assert.strictEqual(skipSame.skip, true, 'Unchanged media reference must hit cache');

    // Overwrite previz with a different synthetic video -> hash MUST change & invalidate cache
    createSyntheticMp4(autoPrevizPath, 'smptebars', 1.4);
    const hash2 = flow.computeShotContentHash(shotObj, { isShotImage: false, resolution: '720p', ingredients: autoIngs });
    assert.notStrictEqual(hash1, hash2, 'Updating previz file must change contentHash');

    const skipChanged = flow.shouldSkipCachedVideo(outVideo, hashFile, hash2, true);
    assert.strictEqual(skipChanged.skip, false, 'Changed media reference must invalidate video cache');
    assert.strictEqual(skipChanged.reason, 'media_ingredient_changed');
    console.log('  [PASS] Media ingredient fingerprint invalidates cache cleanly on update.\n');

    // Test 3: Bilingual tab matching & multi-type exact option matching
    console.log('Test 3: matchIngredientTabLabel & matchExactIngredientOption (video/image/character)...');
    assert.strictEqual(flow.matchIngredientTabLabel('Tất cả', 'all'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('All', 'all'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Video', 'video'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Videos', 'video'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Hình ảnh', 'image'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Images', 'image'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Nhân vật', 'character'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Characters', 'character'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Tệp tải lên', 'upload'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Uploads', 'upload'), true);
    assert.strictEqual(flow.matchIngredientTabLabel('Video', 'image'), false);

    const mixedOptions = [
      { role: 'option', text: 'shot_01_previz_v2 Video' },
      { role: 'option', text: 'shot_01_previz Video' },
      { role: 'option', text: 'style_ref_alt Hình ảnh' },
      { role: 'option', text: 'style_ref Hình ảnh' },
      { role: 'option', text: 'Hero Nhân vật' }
    ];

    const vidHit = flow.matchExactIngredientOption(mixedOptions, 'shot_01_previz.mp4', { type: 'video' });
    assert.ok(vidHit, 'Must match exact video stem + Video suffix');
    assert.strictEqual(vidHit.text, 'shot_01_previz Video', 'Must not match _v2 variant');

    const imgHit = flow.matchExactIngredientOption(mixedOptions, 'style_ref.png', { type: 'image' });
    assert.ok(imgHit, 'Must match exact image stem + Hình ảnh suffix');
    assert.strictEqual(imgHit.text, 'style_ref Hình ảnh', 'Must not match _alt variant');

    assert.strictEqual(flow.matchExactIngredientOption(mixedOptions, 'shot_01', { type: 'video' }), null, 'Prefix must never match');
    assert.strictEqual(flow.matchExactIngredientOption(mixedOptions, 'Hero', { type: 'video' }), null, 'Character option must not match video query');
    console.log('  [PASS] Bilingual tab labels & typed exact ingredient option matching verified.\n');

    // Test 4: Mocked CDP uploadMediaIngredient state machine
    console.log('Test 4: Mocked CDP uploadMediaIngredient (intercept, spinner wait, reuse, fallback, snackbar error, cleanup)...');

    // 4a. Reject corrupt video before touching CDP
    const corruptVid = path.join(tmpDir, 'corrupt.mp4');
    fs.writeFileSync(corruptVid, 'not a real video', 'utf8');
    await assert.rejects(
      () => flow.uploadMediaIngredient(corruptVid, { type: 'video', cdp: new MockCDPClient() }),
      /không hợp lệ hoặc bị hỏng/i
    );

    // 4b. Normal upload via Page.fileChooserOpened -> DOM.setFileInputFiles -> spinner poll -> attach -> cleanup
    const mockUpload = new MockCDPClient({ readyAtPoll: 3, backendNodeId: 9001, chipName: 'ref_motion' });
    const uploadRes = await flow.uploadMediaIngredient(sampleVid, {
      type: 'video',
      reuseExisting: false,
      timeoutSec: 10,
      pollIntervalMs: 15,
      cdp: mockUpload
    });
    assert.strictEqual(uploadRes.ok, true);
    assert.strictEqual(uploadRes.reused, false);
    assert.strictEqual(mockUpload.fileInputCalls.length, 1);
    assert.strictEqual(mockUpload.fileInputCalls[0].backendNodeId, 9001);
    assert.strictEqual(mockUpload.pollCount, 3, 'Must poll until spinner clears and button enables');
    assert.deepStrictEqual(mockUpload.interceptStates, [true, false], 'Must enable and deterministically disable fileChooser intercept in finally');
    assert.strictEqual(mockUpload.listenerCount('Page.fileChooserOpened'), 0, 'Must clean up Page.fileChooserOpened listener in finally');
    assert.ok(uploadRes.chips.includes('ref_motion'));

    // 4c. Fallback to DOM.querySelector('input[type="file"]') when no fileChooserOpened fires
    const mockFallback = new MockCDPClient({ emitFileChooser: false, fallbackInputNodeId: 8080, readyAtPoll: 1, chipName: 'ref_motion' });
    const fbRes = await flow.uploadMediaIngredient(sampleVid, {
      type: 'video',
      reuseExisting: false,
      timeoutSec: 10,
      pollIntervalMs: 15,
      cdp: mockFallback
    });
    assert.strictEqual(fbRes.ok, true);
    assert.strictEqual(mockFallback.fileInputCalls.length, 1);
    assert.strictEqual(mockFallback.fileInputCalls[0].nodeId, 8080);
    assert.deepStrictEqual(mockFallback.interceptStates, [true, false]);

    // 4d. Reuse existing uploaded item when present
    const mockReuse = new MockCDPClient({
      existingOptions: [{ index: 0, role: 'option', text: 'ref_motion Video', ariaLabel: '' }]
    });
    const reuseRes = await flow.uploadMediaIngredient(sampleVid, {
      type: 'video',
      reuseExisting: true,
      pollIntervalMs: 15,
      cdp: mockReuse
    });
    assert.strictEqual(reuseRes.ok, true);
    assert.strictEqual(reuseRes.reused, true);
    assert.strictEqual(mockReuse.fileInputCalls.length, 0, 'Reusing existing option must skip file upload');

    // 4e. Early error snackbar detection + guaranteed intercept cleanup
    const mockErr = new MockCDPClient({ snackbarError: 'Unsupported video format / Upload failed' });
    await assert.rejects(
      () => flow.uploadMediaIngredient(sampleVid, {
        type: 'video',
        reuseExisting: false,
        timeoutSec: 10,
        pollIntervalMs: 15,
        cdp: mockErr
      }),
      /từ chối tải lên/i
    );
    assert.deepStrictEqual(mockErr.interceptStates, [true, false], 'Must still disable intercept in finally on upload error');
    assert.strictEqual(mockErr.listenerCount('Page.fileChooserOpened'), 0);

    // 4f. addIngredient delegates typed local media object to uploadMediaIngredient
    const mockDelegate = new MockCDPClient({ readyAtPoll: 1, chipName: 'ref_motion' });
    const delRes = await flow.addIngredient({ type: 'video', path: sampleVid, reuseExisting: false }, {
      cdp: mockDelegate,
      pollIntervalMs: 15
    });
    assert.strictEqual(delRes.ok, true);
    assert.strictEqual(mockDelegate.fileInputCalls.length, 1);

    console.log('  [PASS] Mocked CDP upload state machine, fallback, reuse, error abort & cleanup verified.\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== ALL FLOW MEDIA & VIDEO REFERENCE INGREDIENTS TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] Flow media ingredients test suite failed:', err);
  process.exit(1);
});

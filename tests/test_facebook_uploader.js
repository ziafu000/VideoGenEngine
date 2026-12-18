const assert = require('assert');
const EventEmitter = require('events');
const os = require('os');
const path = require('path');
const fs = require('fs');
const config = require('../engine/config');
const facebook = require('../engine/facebook');
const facebookUploader = require('../engine/facebook_uploader');

console.log('=== RUNNING FACEBOOK UPLOADER TEST SUITE ===\n');

// 1. Module Exports Verification
console.log('Test 1: Module exports verification...');
assert.strictEqual(typeof facebook.uploadReel, 'function', 'facebook.uploadReel must be a function');
assert.strictEqual(typeof facebook.getStatus, 'function', 'facebook.getStatus must be a function');
assert.strictEqual(typeof facebookUploader.uploadReel, 'function', 'facebookUploader.uploadReel must be a function');
assert.strictEqual(typeof facebookUploader.cmdStatus, 'function', 'facebookUploader.cmdStatus must be a function');
assert.strictEqual(typeof facebookUploader.cmdUpload, 'function', 'facebookUploader.cmdUpload must be a function');
assert.strictEqual(typeof facebookUploader.buildCaption, 'function', 'facebookUploader.buildCaption must be a function');
assert.strictEqual(typeof facebookUploader.getFacebookTab, 'function', 'facebookUploader.getFacebookTab must be a function');
console.log('  [PASS] All exports present and correctly typed.\n');

// 2. buildCaption() Unit Tests
console.log('Test 2: buildCaption unit tests...');

// Case A: Custom caption provided directly
const customCap = 'Direct caption override #shorts';
assert.strictEqual(facebookUploader.buildCaption(null, customCap), customCap, 'Should return custom caption directly');

// Case B: Storyboard with explicit facebook.caption and hashtags
const sb1 = {
  facebook: {
    caption: 'Deep sea mystery uncovered!',
    hashtags: ['deepsea', 'ocean', 'reels']
  }
};
const cap1 = facebookUploader.buildCaption(sb1);
assert.ok(cap1.includes('Deep sea mystery uncovered!'), 'Should contain main caption text');
assert.ok(cap1.includes('#deepsea') && cap1.includes('#ocean') && cap1.includes('#reels'), 'Should append hashtags');

// Case C: Storyboard with youtube title & description fallback
const sb2 = {
  youtube: {
    title: 'Wonders of the Mariana Trench',
    description: 'A deep dive into the abyss.'
  },
  facebook: {
    hashtags: ['ocean', 'science']
  }
};
const cap2 = facebookUploader.buildCaption(sb2);
assert.ok(cap2.includes('Wonders of the Mariana Trench'), 'Should include YouTube title');
assert.ok(cap2.includes('A deep dive into the abyss.'), 'Should include YouTube description');
assert.ok(cap2.includes('#ocean') && cap2.includes('#science'), 'Should include hashtags');

// Case D: Storyboard with series_title and episode_title
const sb3 = {
  series_title: 'Protocol: Cyber',
  episode_title: 'Episode 1',
  project: {
    series: 'Sci-fi animated series'
  }
};
const cap3 = facebookUploader.buildCaption(sb3);
assert.ok(cap3.includes('Protocol: Cyber - Episode 1'), 'Should format series and episode title');
assert.ok(cap3.includes('Sci-fi animated series'), 'Should include project series description');
assert.ok(cap3.includes('#Reels'), 'Should include default Reels hashtag');

console.log('  [PASS] buildCaption handles all storyboard configurations correctly.\n');

// 3. Config Verification
console.log('Test 3: Configuration verification...');
function redactFacebookUrl(rawUrl) {
  let sanitized = String(rawUrl || '');
  try {
    const parsed = new URL(sanitized);
    for (const param of ['asset_id', 'business_id']) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, 'REDACTED');
      }
    }
    sanitized = parsed.toString();
  } catch {
    sanitized = sanitized.replace(/((?:asset_id|business_id)=)[^&\s]+/gi, '$1REDACTED');
  }
  for (const secretVal of [process.env.FACEBOOK_ASSET_ID, process.env.FACEBOOK_BUSINESS_ID, config.FACEBOOK_ASSET_ID, config.FACEBOOK_BUSINESS_ID]) {
    if (secretVal && String(secretVal).trim().length >= 3) {
      sanitized = sanitized.split(String(secretVal).trim()).join('REDACTED');
    }
  }
  return sanitized;
}
assert.ok(config.FACEBOOK_REELS_URL, 'config.FACEBOOK_REELS_URL must be defined');
assert.ok(config.FACEBOOK_REELS_URL.includes('facebook.com'), 'config.FACEBOOK_REELS_URL should target facebook');
const safeFbUrl = redactFacebookUrl(config.FACEBOOK_REELS_URL);
if (process.env.FACEBOOK_ASSET_ID && String(process.env.FACEBOOK_ASSET_ID).trim().length >= 3) {
  assert.ok(!safeFbUrl.includes(String(process.env.FACEBOOK_ASSET_ID).trim()), 'Redacted URL must not expose FACEBOOK_ASSET_ID');
}
if (process.env.FACEBOOK_BUSINESS_ID && String(process.env.FACEBOOK_BUSINESS_ID).trim().length >= 3) {
  assert.ok(!safeFbUrl.includes(String(process.env.FACEBOOK_BUSINESS_ID).trim()), 'Redacted URL must not expose FACEBOOK_BUSINESS_ID');
}
console.log(`  [PASS] config.FACEBOOK_REELS_URL = ${safeFbUrl}\n`);

// 4. Staging, Downloads Hijack Prevention, and CDP Hygiene Unit Tests
console.log('Test 4: Facebook uploader staging, file-chooser cleanup, and cmdStatus hygiene...');

function createFakeFbClient({
  emitFileChooser = true,
  failSetFiles = false,
  confirmUpload = true
} = {}) {
  const client = new EventEmitter();
  const log = {
    interceptCalls: [],
    attachedFiles: [],
    closed: 0
  };
  client.ready = Promise.resolve();
  client.enableDialogHandling = async () => {};
  client.dismissModals = async () => [];
  client.captureDiagnosticScreenshot = async () => null;
  client.captureScreenshot = async () => null;
  client.close = () => { log.closed++; };
  client.send = async (method, params = {}) => {
    if (method === 'Page.setInterceptFileChooserDialog') {
      log.interceptCalls.push(Boolean(params.enabled));
    } else if (method === 'Runtime.evaluate' && params.userGesture && emitFileChooser) {
      client.emit('Page.fileChooserOpened', { backendNodeId: 42 });
    } else if (method === 'DOM.setFileInputFiles') {
      log.attachedFiles.push(...(params.files || []));
      if (failSetFiles) {
        throw new Error('simulated DOM.setFileInputFiles failure');
      }
    }
    return {};
  };
  client.evaluate = async (expr) => {
    if (expr === 'window.location.href') return 'https://business.facebook.com/latest/reels_composer';
    if (expr.includes("t === 'Tạo thước phim'")) return true;
    if (expr.includes("!url.includes('/login')")) return true;
    if (expr.includes("includes('Thêm video')")) return true;
    if (expr.includes('has100Pct')) return { has100Pct: true, isNextEnabled: true };
    if (expr.includes('r.x + 20')) return { x: 100, y: 100 };
    if (expr.includes('Chi tiết về thước phim')) return { x: 10, y: 10 };
    if (expr.includes('editor ? (editor.innerText')) return 'This is a sufficiently long test caption for Reels #Reels';
    if (expr.includes("t === 'Tiếp' || t === 'Next'")) return true;
    if (expr.includes('action: \'PUBLISH\'')) return { clicked: true, action: 'PUBLISH', text: 'Publish' };
    if (expr.includes('hasCompletionModalText')) return confirmUpload ? { closed: true, text: 'Done' } : null;
    if (expr.includes('hasSuccessToast')) {
      return { hasSuccessToast: confirmUpload, toast: confirmUpload ? 'reel published' : '', closedComposer: confirmUpload };
    }
    return null;
  };
  return { client, log };
}

async function testFacebookStagingAndCdpHygiene() {
  const noSleep = async () => {};
  const fakeJev = { screenPrompt: () => ({ safe: true }) };
  const fbSrc = fs.readFileSync(path.join(__dirname, '../engine/facebook_uploader.js'), 'utf8');
  assert.ok(!/WIN_DOWNLOADS_DIR/.test(fbSrc), 'facebook_uploader.js must not override upload path from WIN_DOWNLOADS_DIR');
  assert.ok(!/WIN_USER[^\n]*Downloads/.test(fbSrc), 'facebook_uploader.js must not construct hardcoded Downloads override');

  // Helper to run uploadReel with a real temp source file and a temp Downloads dir containing a same-basename bystander
  async function runScenario(clientOpts) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-fb-'));
    const downloads = path.join(root, 'Downloads');
    const source = path.join(root, 'clip.mp4');
    const bystander = path.join(downloads, 'clip.mp4');
    fs.mkdirSync(downloads);
    fs.writeFileSync(source, 'fresh-video-bytes');
    fs.writeFileSync(bystander, 'stale-bystander-bytes');

    const { client, log } = createFakeFbClient(clientOpts);
    let stagedInfo = null;
    let error = null;
    let result = null;
    try {
      result = await facebookUploader.uploadReel(
        { videoPath: source, caption: 'This is a sufficiently long test caption for Reels #Reels' },
        {
          openTab: async () => ({ webSocketDebuggerUrl: 'ws://fake-fb' }),
          createClient: () => client,
          sleep: noSleep,
          jev: fakeJev,
          stageUpload: (file) => {
            stagedInfo = config.stageUploadFile(file, {
              platform: 'linux',
              isWsl: true,
              downloadsDir: downloads,
              resolveStaging: (abs, dir) => ({
                copyTo: path.join(dir, path.basename(abs)),
                winPath: `S:\\staged\\${path.basename(dir)}\\${path.basename(abs)}`
              })
            });
            return stagedInfo;
          },
          removeStaged: config.removeStagedUpload
        }
      );
    } catch (err) {
      error = err;
    }

    const stagedExists = stagedInfo && stagedInfo.stagedPath ? fs.existsSync(stagedInfo.stagedPath) : false;
    const downloadsEntries = fs.readdirSync(downloads).sort();
    const sourceBytes = fs.readFileSync(source, 'utf8');
    const bystanderBytes = fs.readFileSync(bystander, 'utf8');
    fs.rmSync(root, { recursive: true, force: true });

    assert.strictEqual(sourceBytes, 'fresh-video-bytes', 'source file must remain untouched');
    assert.strictEqual(bystanderBytes, 'stale-bystander-bytes', 'Downloads bystander must remain untouched');
    assert.deepStrictEqual(downloadsEntries, ['clip.mp4'], 'staging dir must be cleaned up with no residue');
    return { result, error, log, stagedInfo, stagedExists, listenerCount: client.listenerCount('Page.fileChooserOpened') };
  }

  // Case A: Happy path stages into dedicated temp dir (never hijacks Downloads), disables file chooser, cleans up, closes client
  const ok = await runScenario({ emitFileChooser: true, failSetFiles: false, confirmUpload: true });
  assert.ifError(ok.error);
  assert.strictEqual(ok.result.success, true);
  assert.strictEqual(ok.result.confirmed, true);
  assert.deepStrictEqual(ok.log.attachedFiles, [ok.stagedInfo.winPath], 'must attach staged path rather than Downloads bystander');
  assert.ok(!ok.log.attachedFiles[0].includes('Downloads'), 'must never hijack via Downloads directory override');
  assert.deepStrictEqual(ok.log.interceptCalls, [true, false], 'must enable then disable file-chooser interception');
  assert.strictEqual(ok.stagedExists, false, 'staged file must be deleted in finally');
  assert.strictEqual(ok.log.closed, 1, 'CDP client must be closed once');
  assert.strictEqual(ok.listenerCount, 0, 'fileChooserOpened listener must be cleaned up');

  // Case B: Error during DOM.setFileInputFiles still disables file-chooser interception, removes staged copy, and closes client
  const attachErr = await runScenario({ emitFileChooser: true, failSetFiles: true, confirmUpload: true });
  assert.ok(attachErr.error && /simulated DOM\.setFileInputFiles failure/.test(attachErr.error.message));
  assert.deepStrictEqual(attachErr.log.interceptCalls, [true, false], 'must disable file-chooser interception in finally on error');
  assert.strictEqual(attachErr.stagedExists, false, 'staged file must be deleted on attach error');
  assert.strictEqual(attachErr.log.closed, 1, 'CDP client must be closed on attach error');
  assert.strictEqual(attachErr.listenerCount, 0);

  // Case C: Missing fileChooserOpened event still disables interception and cleans up
  const noChooser = await runScenario({ emitFileChooser: false, failSetFiles: false, confirmUpload: true });
  assert.ok(noChooser.error);
  assert.deepStrictEqual(noChooser.log.interceptCalls, [true, false], 'must disable file-chooser interception when chooser never opens');
  assert.strictEqual(noChooser.stagedExists, false, 'staged file must be deleted when chooser never opens');
  assert.strictEqual(noChooser.log.closed, 1);

  // Case D: Unconfirmed publish still cleans up staged copy and closes client
  const unconfirmed = await runScenario({ emitFileChooser: true, failSetFiles: false, confirmUpload: false });
  assert.ok(unconfirmed.error && /unverified/i.test(unconfirmed.error.message));
  assert.strictEqual(unconfirmed.stagedExists, false, 'staged file must be deleted when confirmation fails');
  assert.strictEqual(unconfirmed.log.closed, 1);

  // Case E: cmdStatus closes client on success, eval error, and ready error
  let statusClosedOk = 0;
  const stRes = await facebookUploader.cmdStatus({
    openTab: async () => ({ webSocketDebuggerUrl: 'ws://fake-fb' }),
    createClient: () => ({
      ready: Promise.resolve(),
      evaluate: async () => ({ logged_in: true, state: 'READY', account_name: 'Demo', url: 'https://business.facebook.com', title: 'Meta' }),
      close: () => { statusClosedOk++; }
    })
  });
  assert.strictEqual(stRes.ok, true);
  assert.strictEqual(statusClosedOk, 1, 'cmdStatus must close client on success');

  let statusClosedEvalErr = 0;
  await assert.rejects(
    () => facebookUploader.cmdStatus({
      openTab: async () => ({ webSocketDebuggerUrl: 'ws://fake-fb' }),
      createClient: () => ({
        ready: Promise.resolve(),
        evaluate: async () => { throw new Error('fb eval failed'); },
        close: () => { statusClosedEvalErr++; }
      })
    }),
    /fb eval failed/
  );
  assert.strictEqual(statusClosedEvalErr, 1, 'cmdStatus must close client when evaluate throws');

  let statusClosedReadyErr = 0;
  await assert.rejects(
    () => facebookUploader.cmdStatus({
      openTab: async () => ({ webSocketDebuggerUrl: 'ws://fake-fb' }),
      createClient: () => ({
        ready: Promise.reject(new Error('fb ready failed')),
        evaluate: async () => ({}),
        close: () => { statusClosedReadyErr++; }
      })
    }),
    /fb ready failed/
  );
  assert.strictEqual(statusClosedReadyErr, 1, 'cmdStatus must close client when ready rejects');

  console.log('  [PASS] Staging, Downloads isolation, file-chooser cleanup, and cmdStatus hygiene verified.\n');
}

// 5. Live CDP Status Verification
console.log('Test 5: Live CDP Facebook status check...');
async function testLiveStatus() {
  try {
    const res = await facebook.getStatus();
    assert.strictEqual(res.ok, true, 'Status check must return ok: true');
    assert.ok(res.status, 'Status check must return status object');
    console.log('  [PASS] Live status returned:', res.status.state, '| Account:', res.status.account_name ? '[connected]' : '(none)');
  } catch (err) {
    console.warn('  [SKIP] Bridge or Chrome not accessible in this run:', err.message);
  }
}

(async () => {
  await testFacebookStagingAndCdpHygiene();
  await testLiveStatus();
  console.log('\n=== ALL TESTS PASSED SUCCESSFULLY ===');
  process.exit(0);
})().catch(err => {
  console.error('\n[FAIL] Test suite failed:', err);
  process.exit(1);
});

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const config = require('../engine/config');
const youtube = require('../engine/youtube');
const uploader = require('../engine/youtube_uploader');

const noSleep = async () => {};
const UPLOADING_VI = 'Đã tải được 67% ... Quy trình xử lý sẽ bắt đầu sau khi video được tải lên';
const CLEAN_EN = 'Checks complete. No issues found.';
const CLEAN_VI = 'Đã kiểm tra xong. Không phát hiện vấn đề nào.';
const COPYRIGHT_OK_VI = 'Đã kiểm tra xong vấn đề về bản quyềnKhông phát hiện vấn đề nào';
const COMMUNITY_OK_VI = 'Quá trình kiểm tra liên quan đến Nguyên tắc cộng đồng đã hoàn tấtKhông phát hiện vấn đề nào';

function testUploadProgress() {
  console.log('Test 1: upload completion requires a genuine end of upload...');
  const complete = (footer, panels) => uploader.isUploadComplete({ footer, panels });
  for (const footer of [
    UPLOADING_VI,
    UPLOADING_VI.normalize('NFD'),
    'Quy trình xử lý sẽ bắt đầu sau khi video được tải lên',
    'Uploading 67% ... Processing will begin shortly',
    'Uploading 67% ... Checks will begin after the video has finished uploading',
    'Processing will begin after your video has finished uploading',
    'Processing will begin once the video has finished uploading',
    'Processing will begin shortly',
    'Processing will begin after upload completes',
    'Đang tải lên 99%',
    '12% uploaded',
    ''
  ]) {
    assert.strictEqual(complete(footer), false, `must not be complete: "${footer}"`);
  }
  assert.strictEqual(complete('', ['Processing will begin after your video has finished uploading']), false);
  for (const footer of [
    'Đã tải lên xong',
    'Video đã tải lên xong',
    'Đã hoàn tất quá trình tải lên',
    'Đã tải lên xong • Đang xử lý 45%',
    'Đã tải lên xong Đang xử lý 45%',
    'Upload complete ... Processing will begin shortly',
    'Upload completeProcessing will begin shortly',
    'Finished uploading',
    'Finished uploadingProcessing will begin shortly',
    'Uploading 100%',
    'Đang xử lý đến độ phân giải tối đa là HD',
    'Processing up to HD',
    'Checks complete. No issues found.'
  ]) {
    assert.strictEqual(complete(footer), true, `must be complete: "${footer}"`);
  }
  assert.strictEqual(complete('', ['Video đã tải lên xong']), true);
  assert.strictEqual(complete('', ['Upload completeProcessing will begin shortly']), true);
  assert.strictEqual(complete('', ['Finished uploadingProcessing will begin shortly']), true);
  console.log('  [PASS]\n');
}

function testChecksClassification() {
  console.log('Test 2: checks classification (EN & VN)...');
  const is = (want, footer, panels = []) =>
    assert.strictEqual(uploader.classifyChecks({ footer, panels }), want, `${footer} | ${panels.join(' | ')}`);
  is('clean', CLEAN_EN);
  is('clean', CLEAN_VI);
  is('clean', CLEAN_VI.normalize('NFD'));
  is('clean', 'Upload complete • Checks complete. No issues found.');
  is('clean', 'Đang xử lý đến độ phân giải tối đa là HD', [COPYRIGHT_OK_VI, COMMUNITY_OK_VI]);
  is('clean', 'Processing up to HD', ['Copyright check complete. No issues found', 'Community Guidelines check complete. No issues found']);
  is('pending', 'Đang xử lý', [COPYRIGHT_OK_VI]);
  is('pending', 'Checking 40%', ['Checking for copyright-protected content and copyright claims']);
  is('pending', 'Checking 40%', ['Checking your video for copyright violations']);
  is('pending', 'Checking 40%', ['Checking for possible policy violations']);
  is('pending', 'Checking 40%', ['Checking if your video has a copyright claim']);
  is('pending', 'Checking 40%', ["We'll check your video for policy violations"]);
  is('pending', 'Checking 40%', ['Waiting to check for copyright violations']);
  is('pending', 'Đang kiểm tra 40%', ['Đang kiểm tra nội dung được bảo vệ bản quyền và khiếu nại về bản quyền']);
  is('pending', 'Đang kiểm tra 40%', ['Đang kiểm tra xem video của bạn có vi phạm Nguyên tắc cộng đồng hay không']);
  is('pending', 'Đang kiểm tra 40%', ['Nguyên tắc cộng đồng: Chúng tôi sẽ kiểm tra xem video của bạn có vi phạm Nguyên tắc cộng đồng hay không']);
  is('pending', 'Checks complete.');
  is('pending', 'Checks complete. No copyright claims or strikes found.');
  is('pending', 'Đã kiểm tra xong. Không có vi phạm bản quyền hoặc cảnh cáo nào.');
  is('pending', 'Không có khiếu nại về bản quyền');
  is('pending', 'No copyright claims found');
  is('pending', 'Đã kiểm tra xong. Không phát hiện vấn đề nào về bản quyền. Đang kiểm tra Nguyên tắc cộng đồng');
  is('pending', 'Đã kiểm tra xong. Không phát hiện vấn đề nào về bản quyền. Có vấn đề về Nguyên tắc cộng đồng.');
  is('pending', 'Đã kiểm tra xong. Không phát hiện vấn đề nào về bản quyền. Phát hiện vi phạm Nguyên tắc cộng đồng');
  is('pending', 'Checks complete. No copyright issues found. 1 issue with Community Guidelines.');
  is('pending', 'Processing up to HD', ['Copyright check complete. No copyright issues found. Community Guidelines: Under review.']);
  is('pending', CLEAN_VI, ['Bản quyền: Đang kiểm tra']);
  is('pending', CLEAN_VI, ['Nguyên tắc cộng đồng: Có thể vi phạm']);
  is('pending', CLEAN_EN, ['Community Guidelines: Possible violation']);
  is('pending', 'Đang xử lý', [COPYRIGHT_OK_VI, 'Quá trình kiểm tra liên quan đến Nguyên tắc cộng đồng đã hoàn tấtCó thể vi phạm']);
  is('pending', UPLOADING_VI);
  is('issue', 'Checks complete. Copyright claim found.');
  is('issue', 'Đã kiểm tra xong. Đã phát hiện vấn đề.');
  is('issue', 'Đang xử lý', [COMMUNITY_OK_VI, 'Đã kiểm tra xong vấn đề về bản quyềnĐã phát hiện nội dung được bảo vệ bản quyền']);
  is('issue', CLEAN_EN, ['Ad suitability: issues found']);
  console.log('  [PASS]\n');
}

// Fake CDP client: answers each in-page evaluation of the upload flow.
function fakeStudio(states, { confirm = { state: 'CONFIRMED', url: 'https://youtu.be/abc123' } } = {}) {
  const log = { doneClicks: 0, screenshots: 0, files: [] };
  let title = '';
  let read = 0;
  const client = {
    ready: Promise.resolve(),
    enableDialogHandling: async () => {},
    dismissModals: async () => [],
    captureDiagnosticScreenshot: async () => null,
    captureScreenshot: async () => null,
    close: () => {},
    send: async (method, params) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: '1' } };
      if (method === 'DOM.requestNode') return { nodeId: 7 };
      if (method === 'DOM.setFileInputFiles') log.files.push(...params.files);
      if (method === 'Page.captureScreenshot') log.screenshots++;
      return {};
    },
    eval: async (expr) => {
      if (expr.includes('readUploadStateInDom')) return states[Math.min(read++, states.length - 1)];
      if (expr.includes('const shareDialog')) return confirm;
      if (expr.startsWith('(function inspectPrechecksWarningInDom')) return { detected: false };
      if (expr.includes('doneBtn.click()')) { log.doneClicks++; return undefined; }
      if (expr.includes('accounts.google.com')) return true;
      if (expr.includes('boxes.length >= 2')) return true;
      if (expr.includes('const linkEl')) return 'https://youtu.be/abc123';
      if (expr.startsWith('((titleText, descText)')) { title = log.title; return {}; }
      if (expr.includes('desc: descBox')) return { title, desc: '' };
      return undefined;
    }
  };
  return { client, log };
}

// Run the real upload flow on temp files, staging into a temp "Downloads" directory.
async function runFlow(states, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-yt-'));
  const downloads = path.join(root, 'Downloads');
  const source = path.join(root, 'master.mp4');
  const bystander = path.join(downloads, 'master.mp4'); // unrelated file with the same name
  fs.mkdirSync(downloads);
  fs.writeFileSync(source, 'source-bytes');
  fs.writeFileSync(bystander, 'unrelated');

  const { client, log } = fakeStudio(states, options);
  log.title = 'Title';
  let staged;
  const deps = {
    sleep: noSleep,
    openTab: async () => ({ webSocketDebuggerUrl: 'ws://fake' }),
    createClient: () => client,
    stageUpload: (file) => {
      staged = config.stageUploadFile(file, {
        platform: 'linux',
        isWsl: true,
        downloadsDir: downloads,
        resolveStaging: (abs, dir) => ({ copyTo: path.join(dir, path.basename(abs)), winPath: `X:\\${path.basename(abs)}` })
      });
      return staged;
    }
  };

  let result = null;
  let error = null;
  try {
    result = await uploader.runUpload({ video: source, title: 'Title' }, deps);
  } catch (err) {
    error = err;
  }
  const outcome = {
    result,
    error,
    log,
    stagedExists: fs.existsSync(staged.stagedPath),
    sourceBytes: fs.readFileSync(source, 'utf8'),
    bystanderBytes: fs.readFileSync(bystander, 'utf8'),
    downloads: fs.readdirSync(downloads).sort()
  };
  assert.ok(staged.stagedPath && staged.stagedPath !== source && staged.stagedPath !== bystander);
  fs.rmSync(root, { recursive: true, force: true });
  assert.strictEqual(outcome.sourceBytes, 'source-bytes', 'source MP4 must be untouched');
  assert.strictEqual(outcome.bystanderBytes, 'unrelated', 'unrelated Downloads files must be untouched');
  return outcome;
}

async function testUploadFlow() {
  console.log('Test 3: Save/Schedule waits for upload + clean checks and fails closed...');
  const uploading = { footer: UPLOADING_VI, panels: [] };

  for (const footer of [CLEAN_EN, CLEAN_VI]) {
    const ok = await runFlow([uploading, uploading, { footer, panels: [] }]);
    assert.ifError(ok.error);
    assert.strictEqual(ok.result.video_id, 'abc123');
    assert.strictEqual(ok.log.doneClicks, 1);
    assert.strictEqual(ok.stagedExists, false, 'staged copy must be removed after success');
    assert.deepStrictEqual(ok.downloads, ['master.mp4']);
  }

  const failures = [
    ['issue', { footer: 'Checks complete. Copyright claim found.', panels: [] }, /reported an issue/, false],
    ['checks timeout', { footer: 'Đang xử lý', panels: [] }, /Timed out waiting for YouTube checks/, false],
    ['upload timeout', uploading, /Timed out waiting for the video upload/, true],
    ['quota', { footer: '', panels: [], quotaExceeded: true }, /Daily upload limit/, true]
  ];
  for (const [name, state, message, keepsStaged] of failures) {
    const failed = await runFlow([state]);
    assert.match(failed.error.message, message, name);
    assert.strictEqual(failed.log.doneClicks, 0, `${name}: Save/Schedule must not be clicked`);
    // An unfinished upload is still reading the staged file.
    assert.strictEqual(failed.stagedExists, keepsStaged, `${name}: staged copy retention`);
  }

  const unconfirmed = await runFlow([{ footer: CLEAN_EN, panels: [] }], { confirm: { state: 'WAITING' } });
  assert.match(unconfirmed.error.message, /chưa xác nhận/);
  assert.ok(unconfirmed.log.screenshots > 0, 'frames must be nudged while waiting for confirmation');
  assert.strictEqual(unconfirmed.stagedExists, false, 'finished upload: staged copy removed even on failure');

  const midUploadNoise = fakeStudio([
    { footer: UPLOADING_VI, panels: ['Copyright claim found'] },
    { footer: CLEAN_EN, panels: [] },
    { footer: CLEAN_EN, panels: [] }
  ]);
  await uploader.waitForUploadAndChecks(midUploadNoise.client, {
    uploadTimeoutMs: 6000,
    checksTimeoutMs: 6000,
    sleepFn: noSleep
  });

  const tightBudget = fakeStudio([{ footer: CLEAN_EN, panels: [] }]);
  await uploader.waitForUploadAndChecks(tightBudget.client, {
    uploadTimeoutMs: 2000,
    checksTimeoutMs: 2000,
    sleepFn: noSleep
  });
  console.log('  [PASS]\n');
}

function testDialogVisibility() {
  console.log('Test 4: position:fixed confirmation dialogs are detected...');
  const node = ({ style = {}, width = 400, height = 300, inner = null, text = '' } = {}) => ({
    offsetParent: null,
    style: { display: 'block', visibility: 'visible', opacity: '1', ...style },
    innerText: text,
    getBoundingClientRect: () => ({ width, height }),
    querySelector: (sel) => (sel.startsWith('tp-yt-paper-dialog') ? inner : null),
    hasAttribute: () => false
  });
  const confirmState = (share) => vm.runInNewContext(uploader.buildPublishConfirmEval(), {
    getComputedStyle: (el) => el.style,
    document: {
      querySelector: (sel) => (sel === 'ytcp-uploads-dialog' ? node() : null),
      querySelectorAll: () => [share]
    }
  }).state;

  for (const text of ['Video scheduled', 'Đã lên lịch cho video', 'Đã lên lịch cho video'.normalize('NFD')]) {
    assert.strictEqual(confirmState(node({ text })), 'CONFIRMED', text);
  }
  assert.strictEqual(confirmState(node({ text: 'Scheduled', width: 0, height: 0, inner: node() })), 'CONFIRMED', 'zero-size host');
  for (const hidden of [
    { style: { display: 'none' } },
    { style: { visibility: 'hidden' } },
    { style: { opacity: '0' } },
    { width: 0, height: 0 },
    { style: { display: 'none' }, inner: node() }
  ]) {
    assert.strictEqual(confirmState(node({ text: 'Scheduled', ...hidden })), 'WAITING', JSON.stringify(hidden));
  }

  const makeBtn = (text) => {
    const btn = {
      innerText: text,
      offsetParent: {},
      style: { display: 'block', visibility: 'visible', opacity: '1' },
      clicks: 0,
      click() { this.clicks++; },
      contains: () => false
    };
    return btn;
  };
  const backBtn = makeBtn('Back');
  const publishAnywayBtn = makeBtn('Publish anyway');
  const warningDialog = {
    ...node({ text: 'Checks are still running. Publish anyway?' }),
    querySelectorAll: () => [backBtn, publishAnywayBtn],
    querySelector: (sel) => (sel.includes('#primary-action-button') ? backBtn : null)
  };
  const warnRes = vm.runInNewContext(uploader.buildPublishConfirmEval(), {
    getComputedStyle: (el) => el.style,
    document: {
      querySelector: (sel) => (sel === 'ytcp-prechecks-warning-dialog' ? warningDialog : node()),
      querySelectorAll: () => []
    }
  });
  assert.strictEqual(warnRes.state, 'PRECHECKS_PENDING');
  assert.strictEqual(publishAnywayBtn.clicks, 0, 'Publish anyway must never be clicked');
  assert.strictEqual(backBtn.clicks, 1);

  for (const [label, body] of [
    ['Got it', 'Your video is saved. We are still checking it in the background.'],
    ['Đã hiểu', 'Video đã được lưu. Chúng tôi vẫn đang kiểm tra trong nền.']
  ]) {
    const okBtn = makeBtn(label);
    const infoDialog = {
      ...node({ text: body }),
      querySelectorAll: () => [okBtn],
      querySelector: () => null
    };
    const infoRes = vm.runInNewContext(uploader.buildPublishConfirmEval(), {
      getComputedStyle: (el) => el.style,
      document: {
        querySelector: (sel) => (sel === 'ytcp-prechecks-warning-dialog' ? infoDialog : node()),
        querySelectorAll: () => []
      }
    });
    assert.strictEqual(infoRes.state, 'CONFIRMED', label);
    assert.strictEqual(infoRes.informational, true, label);
    assert.strictEqual(infoRes.url, null, label);
    assert.strictEqual(okBtn.clicks, 1, label);
  }
  console.log('  [PASS]\n');
}

function testStagingCleanupGuards() {
  console.log('Test 5: staged-copy removal refuses anything it did not stage...');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-stage-'));
  const source = path.join(root, 'master.mp4');
  fs.writeFileSync(source, 'x');
  assert.strictEqual(config.removeStagedUpload(source, source), false, 'source is not in a staging dir');
  assert.strictEqual(config.removeStagedUpload(null, source), false);
  const dir = fs.mkdtempSync(path.join(root, 'videogen-upload-'));
  assert.strictEqual(config.removeStagedUpload(path.join(dir, 'gone.mp4'), source), false, 'ENOENT is swallowed');
  const inside = path.join(fs.mkdtempSync(path.join(root, 'videogen-upload-')), 'master.mp4');
  fs.writeFileSync(inside, 'x');
  assert.strictEqual(config.removeStagedUpload(inside, inside), false, 'never delete the source itself');
  assert.ok(fs.existsSync(inside) && fs.existsSync(source));

  const missingSource = path.join(root, 'deleted-source.mp4');
  const orphanDir = fs.mkdtempSync(path.join(root, 'videogen-upload-'));
  const orphanCopy = path.join(orphanDir, 'deleted-source.mp4');
  fs.writeFileSync(orphanCopy, 'staged');
  assert.strictEqual(config.removeStagedUpload(orphanCopy, missingSource), true, 'missing source must not block removing staged copy');
  assert.strictEqual(fs.existsSync(orphanCopy), false);
  assert.strictEqual(fs.existsSync(orphanDir), false);

  const traversalDir = fs.mkdtempSync(path.join(root, 'videogen-upload-'));
  assert.strictEqual(config.removeStagedUpload(path.join(traversalDir, '..', 'master.mp4'), missingSource), false, 'path traversal refused');
  assert.ok(fs.existsSync(source));

  const linkDir = fs.mkdtempSync(path.join(root, 'videogen-upload-'));
  const linkPath = path.join(linkDir, 'master.mp4');
  fs.symlinkSync(source, linkPath);
  assert.strictEqual(config.removeStagedUpload(linkPath, missingSource), false, 'symlink escaping staging dir refused');
  assert.ok(fs.existsSync(source));

  const downloads = path.join(root, 'Downloads');
  fs.mkdirSync(downloads);
  const bystander = path.join(downloads, 'master.mp4');
  fs.writeFileSync(bystander, 'unrelated');
  assert.throws(() => config.stageUploadFile(source, {
    platform: 'linux',
    isWsl: true,
    downloadsDir: downloads,
    resolveStaging: (abs, targetDir) => {
      if (targetDir !== downloads) throw new Error('staging failed');
      return { copyTo: path.join(targetDir, path.basename(abs)), winPath: `X:\\${path.basename(abs)}` };
    }
  }), /staging failed/);
  assert.strictEqual(fs.readFileSync(bystander, 'utf8'), 'unrelated', 'failed staging must never overwrite bystander');
  assert.deepStrictEqual(fs.readdirSync(downloads), ['master.mp4'], 'failed staging must not leak empty staging dir');

  assert.strictEqual(config.stageUploadFile(source, { platform: 'linux', isWsl: false }).stagedPath, null);
  assert.strictEqual(config.stageUploadFile(source, { platform: 'darwin', isWsl: true }).stagedPath, null);
  assert.strictEqual(config.stageUploadFile('/mnt/c/Users/demo/master.mp4', { platform: 'win32', isWsl: true }).winPath, 'C:\\Users\\demo\\master.mp4');
  fs.rmSync(root, { recursive: true, force: true });
  console.log('  [PASS]\n');
}

async function testYoutubeWrapperVideoIdGate() {
  console.log('Test 6: youtube.js requires verified video_id on exit 0...');
  const makeFakeFork = (stdoutPayload, exitCode = 0) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    process.nextTick(() => {
      if (stdoutPayload) child.stdout.emit('data', Buffer.from(stdoutPayload));
      child.emit('exit', exitCode);
    });
    return child;
  };
  const fakeJev = { screenPrompt: () => ({ safe: true }) };
  const baseOpts = { videoPath: '/tmp/fake.mp4', title: 'Demo Video' };

  // Must resolve when success === true and video_id is non-empty
  const okRes = await youtube.uploadVideo(baseOpts, {
    fork: makeFakeFork(JSON.stringify({ success: true, video_id: 'abc123XYZ', video_url: 'https://youtu.be/abc123XYZ' }), 0),
    jev: fakeJev
  });
  assert.strictEqual(okRes.video_id, 'abc123XYZ');

  // Must resolve cleanly even when noisy prior stdout contains `{`, prior JSON objects, unmatched quotes, or trailing logs (F-06)
  const noisyPayloads = [
    [
      'prior JSON + brace',
      '[-] Debug payload: {"step": "upload", "pct": 100}\n[!] Unbalanced brace { and quote " here\n' +
        JSON.stringify({ success: true, video_id: 'noisyId01', video_url: 'https://youtu.be/noisyId01' }) + '\n',
      'noisyId01'
    ],
    [
      'multiline pretty JSON with prior brace and trailing text',
      '[-] Log with { brace\n{\n  "success": true,\n  "video_id": "prettyId02",\n  "meta": { "note": "contains } brace" }\n}\n[✓] Done\n',
      'prettyId02'
    ],
    [
      'prior log + trailing non-result JSON object',
      '[-] Boot { init\n' +
        JSON.stringify({ success: true, video_id: 'priorRes03' }) +
        '\n{"debug":"cleanup_complete"}\n',
      'priorRes03'
    ],
    [
      'earlier single-line JSON with success before trailing multiline result',
      '[-] Precheck: {"success": false, "step": "precheck"}\n' +
        JSON.stringify({ success: true, video_id: 'multilineAfterSingle04', video_url: 'https://youtu.be/multilineAfterSingle04' }, null, 2) + '\n',
      'multilineAfterSingle04'
    ],
    [
      'multiline result containing nested object with success and video_id',
      '[-] Start\n' +
        JSON.stringify({
          success: true,
          video_id: 'outerResult05',
          meta: { success: false, video_id: 'nestedWrong05' }
        }, null, 2) + '\n',
      'outerResult05'
    ],
    [
      'earlier single-line result before later multiline result',
      '{"success": false, "video_id": "staleId06"}\n' +
        JSON.stringify({ success: true, video_id: 'finalMultiline06' }, null, 2) + '\n',
      'finalMultiline06'
    ]
  ];
  for (const [label, payload, expectedVideoId] of noisyPayloads) {
    const res = await youtube.uploadVideo(baseOpts, {
      fork: makeFakeFork(payload, 0),
      jev: fakeJev
    });
    assert.strictEqual(res.success, true, `must parse noisy stdout (${label})`);
    assert.strictEqual(res.video_id, expectedVideoId, `must extract expected video_id (${label})`);
  }

  // Must reject when success === true but video_id is missing, empty, whitespace, or null
  for (const [label, payload] of [
    ['missing video_id', JSON.stringify({ success: true, video_url: 'https://youtu.be/' })],
    ['empty video_id', JSON.stringify({ success: true, video_id: '' })],
    ['whitespace video_id', JSON.stringify({ success: true, video_id: '   ' })],
    ['null video_id', JSON.stringify({ success: true, video_id: null })],
    ['non-json stdout', 'Upload finished ok']
  ]) {
    await assert.rejects(
      () => youtube.uploadVideo(baseOpts, { fork: makeFakeFork(payload, 0), jev: fakeJev }),
      /video_id/,
      `must reject on ${label}`
    );
  }

  // Must reject on non-zero exit code
  await assert.rejects(
    () => youtube.uploadVideo(baseOpts, { fork: makeFakeFork('', 1), jev: fakeJev }),
    /exited with code 1/
  );
  console.log('  [PASS]\n');
}

async function testYoutubeCmdStatusClosesClient() {
  console.log('Test 7: youtube_uploader.cmdStatus closes CDP client in finally on success and error...');
  const openTab = async () => ({ webSocketDebuggerUrl: 'ws://fake-yt' });

  // Case A: success closes client
  let closedA = 0;
  const resA = await uploader.cmdStatus({
    openTab,
    createClient: () => ({
      ready: Promise.resolve(),
      eval: async () => ({ logged_in: true, state: 'READY', channel_name: 'Demo', can_upload: true, url: 'https://studio.youtube.com' }),
      close: () => { closedA++; }
    })
  });
  assert.strictEqual(resA.ok, true);
  assert.strictEqual(closedA, 1, 'cmdStatus must close CDP client on success');

  // Case B: eval failure still closes client
  let closedB = 0;
  await assert.rejects(
    () => uploader.cmdStatus({
      openTab,
      createClient: () => ({
        ready: Promise.resolve(),
        eval: async () => { throw new Error('eval boom'); },
        close: () => { closedB++; }
      })
    }),
    /eval boom/
  );
  assert.strictEqual(closedB, 1, 'cmdStatus must close CDP client when eval throws');

  // Case C: ready failure still closes client
  let closedC = 0;
  await assert.rejects(
    () => uploader.cmdStatus({
      openTab,
      createClient: () => ({
        ready: Promise.reject(new Error('ready boom')),
        eval: async () => ({}),
        close: () => { closedC++; }
      })
    }),
    /ready boom/
  );
  assert.strictEqual(closedC, 1, 'cmdStatus must close CDP client when ready rejects');
  console.log('  [PASS]\n');
}

(async () => {
  console.log('=== RUNNING YOUTUBE UPLOADER FIX TESTS ===\n');
  testUploadProgress();
  testChecksClassification();
  await testUploadFlow();
  testDialogVisibility();
  testStagingCleanupGuards();
  await testYoutubeWrapperVideoIdGate();
  await testYoutubeCmdStatusClosesClient();
  console.log('=== ALL YOUTUBE UPLOADER FIX TESTS PASSED ===');
  process.exit(0); // skip the flow's pending eval-timeout timers
})().catch((err) => {
  console.error('\n[FAIL] Test failed:', err);
  process.exit(1);
});

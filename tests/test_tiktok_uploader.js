const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const config = require('../engine/config');
const tiktokUploader = require('../engine/tiktok_uploader');

const noSleep = async () => {};

console.log('=== RUNNING TIKTOK UPLOADER TEST SUITE ===\n');

// 1. Module Exports Verification
console.log('Test 1: Module exports verification...');
assert.strictEqual(typeof tiktokUploader.uploadSingleShortToTikTok, 'function', 'uploadSingleShortToTikTok must be a function');
assert.strictEqual(typeof tiktokUploader.dismissAllModals, 'function', 'dismissAllModals must be a function');
assert.strictEqual(typeof tiktokUploader.resolveTikTokLocale, 'function', 'resolveTikTokLocale must be a function');
assert.strictEqual(typeof tiktokUploader.buildTikTokUploadUrl, 'function', 'buildTikTokUploadUrl must be a function');
assert.strictEqual(typeof tiktokUploader.matchesCalendarMonthHeader, 'function', 'matchesCalendarMonthHeader must be a function');
assert.strictEqual(typeof tiktokUploader.navigateToCalendarMonth, 'function', 'navigateToCalendarMonth must be a function');
console.log('  [PASS] All TikTok uploader exports present and correctly typed.\n');

// 2. Options and Parameters Validation
console.log('Test 2: Options validation unit tests...');
async function testOptionsValidation() {
  let threw = false;
  try {
    await tiktokUploader.uploadSingleShortToTikTok({});
  } catch (err) {
    threw = true;
    assert.ok(err.message.includes('path') || err.message.includes('videoPath') || err.message.includes('not found'), 'Should reject missing video path');
  }
  assert.strictEqual(threw, true, 'Missing videoPath must reject');
  console.log('  [PASS] uploadSingleShortToTikTok handles missing video parameter safely.\n');
}

// 3. Configuration & Configurable Locale Verification
console.log('Test 3: Configuration & configurable TikTok locale verification...');
assert.ok(config.PROJECT_DIR, 'config.PROJECT_DIR must be defined');
assert.ok(config.OUTPUT_DIR, 'config.OUTPUT_DIR must be defined');
assert.ok(config.TIKTOK_LOCALE, 'config.TIKTOK_LOCALE must be defined');

const savedLocaleEnv = process.env.TIKTOK_LOCALE;
const configModulePath = require.resolve('../engine/config');
const uploaderModulePath = require.resolve('../engine/tiktok_uploader');
const savedConfigCache = require.cache[configModulePath];
const savedUploaderCache = require.cache[uploaderModulePath];
try {
  delete require.cache[configModulePath];
  delete require.cache[uploaderModulePath];
  process.env.TIKTOK_LOCALE = ' ';
  const freshConfig = require('../engine/config');
  const freshUploader = require('../engine/tiktok_uploader');
  assert.strictEqual(freshConfig.TIKTOK_LOCALE, 'en');
  delete process.env.TIKTOK_LOCALE;
  assert.strictEqual(
    freshUploader.buildTikTokUploadUrl(),
    'https://www.tiktok.com/tiktokstudio/upload?lang=en'
  );

  process.env.TIKTOK_LOCALE = '';
  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl(),
    'https://www.tiktok.com/tiktokstudio/upload?lang=en'
  );

  process.env.TIKTOK_LOCALE = 'vi-VN';
  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl(),
    'https://www.tiktok.com/tiktokstudio/upload?lang=vi-VN'
  );

  process.env.TIKTOK_LOCALE = 'ja-JP';
  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl(),
    'https://www.tiktok.com/tiktokstudio/upload?lang=ja-JP'
  );

  process.env.TIKTOK_LOCALE = 'auto';
  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl(),
    'https://www.tiktok.com/tiktokstudio/upload'
  );

  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl('fr-FR'),
    'https://www.tiktok.com/tiktokstudio/upload?lang=fr-FR'
  );
  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl('auto'),
    'https://www.tiktok.com/tiktokstudio/upload'
  );
  assert.strictEqual(
    tiktokUploader.buildTikTokUploadUrl('none'),
    'https://www.tiktok.com/tiktokstudio/upload?lang=none'
  );
} finally {
  require.cache[configModulePath] = savedConfigCache;
  require.cache[uploaderModulePath] = savedUploaderCache;
  if (savedLocaleEnv === undefined) delete process.env.TIKTOK_LOCALE;
  else process.env.TIKTOK_LOCALE = savedLocaleEnv;
}
console.log('  [PASS] Configurable TikTok Studio locale verified.\n');

// 4. Calendar Month Header Matching & Multi-Month Navigation
console.log('Test 4: Calendar month header matching & 12-month navigation loop...');
async function testCalendarNavigation() {
  // Header matching edge cases
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('March 2027', 3, 2027), true);
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('March 2027', 3, null), true);
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('March 2027', 3, ''), true);
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('March 2026', 3, 2027), false, 'year mismatch must not match');
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('Tháng 1 2027', 1, 2027), true);
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('Tháng 10 2027', 1, 2027), false, 'Tháng 1 must not match Tháng 10');
  assert.strictEqual(tiktokUploader.matchesCalendarMonthHeader('2027-04', 4, 2027), true);

  function makeCalendarCdp(startYear, startMonth, { format = 'en', maxClickable = 100, missingHeader = false } = {}) {
    const months = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    let curYear = startYear;
    let curMonth = startMonth;
    let clicks = 0;
    const cdp = {
      evaluate: async (expr) => {
        if (expr.includes('header.innerText || header.textContent')) {
          if (missingHeader) return null;
          return format === 'vi'
            ? `Tháng ${curMonth} ${curYear}`
            : `${months[curMonth - 1]} ${curYear}`;
        }
        if (expr.includes('next.click()')) {
          if (clicks >= maxClickable) return false;
          clicks++;
          curMonth++;
          if (curMonth > 12) {
            curMonth = 1;
            curYear++;
          }
          return true;
        }
        return null;
      }
    };
    return { cdp, getClicks: () => clicks };
  }

  // Case A: Same month (0 steps)
  const same = makeCalendarCdp(2026, 12);
  const resSame = await tiktokUploader.navigateToCalendarMonth(same.cdp, { year: 2026, month: 12 }, { sleep: noSleep, stepDelayMs: 0 });
  assert.strictEqual(resSame.steps, 0);
  assert.strictEqual(same.getClicks(), 0);

  // Case B: 3 months ahead across year boundary (Dec 2026 -> Mar 2027)
  const threeAhead = makeCalendarCdp(2026, 12);
  const resThree = await tiktokUploader.navigateToCalendarMonth(threeAhead.cdp, { year: 2027, month: 3 }, { sleep: noSleep, stepDelayMs: 0 });
  assert.strictEqual(resThree.steps, 3);
  assert.strictEqual(threeAhead.getClicks(), 3);
  assert.strictEqual(resThree.header, 'March 2027');

  // Case C: Exactly 12 months ahead (Jan 2026 -> Jan 2027; verifies year check prevents 0-step false match)
  const twelveAhead = makeCalendarCdp(2026, 1);
  const resTwelve = await tiktokUploader.navigateToCalendarMonth(twelveAhead.cdp, { year: 2027, month: 1 }, { sleep: noSleep, stepDelayMs: 0 });
  assert.strictEqual(resTwelve.steps, 12);
  assert.strictEqual(twelveAhead.getClicks(), 12);
  assert.strictEqual(resTwelve.header, 'January 2027');

  // Case D: Vietnamese calendar 4 months ahead (Oct 2026 -> Feb 2027, passes through Jan 2027 without matching Oct)
  const viFour = makeCalendarCdp(2026, 10, { format: 'vi' });
  const resVi = await tiktokUploader.navigateToCalendarMonth(viFour.cdp, { year: 2027, month: 2 }, { sleep: noSleep, stepDelayMs: 0 });
  assert.strictEqual(resVi.steps, 4);
  assert.strictEqual(resVi.header, 'Tháng 2 2027');

  // Case E: Unreachable (>12 months ahead) throws cleanly after 12 clicks
  const thirteenAhead = makeCalendarCdp(2026, 1);
  await assert.rejects(
    () => tiktokUploader.navigateToCalendarMonth(thirteenAhead.cdp, { year: 2027, month: 2 }, { sleep: noSleep, stepDelayMs: 0 }),
    /not reached within 12 calendar navigation steps/
  );
  assert.strictEqual(thirteenAhead.getClicks(), 12);

  // Case F: Disabled next arrow throws cleanly
  const blocked = makeCalendarCdp(2026, 12, { maxClickable: 1 });
  await assert.rejects(
    () => tiktokUploader.navigateToCalendarMonth(blocked.cdp, { year: 2027, month: 4 }, { sleep: noSleep, stepDelayMs: 0 }),
    /Unable to advance TikTok Studio calendar/
  );

  // Case G: Missing calendar header throws cleanly
  const noHeader = makeCalendarCdp(2026, 12, { missingHeader: true });
  await assert.rejects(
    () => tiktokUploader.navigateToCalendarMonth(noHeader.cdp, { year: 2026, month: 12 }, { sleep: noSleep, stepDelayMs: 0 }),
    /calendar header/i
  );

  // Case H: Invalid month throws cleanly
  await assert.rejects(
    () => tiktokUploader.navigateToCalendarMonth(same.cdp, { year: 2026, month: 13 }, { sleep: noSleep, stepDelayMs: 0 }),
    /Invalid TikTok schedule month/
  );

  // Case I: Optional null/empty year is treated as omitted
  const nullYear = makeCalendarCdp(2026, 12);
  const resNullYear = await tiktokUploader.navigateToCalendarMonth(nullYear.cdp, { month: 3, year: null }, { sleep: noSleep, stepDelayMs: 0 });
  assert.strictEqual(resNullYear.steps, 3);
  assert.strictEqual(resNullYear.header, 'March 2027');

  const emptyYear = makeCalendarCdp(2026, 12);
  const resEmptyYear = await tiktokUploader.navigateToCalendarMonth(emptyYear.cdp, { month: 3, year: '' }, { sleep: noSleep, stepDelayMs: 0 });
  assert.strictEqual(resEmptyYear.steps, 3);
  assert.strictEqual(resEmptyYear.header, 'March 2027');

  // Case J: Missing next-month arrow fails closed without clicking previous-month arrow
  let prevArrowClicks = 0;
  const prevArrow = {
    disabled: false,
    getAttribute: () => null,
    classList: { contains: () => false },
    click: () => { prevArrowClicks++; }
  };
  const headerEl = {
    innerText: 'December 2026',
    textContent: 'December 2026',
    querySelectorAll: () => [prevArrow]
  };
  const singleArrowCdp = {
    evaluate: async (expr) => vm.runInNewContext(expr, {
      document: { querySelector: () => headerEl }
    })
  };
  await assert.rejects(
    () => tiktokUploader.navigateToCalendarMonth(singleArrowCdp, { year: 2027, month: 1 }, { sleep: noSleep, stepDelayMs: 0 }),
    /Unable to advance TikTok Studio calendar/
  );
  assert.strictEqual(prevArrowClicks, 0, 'must not click previous-month arrow when next-month arrow is absent');

  console.log('  [PASS] Multi-month calendar navigation and error guards verified.\n');
}

// 5. Full Upload Flow: Fail-Closed Confirmation, Staging Cleanup, Locale & Schedule Integration
console.log('Test 5: TikTok upload fail-closed confirmation, staging cleanup, and locale...');
async function testUploadFlow() {
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  async function runTikTokScenario({
    confirmNavigation = true,
    scheduleTime = null,
    startYear = 2026,
    startMonth = 12,
    locale = undefined,
    withThumbnail = false
  } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-tt-'));
    const downloads = path.join(root, 'Downloads');
    const source = path.join(root, 'short.mp4');
    const thumb = path.join(root, 'cover.png');
    const bystander = path.join(downloads, 'short.mp4');
    fs.mkdirSync(downloads);
    fs.writeFileSync(source, 'tiktok-source-bytes');
    fs.writeFileSync(bystander, 'downloads-bystander');
    if (withThumbnail) fs.writeFileSync(thumb, 'thumb-bytes');

    let curYear = startYear;
    let curMonth = startMonth;
    const log = { pagePatterns: [], navigatedUrls: [], attachedFiles: [], calendarClicks: 0, closed: 0 };
    const stagedList = [];

    const fakeCdp = {
      enableDialogHandling: async () => {},
      dismissModals: async () => [],
      captureDiagnosticScreenshot: async () => null,
      captureScreenshot: async () => null,
      clickMouse: async () => {},
      close: () => { log.closed++; },
      send: async (method, params = {}) => {
        if (method === 'Page.navigate') log.navigatedUrls.push(params.url);
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelector') return { nodeId: 11 };
        if (method === 'Runtime.evaluate' && String(params.expression || '').includes("accept*='image'")) {
          return { result: { objectId: 'img-obj' } };
        }
        if (method === 'DOM.requestNode') return { nodeId: 22 };
        if (method === 'DOM.setFileInputFiles') log.attachedFiles.push(...(params.files || []));
        return {};
      },
      evaluate: async (expr) => {
        if (expr === 'document.body.innerText.slice(0, 400)') return 'TikTok Studio Upload';
        if (expr.includes('local-draft-card')) return false;
        if (expr.includes("text.includes('Uploaded')")) return true;
        if (expr.includes('4000')) return '50/4000';
        if (expr.includes('cover-container')) return true;
        if (expr.includes('header.innerText || header.textContent')) return `${months[curMonth - 1]} ${curYear}`;
        if (expr.includes('next.click()')) {
          log.calendarClicks++;
          curMonth++;
          if (curMonth > 12) { curMonth = 1; curYear++; }
          return true;
        }
        if (expr.includes('tiktok-timepicker-left')) return { h: { x: 10, y: 20 }, m: { x: 30, y: 40 } };
        if (expr === 'window.location.href') {
          return confirmNavigation
            ? 'https://www.tiktok.com/tiktokstudio/content'
            : 'https://www.tiktok.com/tiktokstudio/upload?lang=en';
        }
        return null;
      }
    };

    let result = null;
    let error = null;
    try {
      result = await tiktokUploader.uploadSingleShortToTikTok(
        {
          videoPath: source,
          thumbnailPath: withThumbnail ? thumb : undefined,
          caption: 'Test TikTok Short #Shorts',
          scheduleTime,
          locale
        },
        {
          getClient: async (pattern) => {
            log.pagePatterns.push(pattern);
            return fakeCdp;
          },
          sleep: noSleep,
          jev: { classify: () => ({ choice: 'logged_in' }) },
          stageUpload: (file) => {
            const staged = config.stageUploadFile(file, {
              platform: 'linux',
              isWsl: true,
              downloadsDir: downloads,
              resolveStaging: (abs, dir) => ({
                copyTo: path.join(dir, path.basename(abs)),
                winPath: `T:\\staged\\${path.basename(dir)}\\${path.basename(abs)}`
              })
            });
            stagedList.push(staged);
            return staged;
          },
          removeStaged: config.removeStagedUpload
        }
      );
    } catch (err) {
      error = err;
    }

    const anyStagedRemaining = stagedList.some(s => s && s.stagedPath && fs.existsSync(s.stagedPath));
    const downloadsEntries = fs.readdirSync(downloads).sort();
    const sourceBytes = fs.readFileSync(source, 'utf8');
    const bystanderBytes = fs.readFileSync(bystander, 'utf8');
    fs.rmSync(root, { recursive: true, force: true });

    assert.strictEqual(sourceBytes, 'tiktok-source-bytes', 'source video must remain untouched');
    assert.strictEqual(bystanderBytes, 'downloads-bystander', 'Downloads bystander must remain untouched');
    assert.strictEqual(anyStagedRemaining, false, 'all staged files must be removed in finally');
    assert.deepStrictEqual(downloadsEntries, ['short.mp4'], 'staging directories must leave no residue');
    return { result, error, log, stagedList };
  }

  // Case A: Confirmed upload with thumbnail + 3-month schedule + custom locale
  const ok = await runTikTokScenario({
    confirmNavigation: true,
    scheduleTime: '15/03/2027 08:30',
    startYear: 2026,
    startMonth: 12,
    locale: 'en',
    withThumbnail: true
  });
  assert.ifError(ok.error);
  assert.strictEqual(ok.result.success, true);
  assert.strictEqual(ok.result.confirmed, true);
  assert.deepStrictEqual(ok.log.pagePatterns, ['tiktok.com'], 'must request tiktok.com origin for CDP getClientForPage');
  assert.deepStrictEqual(ok.log.navigatedUrls, ['https://www.tiktok.com/tiktokstudio/upload?lang=en']);
  assert.strictEqual(ok.log.calendarClicks, 3, 'Dec 2026 -> Mar 2027 requires 3 clicks');
  assert.strictEqual(ok.log.attachedFiles.length, 2, 'must attach staged video and staged thumbnail');
  assert.strictEqual(ok.log.attachedFiles[0], ok.stagedList[0].winPath);
  assert.strictEqual(ok.log.attachedFiles[1], ok.stagedList[1].winPath);
  assert.strictEqual(ok.log.closed, 1);

  // Case B: Unconfirmed upload (confirmed === false) MUST fail closed and still clean up staged files & close CDP
  const unconfirmed = await runTikTokScenario({ confirmNavigation: false });
  assert.ok(unconfirmed.error, 'confirmed === false must reject');
  assert.match(unconfirmed.error.message, /not confirmed/i);
  assert.strictEqual(unconfirmed.log.closed, 1, 'CDP client must be closed on unconfirmed failure');

  // Case C: Unreachable schedule (>12 months) rejects and cleans up staged files & closes CDP
  const unreachable = await runTikTokScenario({
    confirmNavigation: true,
    scheduleTime: '15/03/2028 08:30',
    startYear: 2026,
    startMonth: 12
  });
  assert.ok(unreachable.error);
  assert.match(unreachable.error.message, /not reached within 12 calendar navigation steps/);
  assert.strictEqual(unreachable.log.closed, 1);

  console.log('  [PASS] Fail-closed confirmation, staging cleanup, schedule navigation, and locale verified.\n');
}

// 6. Post-Submit Modal Fail-Closed Policy / Copyright Protection (F-05)
console.log('Test 6: Post-submit copyright/policy/community modals fail closed...');
async function testPostSubmitModalFailClosed() {
  // Unit classifier checks (EN + VI warnings, precheck/commercial-sound/confirm modals, unrecognized)
  for (const [label, text, buttons] of [
    ['EN copyright warning', 'Copyright infringement detected. Your audio may be muted.', ['Cancel', 'Post now']],
    ['VI copyright warning', 'Cảnh báo bản quyền: âm thanh có thể bị tắt tiếng.', ['Hủy', 'Vẫn đăng']],
    ['EN community guidelines', 'This video may violate our Community Guidelines.', ['Edit', 'Continue']],
    ['VI policy violation', 'Video có dấu hiệu vi phạm tiêu chuẩn cộng đồng và chính sách.', ['Quay lại', 'Tiếp tục']],
    ['EN still checking', 'We are still checking your video for restrictions. Continue to post?', ['Cancel', 'Post now']],
    ['VI still checking', 'Hệ thống đang kiểm tra video của bạn. Vẫn đăng?', ['Hủy', 'Vẫn đăng']],
    ['EN continue-to-post potential issues', "Continue to post? We're checking your video for potential issues. You can wait until the check finishes, or post now.", ['Cancel', 'Post now']],
    ['EN commercial sound license prompt', "Continue to post? This sound isn't licensed for commercial use.", ['Cancel', 'Post now']],
    ['EN post-submit confirmation', 'Continue to post? Your video is ready to post.', ['Cancel', 'Post now']],
    ['VI post-anyway confirmation', 'Tiếp tục đăng video này ngay bây giờ?', ['Hủy', 'Vẫn đăng']],
    ['Unrecognized modal', 'Unexpected confirmation popup without known text', ['Cancel', 'Post now']]
  ]) {
    const decision = tiktokUploader.classifyPostSubmitModal(text, buttons);
    assert.strictEqual(decision.action, 'fail_closed', `${label} MUST fail closed`);
  }

  // Non-blocking opt-out prompt (never clicks Post/Continue)
  const notNowDecision = tiktokUploader.classifyPostSubmitModal('Enable desktop notifications for upload status?', ['Not now', 'Turn on']);
  assert.strictEqual(notNowDecision.action, 'dismiss_non_blocking');
  assert.strictEqual(notNowDecision.buttonLabel, 'Not now');

  // DOM-level handlePostSubmitModal checks across multiple concurrent .TUXModal / [role=dialog] nodes
  function makeDomModal({ text = '', buttons = [], hidden = false, style = {} } = {}) {
    const btnNodes = buttons.map(label => ({
      innerText: label,
      textContent: label,
      disabled: false,
      clicks: 0,
      click() { this.clicks++; }
    }));
    return {
      hidden,
      style: { display: 'block', visibility: 'visible', opacity: '1', ...style },
      innerText: text,
      textContent: text,
      querySelectorAll: (sel) => (sel === 'button' ? btnNodes : []),
      btnNodes
    };
  }
  function makeDomModalCdp(modalNodes) {
    return {
      evaluate: async (expr) => vm.runInNewContext(expr, {
        getComputedStyle: (el) => el.style,
        document: {
          querySelectorAll: (sel) => (sel === '.TUXModal, [role=dialog]' ? modalNodes : [])
        }
      })
    };
  }

  // Concurrent empty dialog before a "Continue to post?" check modal must NOT mask the warning modal
  const emptyModal = makeDomModal({ text: '', buttons: [] });
  const checkModal = makeDomModal({
    text: "Continue to post? We're checking your video for potential issues. You can wait until the check finishes, or post now.",
    buttons: ['Cancel', 'Post now']
  });
  await assert.rejects(
    () => tiktokUploader.handlePostSubmitModal(makeDomModalCdp([emptyModal, checkModal])),
    /fail-closed/i
  );
  assert.strictEqual(checkModal.btnNodes[1].clicks, 0, 'Must NEVER click Post now on masked check modal');

  // Concurrent benign "Not now" dialog before a copyright modal must fail closed without clicking either modal
  const notifModal = makeDomModal({ text: 'Enable desktop notifications?', buttons: ['Not now', 'Turn on'] });
  const copyrightModal = makeDomModal({ text: 'Copyright infringement detected.', buttons: ['Cancel', 'Post now'] });
  await assert.rejects(
    () => tiktokUploader.handlePostSubmitModal(makeDomModalCdp([notifModal, copyrightModal])),
    /fail-closed on copyright_or_policy_modal/i
  );
  assert.strictEqual(notifModal.btnNodes[0].clicks, 0, 'Must not click Not now when a concurrent copyright modal is present');
  assert.strictEqual(copyrightModal.btnNodes[1].clicks, 0, 'Must not click Post now on concurrent copyright modal');

  // Hidden warning modal + visible "Not now" dialog dismisses only the visible "Not now" dialog
  const hiddenWarning = makeDomModal({
    text: 'Copyright infringement detected.',
    buttons: ['Cancel', 'Post now'],
    style: { display: 'none' }
  });
  const visibleNotNow = makeDomModal({ text: 'Enable desktop notifications?', buttons: ['Not now', 'Turn on'] });
  const dismissed = await tiktokUploader.handlePostSubmitModal(makeDomModalCdp([hiddenWarning, visibleNotNow]));
  assert.strictEqual(dismissed.action, 'dismiss_non_blocking');
  assert.strictEqual(dismissed.clicked, 'Not now');
  assert.strictEqual(visibleNotNow.btnNodes[0].clicks, 1);

  // End-to-end through uploadSingleShortToTikTok: copyright modal triggers diagnostic screenshot,
  // NEVER clicks Post now / Continue, cleans up staged files, and closes CDP.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-tt-modal-'));
  const downloads = path.join(root, 'Downloads');
  const source = path.join(root, 'short.mp4');
  fs.mkdirSync(downloads);
  fs.writeFileSync(source, 'tiktok-modal-bytes');

  let clickedModalButtons = [];
  let diagnosticScreenshots = 0;
  let closedCount = 0;
  let stagedRef = null;

  const modalCdp = {
    enableDialogHandling: async () => {},
    dismissModals: async () => [],
    captureDiagnosticScreenshot: async () => { diagnosticScreenshots++; return '/tmp/tt_diag.png'; },
    captureScreenshot: async () => { diagnosticScreenshots++; },
    clickMouse: async () => {},
    close: () => { closedCount++; },
    send: async (method) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 11 };
      return {};
    },
    evaluate: async (expr) => {
      if (expr === 'document.body.innerText.slice(0, 400)') return 'TikTok Studio Upload';
      if (expr.includes('local-draft-card')) return false;
      if (expr.includes("text.includes('Uploaded')")) return true;
      if (expr.includes('4000')) return '20/4000';
      if (expr.includes('findVisibleModals().map')) {
        return [{
          index: 0,
          text: 'Cảnh báo bản quyền: âm thanh trong video này có thể bị tắt tiếng.',
          buttons: ['Hủy', 'Vẫn đăng']
        }];
      }
      if (expr.includes('((targetLabel, targetIndex) =>')) {
        clickedModalButtons.push(expr);
        return true;
      }
      return null;
    }
  };

  try {
    await assert.rejects(
      () => tiktokUploader.uploadSingleShortToTikTok(
        { videoPath: source, caption: 'Copyright modal test' },
        {
          getClient: async () => modalCdp,
          sleep: noSleep,
          jev: { classify: () => ({ choice: 'logged_in' }) },
          stageUpload: (file) => {
            stagedRef = config.stageUploadFile(file, {
              platform: 'linux',
              isWsl: true,
              downloadsDir: downloads,
              resolveStaging: (abs, dir) => ({
                copyTo: path.join(dir, path.basename(abs)),
                winPath: `T:\\staged\\${path.basename(dir)}\\${path.basename(abs)}`
              })
            });
            return stagedRef;
          },
          removeStaged: config.removeStagedUpload
        }
      ),
      /fail-closed on copyright_or_policy_modal/i
    );
    assert.strictEqual(clickedModalButtons.length, 0, 'Must NEVER click Post now / Vẫn đăng / Continue on a copyright modal');
    assert.strictEqual(diagnosticScreenshots, 1, 'Must capture diagnostic screenshot when aborting on copyright modal');
    assert.strictEqual(closedCount, 1, 'Must close CDP client in finally');
    assert.strictEqual(fs.existsSync(stagedRef.stagedPath), false, 'Must clean up staged file in finally');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log('  [PASS] TikTok copyright/policy/community modal fail-closed behavior verified.\n');
}

(async () => {
  await testOptionsValidation();
  await testCalendarNavigation();
  await testUploadFlow();
  await testPostSubmitModalFailClosed();
  console.log('=== ALL TIKTOK UPLOADER TESTS PASSED SUCCESSFULLY ===');
  process.exit(0);
})().catch(err => {
  console.error('\n[FAIL] Test suite failed:', err);
  process.exit(1);
});

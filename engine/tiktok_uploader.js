const fs = require('fs');
const path = require('path');
const config = require('./config');
const { getClientForPage, sleep, assertCdpPublishIsolation } = require('./cdp');
const jev = require('./jev');

const DEFAULT_TIKTOK_LOCALE = 'en';
const MAX_CALENDAR_MONTH_STEPS = 12;
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];
const MONTH_ABBREVS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

/**
 * Parse TikTok scheduleTime from ISO (`YYYY-MM-DD HH:mm`), DMY (`DD/MM/YYYY HH:mm`),
 * or structured `{ day, month, year, hour, minute }` object.
 * Returns normalized `{ day, month, year, hour, minute }` or `null` if invalid.
 */
function parseTikTokScheduleTime(scheduleTime) {
  if (!scheduleTime) return null;

  let day = null;
  let month = null;
  let year = null;
  let hourNum = null;
  let minuteNum = null;

  if (typeof scheduleTime === 'string') {
    const str = scheduleTime.trim();
    const isoMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::\d{2})?$/);
    const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\s+(\d{1,2}):(\d{2})(?::\d{2})?$/);
    if (isoMatch) {
      year = parseInt(isoMatch[1], 10);
      month = parseInt(isoMatch[2], 10);
      day = parseInt(isoMatch[3], 10);
      hourNum = parseInt(isoMatch[4], 10);
      minuteNum = parseInt(isoMatch[5], 10);
    } else if (dmyMatch) {
      day = parseInt(dmyMatch[1], 10);
      month = parseInt(dmyMatch[2], 10);
      year = parseInt(dmyMatch[3], 10);
      hourNum = parseInt(dmyMatch[4], 10);
      minuteNum = parseInt(dmyMatch[5], 10);
    } else {
      return null;
    }
  } else if (typeof scheduleTime === 'object') {
    day = parseInt(scheduleTime.day, 10);
    month = parseInt(scheduleTime.month, 10);
    year = parseInt(scheduleTime.year, 10);
    hourNum = parseInt(scheduleTime.hour, 10);
    minuteNum = parseInt(scheduleTime.minute !== undefined ? scheduleTime.minute : scheduleTime.min, 10);
  } else {
    return null;
  }

  if (
    !Number.isInteger(year) || year < 2020 || year > 2100 ||
    !Number.isInteger(month) || month < 1 || month > 12 ||
    !Number.isInteger(day) || day < 1 || day > 31 ||
    !Number.isInteger(hourNum) || hourNum < 0 || hourNum > 23 ||
    !Number.isInteger(minuteNum) || minuteNum < 0 || minuteNum > 59
  ) {
    return null;
  }
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (calCheck.getUTCFullYear() !== year || calCheck.getUTCMonth() !== month - 1 || calCheck.getUTCDate() !== day) {
    return null;
  }

  return {
    day,
    month,
    year,
    hour: String(hourNum).padStart(2, '0'),
    minute: String(minuteNum).padStart(2, '0')
  };
}

/**
 * Resolve the TikTok Studio locale query parameter.
 * Priority: explicit override > process.env.TIKTOK_LOCALE > config.TIKTOK_LOCALE > 'en'.
 * Pass "auto" to omit the ?lang= query parameter.
 */
function resolveTikTokLocale(localeOverride) {
  const raw = localeOverride !== undefined && localeOverride !== null
    ? localeOverride
    : (process.env.TIKTOK_LOCALE !== undefined ? process.env.TIKTOK_LOCALE : config.TIKTOK_LOCALE);
  if (raw === undefined || raw === null) return DEFAULT_TIKTOK_LOCALE;
  const trimmed = String(raw).trim();
  if (!trimmed) return DEFAULT_TIKTOK_LOCALE;
  if (trimmed.toLowerCase() === 'auto') return '';
  return trimmed;
}

/**
 * Build the TikTok Studio upload URL with configurable locale.
 */
function buildTikTokUploadUrl(localeOverride) {
  const locale = resolveTikTokLocale(localeOverride);
  const baseUrl = 'https://www.tiktok.com/tiktokstudio/upload';
  if (!locale) return baseUrl;
  return `${baseUrl}?lang=${encodeURIComponent(locale)}`;
}

function parseOptionalYear(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string' && raw.trim() === '') return undefined;
  return Number(raw);
}

/**
 * Check whether a calendar header string matches the target month (1-12) and optional 4-digit year.
 */
function matchesCalendarMonthHeader(headerText, targetMonth, targetYear) {
  const monthNum = Number(targetMonth);
  if (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) {
    return false;
  }
  const normalized = String(headerText || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!normalized) return false;

  const yearNum = parseOptionalYear(targetYear);
  const headerYearMatch = normalized.match(/\b(20\d{2}|19\d{2})\b/);
  if (Number.isInteger(yearNum) && headerYearMatch && Number(headerYearMatch[1]) !== yearNum) {
    return false;
  }

  const fullName = MONTH_NAMES[monthNum - 1];
  const shortName = MONTH_ABBREVS[monthNum - 1];
  const enRegex = new RegExp(`\\b(?:${fullName}|${shortName})\\b`, 'i');
  if (enRegex.test(normalized)) return true;

  // Vietnamese month formats (e.g. "Tháng 1", "Tháng 01", "Thg 1") without matching "Tháng 10"
  const viRegex = new RegExp(`(?:tháng|thg)\\s*0?${monthNum}(?![0-9])`, 'i');
  if (viRegex.test(normalized)) return true;

  const padded = String(monthNum).padStart(2, '0');
  if (Number.isInteger(yearNum)) {
    const isoRegex = new RegExp(`(?:^|[^0-9])${yearNum}[-/.]0?${monthNum}(?![0-9])`);
    const myRegex = new RegExp(`(?:^|[^0-9])0?${monthNum}[-/.]${yearNum}(?![0-9])`);
    if (isoRegex.test(normalized) || myRegex.test(normalized)) return true;
  }
  if (normalized === padded || normalized === String(monthNum)) return true;

  return false;
}

/**
 * Advance the TikTok Studio calendar month header until the target month/year matches,
 * looping up to maxSteps (default 12) and throwing cleanly if unreachable.
 */
async function navigateToCalendarMonth(cdp, schedObj, options = {}) {
  const maxSteps = typeof options.maxSteps === 'number' ? options.maxSteps : MAX_CALENDAR_MONTH_STEPS;
  const pause = options.sleep || sleep;
  const stepDelayMs = typeof options.stepDelayMs === 'number' ? options.stepDelayMs : 400;

  const targetMonth = Number(schedObj && schedObj.month);
  const targetYear = parseOptionalYear(schedObj && schedObj.year);
  if (!Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
    throw new Error(`Invalid TikTok schedule month: ${schedObj && schedObj.month}`);
  }
  if (targetYear !== undefined && (!Number.isInteger(targetYear) || targetYear < 2000 || targetYear > 2100)) {
    throw new Error(`Invalid TikTok schedule year: ${schedObj && schedObj.year}`);
  }

  let lastHeader = '';
  for (let step = 0; step <= maxSteps; step++) {
    const headerText = await cdp.evaluate(`(() => {
      const header = document.querySelector(".month-header-wrapper");
      return header ? (header.innerText || header.textContent || "").trim() : null;
    })()`);

    if (headerText === null || headerText === undefined) {
      throw new Error('TikTok Studio calendar header (.month-header-wrapper) not found');
    }

    lastHeader = String(headerText);
    if (matchesCalendarMonthHeader(lastHeader, targetMonth, targetYear)) {
      return { matched: true, steps: step, header: lastHeader };
    }

    if (step === maxSteps) {
      break;
    }

    const clickedNext = await cdp.evaluate(`(() => {
      const header = document.querySelector(".month-header-wrapper");
      if (!header) return false;
      const arrows = Array.from(header.querySelectorAll("span.arrow, .arrow"));
      const next = arrows[1];
      if (!next || next.disabled || next.getAttribute("aria-disabled") === "true" || next.classList.contains("disabled")) {
        return false;
      }
      next.click();
      return true;
    })()`);

    if (!clickedNext) {
      throw new Error(
        `Unable to advance TikTok Studio calendar past "${lastHeader}" while seeking ${MONTH_NAMES[targetMonth - 1]}${targetYear ? ' ' + targetYear : ''}`
      );
    }

    await pause(stepDelayMs);
  }

  throw new Error(
    `Target TikTok schedule month (${MONTH_NAMES[targetMonth - 1]}${targetYear ? ' ' + targetYear : ''}) not reached within ${maxSteps} calendar navigation steps (last header: "${lastHeader}")`
  );
}

/**
 * Dismisses common popup obstacles and confirmation modals on TikTok Studio.
 */
async function dismissAllModals(cdp) {
  return await cdp.evaluate(`(() => {
    let clicked = [];
    const btns = Array.from(document.querySelectorAll("button, .TUXButton, .Button__root"));
    for (const b of btns) {
      const t = b.innerText?.trim();
      if (t === "Got it" || t === "Đã hiểu") { b.click(); clicked.push("Got it"); }
      if (t === "Allow" || t === "Cho phép") { b.click(); clicked.push("Allow"); }
      if (t === "Discard" || t === "Hủy") {
        if (b.closest(".TUXModal, [class*=modal], [class*=dialog], [class*=Modal]")) {
          b.click();
          clicked.push("Discard Modal");
        }
      }
    }
    return clicked;
  })()`);
}

const TIKTOK_WARNING_MODAL_PATTERN = /\b(copyright|violation|violat(?:e|es|ed|ing)|community guidelines|policy|policies|restricted|restriction|muted|mute|infringement|strike|warning|audio removed|sound removed|music removed|removed due to|under review|flagged|inappropriate|still checking|checks are still running|cannot be posted|can't be posted)\b|(?:bản quyền|vi phạm|tiêu chuẩn cộng đồng|nguyên tắc cộng đồng|chính sách|hạn chế|tắt tiếng|cảnh báo|âm thanh bị xóa|bị tắt tiếng|đang kiểm tra|đang xem xét|không thể đăng)/i;

const FIND_VISIBLE_TIKTOK_MODALS_SNIPPET = `const findVisibleModals = () => {
    const modals = Array.from(document.querySelectorAll(".TUXModal, [role=dialog]"));
    return modals.filter(m => {
      if (!m || m.hidden) return false;
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(m);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
      }
      return true;
    });
  };`;

function classifyPostSubmitModal(modalText, buttonLabels = []) {
  const normalizedText = String(modalText || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const normalizedButtons = Array.isArray(buttonLabels)
    ? buttonLabels.map(b => String(b || '').normalize('NFC').replace(/\s+/g, ' ').trim()).filter(Boolean)
    : [];

  if (TIKTOK_WARNING_MODAL_PATTERN.test(normalizedText)) {
    return {
      action: 'fail_closed',
      reason: 'copyright_or_policy_modal',
      detail: normalizedText.slice(0, 240)
    };
  }

  const notNowBtn = normalizedButtons.find(b => b === 'Not now' || b === 'Lúc khác' || b === 'Để sau');
  if (notNowBtn) {
    return {
      action: 'dismiss_non_blocking',
      buttonLabel: notNowBtn,
      detail: normalizedText.slice(0, 240)
    };
  }

  return {
    action: 'fail_closed',
    reason: 'unrecognized_modal',
    detail: normalizedText.slice(0, 240) || '(empty dialog)'
  };
}

async function handlePostSubmitModal(cdp) {
  const rawModals = await cdp.evaluate(`(() => {
    ${FIND_VISIBLE_TIKTOK_MODALS_SNIPPET}
    return findVisibleModals().map((visible, index) => {
      const text = (visible.innerText || visible.textContent || '').replace(/\\s+/g, ' ').trim();
      const buttons = Array.from(visible.querySelectorAll("button"))
        .map(b => (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
      return { index, text, buttons };
    });
  })()`);

  const modals = (Array.isArray(rawModals) ? rawModals : [])
    .filter(m => m && (m.text || (Array.isArray(m.buttons) && m.buttons.length > 0)));

  if (modals.length === 0) {
    return { found: false, action: 'none' };
  }

  const evaluated = modals.map(modal => ({
    modal,
    decision: classifyPostSubmitModal(modal.text, modal.buttons)
  }));

  const blocking =
    evaluated.find(item => item.decision.action === 'fail_closed' && item.decision.reason === 'copyright_or_policy_modal') ||
    evaluated.find(item => item.decision.action === 'fail_closed');

  if (blocking) {
    throw new Error(
      `TikTok Studio upload aborted (fail-closed on ${blocking.decision.reason}): "${blocking.decision.detail}"`
    );
  }

  const target = evaluated[0];
  const targetIndex = Number.isInteger(target.modal.index) ? target.modal.index : -1;

  await cdp.evaluate(`((targetLabel, targetIndex) => {
    ${FIND_VISIBLE_TIKTOK_MODALS_SNIPPET}
    const visibleModals = findVisibleModals();
    const candidates = targetIndex >= 0 && visibleModals[targetIndex]
      ? [visibleModals[targetIndex], ...visibleModals.filter((_, idx) => idx !== targetIndex)]
      : visibleModals;
    for (const visible of candidates) {
      const btn = Array.from(visible.querySelectorAll("button"))
        .find(b => (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim() === targetLabel);
      if (btn && !btn.disabled) {
        btn.click();
        return true;
      }
    }
    return false;
  })(${JSON.stringify(target.decision.buttonLabel)}, ${JSON.stringify(targetIndex)})`);

  return { found: true, action: target.decision.action, clicked: target.decision.buttonLabel };
}

/**
 * Upload a single vertical 9:16 Short to TikTok Studio with Jev-guided gates and scheduling support.
 *
 * @param {Object} options
 * @param {string} options.videoPath - Relative or absolute path to MP4
 * @param {string} [options.thumbnailPath] - Optional custom cover image
 * @param {string} options.caption - Caption and hashtags
 * @param {string|Object} [options.scheduleTime] - Schedule date/time e.g. "01/10/2026 08:00" or { year, month, day, hour, minute }
 * @param {string} [options.locale] - Optional TikTok Studio locale override (defaults to TIKTOK_LOCALE env/config or 'en')
 */
async function uploadSingleShortToTikTok({
  videoPath,
  thumbnailPath,
  caption,
  storyboardPath,
  scheduleTime,
  locale
} = {}, deps = {}) {
  if (!videoPath || typeof videoPath !== 'string') {
    throw new Error('Missing required videoPath for TikTok upload');
  }
  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  const verifyIsolation = deps.verifyIsolation || assertCdpPublishIsolation;
  const stageUpload = deps.stageUpload || config.stageUploadFile;
  const removeStaged = deps.removeStaged || config.removeStagedUpload;
  const getClient = deps.getClient || getClientForPage;
  const pause = deps.sleep || sleep;
  const jevClient = deps.jev || jev;

  await verifyIsolation(deps.isolationOptions);

  let resolvedCaption = caption;
  if (!resolvedCaption && storyboardPath && fs.existsSync(storyboardPath)) {
    try {
      const sb = JSON.parse(fs.readFileSync(storyboardPath, 'utf8'));
      resolvedCaption = sb.tiktok?.caption || (sb.youtube ? `${sb.youtube.title}\n\n#Shorts #Viral` : sb.episode_title);
      if (!scheduleTime && sb.tiktok?.schedule) {
        scheduleTime = sb.tiktok.schedule;
      }
    } catch {}
  }
  if (!resolvedCaption) {
    resolvedCaption = path.basename(videoPath, path.extname(videoPath)) + ' #Shorts #Viral';
  }
  // Loại bỏ ký tự xuống dòng để tránh làm crash Draft.js editor của TikTok
  resolvedCaption = resolvedCaption.replace(/\r?\n+/g, ' ').trim();

  // Fail closed before touching Chrome if an explicit scheduleTime cannot be parsed
  const preflightSchedObj = scheduleTime ? parseTikTokScheduleTime(scheduleTime) : null;
  if (scheduleTime && !preflightSchedObj) {
    throw new Error(
      `Invalid TikTok scheduleTime format: ${JSON.stringify(scheduleTime)}. Expected "YYYY-MM-DD HH:mm" or "DD/MM/YYYY HH:mm".`
    );
  }

  let stagedVideo = null;
  let stagedThumb = null;
  let cdp = null;

  try {
    stagedVideo = stageUpload(videoPath);
    const winVideo = stagedVideo.winPath;
    let winThumb = null;
    if (thumbnailPath && fs.existsSync(thumbnailPath)) {
      stagedThumb = stageUpload(thumbnailPath);
      winThumb = stagedThumb.winPath;
    }

    const uploadUrl = buildTikTokUploadUrl(locale);

    console.log(`\n============================================================`);
    console.log(`>>> TIKTOK UPLOAD & SCHEDULE (JEV DRIVEN): ${path.basename(videoPath)}`);
    console.log(`    - Video: ${winVideo}`);
    console.log(`    - Mode: ${scheduleTime ? `LÊN LỊCH (${typeof scheduleTime === 'string' ? scheduleTime : JSON.stringify(scheduleTime)})` : 'ĐĂNG NGAY (Now)'}`);
    console.log(`    - Thumbnail: ${winThumb || '(Auto từ video)'}`);
    console.log(`    - Caption: ${resolvedCaption}`);
    console.log(`============================================================`);

    cdp = await getClient('tiktok.com', { context: 'publish' });
    await cdp.enableDialogHandling();
    await cdp.dismissModals();
    await cdp.send('DOM.enable');

    // 1. Chuyển hướng về Upload sạch
    console.log('[-] [1/6] Chuẩn bị không gian tải lên sạch...');
    await cdp.send('Page.navigate', { url: uploadUrl });
    await pause(4000);

    // Nếu có modal Discard cũ tồn đọng, click Discard để dọn sạch form
    await cdp.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll(".TUXModal button, [role=dialog] button, button"));
      const discard = btns.find(b => (b.innerText || "").trim() === "Discard");
      if (discard) discard.click();
    })()`);
    await pause(1500);
    await dismissAllModals(cdp);

    // Xử lý card draft chưa lưu nếu có ("A video you were editing wasn’t saved. Continue editing?")
    const hasDraftCard = await cdp.evaluate(`(() => {
      const discardBtn = Array.from(document.querySelectorAll('button')).find(b => b.innerText?.trim() === 'Discard' || b.innerText?.trim() === 'Hủy');
      if (discardBtn && discardBtn.closest('.local-draft-card, [class*="draft"]')) {
        discardBtn.click();
        return true;
      }
      return false;
    })()`);
    if (hasDraftCard) {
      await pause(1000);
      await cdp.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('.TUXModal button, [role=dialog] button, button'));
        const confirmDiscard = btns.find(b => b.innerText?.trim() === 'Discard' || b.innerText?.trim() === 'Hủy');
        if (confirmDiscard) confirmDiscard.click();
      })()`);
      await pause(1500);
    }

    await pause(500);

    // Kiểm tra đăng nhập
    const pageSnippet = await cdp.evaluate('document.body.innerText.slice(0, 400)');
    const loginState = jevClient.classify(pageSnippet, {
      logged_in: "User is in creator studio upload page",
      login_required: "Login page or sign in form"
    });
    if (loginState.choice === 'login_required') {
      throw new Error('Chưa đăng nhập TikTok trên Chrome. Vui lòng đăng nhập trên Chrome trước.');
    }

    // 2. Tìm thẻ input file video & nạp file qua CDP
    console.log('[-] [2/6] Nạp file video vào TikTok Studio...');
    let fileNodeId = 0;
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        const doc = await cdp.send('DOM.getDocument', { depth: -1 });
        const node = await cdp.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: 'input[type="file"]'
        });
        if (node && node.nodeId) {
          fileNodeId = node.nodeId;
          break;
        }
      } catch {}

      try {
        await cdp.send('DOM.getDocument', { depth: -1 });
        const evalRes = await cdp.send('Runtime.evaluate', {
          expression: 'document.querySelector("input[type=\'file\'][accept*=\'video\'], input[type=\'file\']")'
        });
        if (evalRes.result && evalRes.result.objectId) {
          const nodeDesc = await cdp.send('DOM.requestNode', { objectId: evalRes.result.objectId });
          if (nodeDesc && nodeDesc.nodeId) {
            fileNodeId = nodeDesc.nodeId;
            break;
          }
        }
      } catch {}

      await pause(1000);
    }

    if (!fileNodeId) throw new Error('Không tìm thấy ô chọn file video trên TikTok Studio');

    await cdp.send('DOM.setFileInputFiles', {
      nodeId: fileNodeId,
      files: [winVideo]
    });
    console.log('    [✓] Đã nạp file video thành công, đang tải lên...');

    // 3. Chờ video xử lý hoàn tất
    let isVideoReady = false;
    for (let i = 0; i < 60; i++) {
      await pause(1500);
      await dismissAllModals(cdp);
      const readyCheck = await cdp.evaluate(`(() => {
        if (document.querySelector('video, .public-DraftEditor-content, [contenteditable="true"]')) return true;
        const text = document.body.innerText.slice(0, 1000);
        return text.includes('Uploaded') || text.includes('Replace') || text.includes('Thay thế') || text.includes('Đã tải lên') || text.includes('Quản lý');
      })()`);
      if (readyCheck) {
        console.log(`    [✓] Video tải lên thành công sau ${((i + 1) * 1.5).toFixed(1)}s!`);
        isVideoReady = true;
        break;
      }
    }

    if (!isVideoReady) throw new Error('Hết thời gian chờ video tải lên hoàn tất');

    // 4. Nhập Caption & Hashtags
    console.log('[-] [3/6] Nhập nội dung caption...');
    await cdp.evaluate(`(() => {
      const editor = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
      if (editor) {
        editor.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, ${JSON.stringify(resolvedCaption)});

        const details = Array.from(document.querySelectorAll("div, span, h1, h2, h3, h4"))
          .find(e => e.innerText?.trim() === "Details" || e.innerText?.trim() === "Chi tiết");
        if (details) details.click();
      }
    })()`);
    await pause(1500);

    // Xác thực số ký tự trên counter
    for (let i = 0; i < 15; i++) {
      const counterText = await cdp.evaluate('document.body.innerText.match(/(\\d+)\\/4000/)?.[0]');
      if (counterText && parseInt(counterText.split('/')[0], 10) >= resolvedCaption.length) {
        break;
      }
      await pause(1000);
      await cdp.evaluate(`(() => {
        const details = Array.from(document.querySelectorAll("div, span, h1, h2, h3, h4"))
          .find(e => e.innerText?.trim() === "Details" || e.innerText?.trim() === "Chi tiết");
        if (details) details.click();
      })()`);
    }

    // 5. Gắn custom thumbnail nếu có
    if (winThumb && fs.existsSync(thumbnailPath)) {
      console.log('[-] [4/6] Gắn thumbnail tùy chỉnh...');
      const clicked = await cdp.evaluate(`(() => {
        const el = document.querySelector('.edit-container, [class*="cover-container"], [class*="edit-container"]');
        if (el) { el.click(); return true; }
        return false;
      })()`);

      if (clicked) {
        await pause(2000);
        let imgNodeId = 0;
        for (let i = 0; i < 15; i++) {
          await cdp.send('DOM.getDocument', { depth: -1 });
          const evalRes = await cdp.send('Runtime.evaluate', {
            expression: 'document.querySelector("input[type=\'file\'][accept*=\'image\']")'
          });
          if (evalRes.result && evalRes.result.objectId) {
            const nodeDesc = await cdp.send('DOM.requestNode', { objectId: evalRes.result.objectId });
            if (nodeDesc && nodeDesc.nodeId) { imgNodeId = nodeDesc.nodeId; break; }
          }
          await pause(1000);
        }
        if (imgNodeId) {
          await cdp.send('DOM.setFileInputFiles', { nodeId: imgNodeId, files: [winThumb] });
          await pause(3500);
          await cdp.evaluate(`(() => {
            const btns = Array.from(document.querySelectorAll('button')).filter(b => b.innerText && (b.innerText.trim() === 'Save' || b.innerText.trim() === 'Lưu'));
            if (btns.length > 0) btns[btns.length - 1].click();
          })()`);
          await pause(2000);
        }
      }
    }

    // 6. Xử lý Lên lịch (Schedule) hoặc Đăng ngay (Post Now)
    if (scheduleTime) {
      console.log('[-] [5/6] Cấu hình lịch phát sóng (Schedule)...');

      // Fail closed if scheduleTime cannot be parsed — never submit TikTok's default schedule time silently
      const schedObj = preflightSchedObj || parseTikTokScheduleTime(scheduleTime);
      if (!schedObj) {
        throw new Error(
          `Invalid TikTok scheduleTime format: ${JSON.stringify(scheduleTime)}. Expected "YYYY-MM-DD HH:mm" or "DD/MM/YYYY HH:mm".`
        );
      }

      // Chọn radio Schedule
      await cdp.evaluate(`(() => {
        const radio = document.querySelector("input[name=postSchedule][value=schedule]");
        const label = radio?.closest("label") || radio?.parentElement;
        if (label) label.click();
      })()`);
      await pause(1000);
      await dismissAllModals(cdp);
      await pause(1000);

      await cdp.evaluate(`(() => {
        const radio = document.querySelector("input[name=postSchedule][value=schedule]");
        if (radio && !radio.checked) {
          const label = radio.closest("label") || radio.parentElement;
          if (label) label.click();
        }
      })()`);

      // 1. Mở Calendar bằng cách click vào input ngày
      await cdp.evaluate(`(() => {
        const input = Array.from(document.querySelectorAll("input.TUXTextInputCore-input")).find(i => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(i.value));
        if (input) input.click();
      })()`);
      await pause(1000);

      // 2. Chuyển tháng nếu cần (lặp tối đa 12 tháng, khớp cả tháng và năm)
      await navigateToCalendarMonth(cdp, schedObj, { sleep: pause });
      await pause(800);

      // 3. Chọn ngày đích
      await cdp.evaluate(`(() => {
        const days = Array.from(document.querySelectorAll(".calendar-wrapper span, span.day.valid, span.day"));
        const targetDay = days.find(d => (d.innerText || "").trim() === ${JSON.stringify(String(parseInt(schedObj.day, 10)))});
        if (targetDay) targetDay.click();
      })()`);
      await pause(1000);

      // 4. Mở Time Picker bằng cách click vào input giờ
      await cdp.evaluate(`(() => {
        const input = Array.from(document.querySelectorAll("input.TUXTextInputCore-input")).find(i => /^[0-9]{2}:[0-9]{2}$/.test(i.value));
        if (input) input.click();
      })()`);
      await pause(1000);

      // 5. Click chọn giờ và phút bằng coordinates qua CDP
      const coords = await cdp.evaluate(`(() => {
        const hours = Array.from(document.querySelectorAll(".tiktok-timepicker-left"));
        const mins = Array.from(document.querySelectorAll(".tiktok-timepicker-right"));
        const targetH = hours.find(h => (h.innerText || "").trim() === ${JSON.stringify(String(schedObj.hour))});
        const targetM = mins.find(m => (m.innerText || "").trim() === ${JSON.stringify(String(schedObj.minute))});
        if (!targetH || !targetM) return null;
        targetH.scrollIntoView({ block: "center", behavior: "instant" });
        const rH = targetH.getBoundingClientRect();
        const rM = targetM.getBoundingClientRect();
        return {
          h: { x: Math.round(rH.left + rH.width / 2), y: Math.round(rH.top + rH.height / 2) },
          m: { x: Math.round(rM.left + rM.width / 2), y: Math.round(rM.top + rM.height / 2) }
        };
      })()`);

      if (coords) {
        await cdp.clickMouse(coords.h.x, coords.h.y);
        await pause(500);
        await cdp.clickMouse(coords.m.x, coords.m.y);
        await pause(500);
      }

      // Đóng timepicker bằng cách click ngoài
      await cdp.evaluate(`(() => {
        document.querySelector("h1, h2, h3, .contents-wrapper")?.click();
      })()`);
      await pause(1000);
    }

    // 7. Gửi lệnh Post hoặc Schedule
    const isSchedule = !!scheduleTime;
    console.log(`[-] [6/6] Gửi lệnh ${isSchedule ? 'Lên lịch (Schedule)' : 'Đăng ngay (Post)'}...`);

    await cdp.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll("button"));
      const targetText = ${JSON.stringify(isSchedule ? 'Schedule' : 'Post')};
      const btn = btns.find(b => b.innerText && (b.innerText.trim() === targetText || (targetText === 'Schedule' && b.innerText.trim() === 'Lên lịch') || (targetText === 'Post' && b.innerText.trim() === 'Đăng')));
      if (btn && !btn.disabled) {
        btn.scrollIntoView({ block: "center", behavior: "instant" });
        btn.click();
      }
    })()`);

    await pause(2000);

    // Inspect any post-submit modal fail-closed: abort on copyright/policy/community warnings
    // or unrecognized/confirmation dialogs; only dismiss non-blocking prompts ("Not now" / "Lúc khác" / "Để sau").
    await handlePostSubmitModal(cdp);

    // 8. Chờ xác nhận điều hướng về trang quản lý nội dung (/content)
    let confirmed = false;
    for (let i = 0; i < 20; i++) {
      await pause(2000);
      const url = await cdp.evaluate("window.location.href");
      if (typeof url === 'string' && url.includes("/content") && !url.includes("/upload")) {
        console.log(`    [✓] XÁC NHẬN: Video đã được ${isSchedule ? 'lên lịch' : 'đăng'} thành công lên TikTok Studio!`);
        confirmed = true;
        break;
      }
      // Inspect any late-appearing modal fail-closed as well
      await handlePostSubmitModal(cdp);
    }

    if (!confirmed) {
      throw new Error(
        `TikTok Studio ${isSchedule ? 'schedule' : 'publish'} was not confirmed (page did not navigate to /content after submission).`
      );
    }

    return { success: true, confirmed: true, video: winVideo };
  } catch (err) {
    if (cdp) {
      const errorDir = path.join(config.PROJECT_DIR, 'renders', 'qa_inspect');
      const errorFile = `tt_error_${Date.now()}.png`;
      let errorScreenshot = path.join(errorDir, errorFile);
      if (typeof cdp.captureDiagnosticScreenshot === 'function') {
        const saved = await cdp.captureDiagnosticScreenshot(errorFile, errorDir).catch(() => null);
        if (saved) errorScreenshot = saved;
      } else if (typeof cdp.captureScreenshot === 'function') {
        await cdp.captureScreenshot(errorScreenshot).catch(() => {});
      }
      console.error(`[!] Lỗi TikTok upload: ${err.message}. Đã chụp màn hình chẩn đoán tại: ${errorScreenshot}`);
    } else {
      console.error(`[!] Lỗi TikTok upload: ${err.message}`);
    }
    throw err;
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close();
      } catch {}
    }
    if (stagedVideo && stagedVideo.stagedPath) {
      if (removeStaged(stagedVideo.stagedPath, videoPath)) {
        console.log(`[✓] Removed temporary staged video copy: ${stagedVideo.stagedPath}`);
      }
    }
    if (stagedThumb && stagedThumb.stagedPath) {
      if (removeStaged(stagedThumb.stagedPath, thumbnailPath)) {
        console.log(`[✓] Removed temporary staged thumbnail copy: ${stagedThumb.stagedPath}`);
      }
    }
  }
}

module.exports = {
  DEFAULT_TIKTOK_LOCALE,
  MAX_CALENDAR_MONTH_STEPS,
  resolveTikTokLocale,
  buildTikTokUploadUrl,
  parseTikTokScheduleTime,
  matchesCalendarMonthHeader,
  navigateToCalendarMonth,
  classifyPostSubmitModal,
  handlePostSubmitModal,
  uploadSingleShortToTikTok,
  dismissAllModals
};

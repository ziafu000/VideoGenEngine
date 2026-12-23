#!/usr/bin/env node
/**
 * engine/youtube_uploader.js: Automated YouTube Studio Video Uploader via Chrome DevTools Protocol.
 *
 * Supports uploading and scheduling videos directly via YouTube Creator Studio UI
 * without consuming YouTube Data API v3 quota (0 API cost).
 *
 * Usage:
 *   node engine/youtube_uploader.js status
 *   node engine/youtube_uploader.js upload --video <path> [--title <title>] [--description <desc>] [--visibility <unlisted|private|public|scheduled>] [--thumbnail <path>] [--schedule "DD/MM/YYYY HH:mm"]
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { CDPClient, sleep, assertCdpPublishIsolation, resolveCdpUrl } = require('./cdp');
const jev = require('./jev');
const lifecycle = require('./lifecycle');

const STUDIO_URL = 'https://studio.youtube.com';

const POLL_INTERVAL_MS = 2000;
const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const CHECKS_TIMEOUT_MS = 15 * 60 * 1000;
const CONFIRM_ATTEMPTS = 60; // one per second

function fetchJson(url, timeoutMs = null) {
  const effectiveTimeout = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
    ? timeoutMs
    : lifecycle.getHttpTimeoutMs();
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: effectiveTimeout }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error(`Failed to parse JSON from ${url}: ${e.message}`));
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP GET timed out after ${effectiveTimeout}ms: ${url}`));
    });
    req.on('error', reject);
  });
}

function postPut(url, method = 'POST', timeoutMs = null) {
  const effectiveTimeout = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
    ? timeoutMs
    : lifecycle.getHttpTimeoutMs();
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: method,
      timeout: effectiveTimeout
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch {
          resolve(data);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP ${method} timed out after ${effectiveTimeout}ms: ${url}`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function getStudioTab(channel = null, deps = {}) {
  if (!deps.skipIsolationCheck) {
    const verifyIsolation = deps.verifyIsolation || assertCdpPublishIsolation;
    await verifyIsolation(deps.isolationOptions);
  }
  const fetchFn = deps.fetchJson || fetchJson;
  const postFn = deps.postPut || postPut;
  const pause = deps.sleep || sleep;
  const proxyBase = deps.cdpUrl || resolveCdpUrl({ context: 'publish', ...(deps.isolationOptions || {}) });
  const tabs = await fetchFn(`${proxyBase}/json/list`);
  const studioUrl = channel && config.resolveChannelUrl ? config.resolveChannelUrl(channel) : null;
  const targetChannelMatch = studioUrl ? studioUrl.match(/channel\/([^\/\?]+)/) : null;
  const targetCid = targetChannelMatch ? targetChannelMatch[1] : null;

  let studioTab = null;
  if (targetCid) {
    studioTab = tabs.find(t => {
      if (t.type !== 'page' || !t.url) return false;
      try {
        const u = new URL(t.url);
        return u.hostname === 'studio.youtube.com' && t.url.includes(targetCid);
      } catch {
        return false;
      }
    });
  }
  if (!studioTab) {
    studioTab = tabs.find(t => {
      if (t.type !== 'page' || !t.url) return false;
      try {
        const u = new URL(t.url);
        return u.hostname === 'studio.youtube.com';
      } catch {
        return false;
      }
    });
  }
  if (!studioTab) {
    studioTab = await postFn(`${proxyBase}/json/new?${studioUrl || STUDIO_URL}`, 'PUT');
    await pause(4000);
  }
  if (studioTab && studioTab.id) {
    try {
      await postFn(`${proxyBase}/json/activate/${studioTab.id}`, 'GET');
    } catch {}
  }
  return studioTab;
}

function parseScheduleTime(schedule) {
  if (!schedule) return null;
  const str = String(schedule).trim();
  const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\s+(\d{1,2}):(\d{2})$/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    const hour = dmyMatch[4].padStart(2, '0');
    const min = dmyMatch[5].padStart(2, '0');
    return {
      day,
      month,
      year,
      hour,
      min,
      time: `${hour}:${min}`,
      formattedDate: `${day} thg ${month}, ${year}`,
      altDate: `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`
    };
  }
  const ymdMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[T\s]+(\d{1,2}):(\d{2})/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10);
    const day = parseInt(ymdMatch[3], 10);
    const hour = ymdMatch[4].padStart(2, '0');
    const min = ymdMatch[5].padStart(2, '0');
    return {
      day,
      month,
      year,
      hour,
      min,
      time: `${hour}:${min}`,
      formattedDate: `${day} thg ${month}, ${year}`,
      altDate: `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`
    };
  }
  return null;
}

async function cmdStatus(deps = {}) {
  const verifyIsolation = deps.verifyIsolation || assertCdpPublishIsolation;
  const openTab = deps.openTab || getStudioTab;
  const createClient = deps.createClient || ((wsUrl) => new CDPClient(wsUrl));
  try {
    await verifyIsolation(deps.isolationOptions);
    const studioTab = openTab === getStudioTab
      ? await openTab(null, { ...deps, skipIsolationCheck: true })
      : await openTab();
    const client = createClient(studioTab.webSocketDebuggerUrl);
    let status;
    try {
      await client.ready;

      status = await client.eval(`(() => {
        const url = window.location.href;
        if (url.includes('accounts.google.com') || url.includes('signin')) {
          return { logged_in: false, state: 'NEED_LOGIN', url: url };
        }
        const channelEl = document.querySelector('#channel-title, #entity-name, .channel-name');
        const channelName = channelEl ? channelEl.innerText.trim() : 'Unknown';
        const uploadBtn = document.querySelector('button[aria-label*="Tải video lên"], button[aria-label*="Upload videos"], #create-icon, button[aria-label*="Tạo"], button[aria-label*="Create"]');
        return {
          logged_in: true,
          state: 'READY',
          channel_name: channelName,
          can_upload: !!uploadBtn,
          url: url
        };
      })()`);
    } finally {
      if (client && typeof client.close === 'function') {
        try {
          await client.close();
        } catch {}
      }
    }

    console.log(JSON.stringify({ ok: true, status }, null, 2));
    return { ok: true, status };
  } catch (err) {
    if (require.main === module) {
      console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
      process.exit(1);
    }
    throw err;
  }
}

// Lightweight frame nudge: a backgrounded Chrome window may draw no frames, so Studio
// never renders its next state. The screenshot is discarded, nothing is written to disk.
async function nudgeFrame(client) {
  await client.send('Page.captureScreenshot', { format: 'jpeg', quality: 10 }, 4000).catch(() => {});
}

/**
 * Block until the video bytes are fully uploaded and Studio's checks report no issues.
 * Throws (so that Save/Schedule is never clicked) on an issue, a quota error or a timeout.
 */
async function waitForUploadAndChecks(client, options = {}) {
  const sleepFn = options.sleepFn || sleep;
  const phase = (timeoutMs) => ({ attempts: Math.ceil(timeoutMs / POLL_INTERVAL_MS), deadline: Date.now() + timeoutMs });
  let budget = phase(options.uploadTimeoutMs || UPLOAD_TIMEOUT_MS);
  let uploaded = false;
  let cleanReads = 0;
  let last = '';

  for (let i = 0; i < budget.attempts && Date.now() < budget.deadline; i++) {
    const state = await client.eval(buildUploadStateEval()).catch(() => null);
    if (state) {
      last = [state.footer, ...(state.panels || [])].map(flattenText).filter(Boolean).join(' | ').slice(0, 300);
      if (state.quotaExceeded) {
        throw new Error('Daily upload limit reached on YouTube Studio');
      }
      if (!uploaded && isUploadComplete(state)) {
        uploaded = true;
        console.error(`    [✓] Upload complete: ${last}`);
        if (options.onUploadComplete) options.onUploadComplete();
        budget = phase(options.checksTimeoutMs || CHECKS_TIMEOUT_MS);
        i = -1;
      }
      if (uploaded) {
        const checks = classifyChecks(state);
        if (checks === 'issue') {
          throw new Error(`YouTube checks reported an issue; Save/Schedule NOT clicked, draft preserved: ${last}`);
        }
        // Two consecutive clean reads guard against a half-rendered status line.
        cleanReads = checks === 'clean' ? cleanReads + 1 : 0;
        if (cleanReads >= 2) {
          console.error('    [✓] YouTube checks complete, no issues found.');
          return;
        }
      }
    } else {
      cleanReads = 0;
    }
    if (i % 5 === 4) {
      console.error(`    [-] Tiến độ: ${last}...`);
      await nudgeFrame(client);
    }
    await sleepFn(POLL_INTERVAL_MS);
  }

  throw new Error(`Timed out waiting for ${uploaded ? 'YouTube checks to complete' : 'the video upload to complete'}; Save/Schedule NOT clicked, draft preserved. Last status: ${last}`);
}

async function cmdUpload(args) {
  if (!args.video || !fs.existsSync(args.video)) {
    console.error(JSON.stringify({ ok: false, error: `Video file not found: ${args.video}` }));
    process.exit(1);
  }

  try {
    const result = await runUpload(args);
    console.log(JSON.stringify(result, null, 2));
    console.error(`\n✓ ĐÃ UPLOAD / LÊN LỊCH THÀNH CÔNG LÊN YOUTUBE!`);
    console.error(`  -> Link: ${result.video_url}`);
    console.error(`  -> Chế độ: ${result.visibility}\n`);
  } catch (err) {
    console.error(JSON.stringify({ success: false, error: err.message, screenshot: err.screenshot }, null, 2));
    process.exit(1);
  }
}

async function runUpload(args, deps = {}) {
  const verifyIsolation = deps.verifyIsolation || assertCdpPublishIsolation;
  const openTab = deps.openTab || getStudioTab;
  const createClient = deps.createClient || ((wsUrl) => new CDPClient(wsUrl));
  const pause = deps.sleep || sleep;
  const stageUpload = deps.stageUpload || config.stageUploadFile;
  const removeStaged = deps.removeStagedUpload || config.removeStagedUpload;
  const videoFile = args.video;

  await verifyIsolation(deps.isolationOptions);

  const title = args.title || path.basename(videoFile, path.extname(videoFile));
  const description = args.description || '';
  const schedData = parseScheduleTime(args.schedule);
  if (args.schedule && !schedData) {
    throw new Error(
      `Invalid YouTube schedule format: ${JSON.stringify(args.schedule)}. Expected "DD/MM/YYYY HH:mm" or "YYYY-MM-DD HH:mm".`
    );
  }
  const visibility = schedData ? 'scheduled' : ((args.visibility || 'unlisted').toLowerCase());
  const thumbnail = args.thumbnail && fs.existsSync(args.thumbnail) ? args.thumbnail : null;

  const channel = args.channel || null;
  const acquireStudioTab = () => (
    openTab === getStudioTab
      ? openTab(channel, { ...deps, skipIsolationCheck: true })
      : openTab(channel)
  );

  console.error(`[-] Chuẩn bị upload video lên YouTube Studio...`);
  console.error(`  - Video: ${videoFile}`);
  console.error(`  - Tiêu đề: ${title}`);
  console.error(`  - Chế độ: ${schedData ? `LÊN LỊCH (${schedData.formattedDate} lúc ${schedData.time})` : visibility.toUpperCase()}`);

  const studioTab = await acquireStudioTab();
  let client = createClient(studioTab.webSocketDebuggerUrl);
  await client.ready;

  let staged = null;
  let stagedThumb = null;
  let handedToChrome = false;
  let thumbHandedToChrome = false;
  let uploadComplete = false;

  try {
    staged = stageUpload(videoFile);
    console.error(`  - Đường dẫn cho Chrome: ${staged.winPath}`);
    if (thumbnail) {
      stagedThumb = stageUpload(thumbnail);
    }

    await client.send('Page.bringToFront').catch(() => {});
    await client.enableDialogHandling();
    await client.dismissModals();

    // 1. Kiểm tra trạng thái đăng nhập
    const isLogin = await client.eval(`(() => {
      return !window.location.href.includes('accounts.google.com') && !window.location.href.includes('signin');
    })()`);

    if (!isLogin) {
      throw new Error('Chưa đăng nhập tài khoản YouTube. Vui lòng mở Chrome đăng nhập vào studio.youtube.com trước.');
    }

    // 1b. Đảm bảo trang Studio ở trạng thái sạch sẽ hoàn toàn
    console.error(`[-] Chuẩn bị giao diện Studio sạch...`);
    const studioUrl = config.resolveChannelUrl ? config.resolveChannelUrl(channel) : null;
    if (studioUrl) {
      const targetChannelMatch = studioUrl.match(/channel\/([^\/\?]+)/);
      const targetCid = targetChannelMatch ? targetChannelMatch[1] : null;

      let curUrl = await client.eval('window.location.href');
      if (targetCid && !curUrl.includes(targetCid)) {
        console.error(`[-] Điều hướng chính xác sang kênh được chỉ định: ${studioUrl}`);
        await client.send('Page.navigate', { url: studioUrl });
        await pause(5000);
        curUrl = await client.eval('window.location.href');
      }

      if (targetCid && !curUrl.includes(targetCid)) {
        throw new Error(`[CRITICAL] Kênh hiện tại (${curUrl}) không khớp với Channel ID đích (${targetCid})! Dừng upload ngay lập tức.`);
      }
    } else {
      console.error(`[-] Không chỉ định kênh cố định: Giữ nguyên kênh đang mở sẵn trên tab Chrome.`);
    }
    await client.dismissModals();

    // 2. Kích hoạt menu Tạo / Tải video lên
    console.error(`[-] Mở hộp thoại tải video lên trên YouTube Studio...`);
    await client.eval(`(() => {
      // 1. Direct upload button on dashboard
      const direct = document.querySelector('#upload-button, [aria-label*="Tải video lên"], ytcp-button#upload-button, button#upload-button');
      if (direct && direct.offsetParent !== null) {
        direct.click();
        return;
      }
      // 2. Create button in top bar
      const create = Array.from(document.querySelectorAll('button, ytcp-button')).find(b => {
        const t = (b.innerText || '').trim();
        const a = b.getAttribute('aria-label') || '';
        return t === 'Tạo' || a === 'Tạo' || a.includes('Create') || b.id === 'create-icon';
      });
      if (create) {
        create.click();
        setTimeout(() => {
          const item = Array.from(document.querySelectorAll('tp-yt-paper-item, ytcp-text-menu #items tp-yt-paper-item, #text-item-0, [role="menuitem"]')).find(i => {
            const txt = i.innerText || '';
            return txt.includes('Tải video lên') || txt.includes('Upload video');
          });
          if (item) item.click();
        }, 1000);
      }
    })()`);

    await pause(2500);

    // 3. Tìm phần tử input file và nạp file video qua CDP DOM.setFileInputFiles
    console.error(`[-] Đang truyền file video vào Chrome qua CDP DOM.setFileInputFiles...`);
    await client.send('DOM.enable');

    let nodeId = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      const evalRes = await client.send('Runtime.evaluate', {
        expression: 'document.querySelector("input[type=\'file\']")'
      });

      if (evalRes.result && evalRes.result.objectId) {
        try {
          const nodeDesc = await client.send('DOM.requestNode', { objectId: evalRes.result.objectId });
          if (nodeDesc && nodeDesc.nodeId) {
            nodeId = nodeDesc.nodeId;
            break;
          }
        } catch {}
      }

      const doc = await client.send('DOM.getDocument', { depth: -1 });
      const fileInputNode = await client.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: 'input[type="file"][name="Filedata"], ytcp-uploads-dialog input[type="file"], input[type="file"]'
      });
      if (fileInputNode && fileInputNode.nodeId) {
        nodeId = fileInputNode.nodeId;
        break;
      }

      await pause(1000);
    }

    if (!nodeId) {
      throw new Error('Không tìm thấy ô input file trên YouTube Studio uploads dialog.');
    }

    await client.send('DOM.setFileInputFiles', {
      files: [staged.winPath],
      nodeId: nodeId
    });
    handedToChrome = true;

    console.error(`✓ Đã nạp file video thành công! Chờ YouTube xử lý metadata dialog...`);

    // 4. Chờ metadata editor xuất hiện đầy đủ cả 2 ô Title và Description (tối đa 35s)
    let editorReady = false;
    for (let i = 0; i < 35; i++) {
      await pause(1000);
      editorReady = await client.eval(`(() => {
        const dialog = document.querySelector('ytcp-uploads-dialog') || document;
        const boxes = dialog.querySelectorAll('#textbox[contenteditable="true"], ytcp-social-suggestions-textbox #textbox');
        const nfk = dialog.querySelector('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"], #not-made-for-kids');
        return !!(boxes.length >= 2 && nfk);
      })()`);
      if (editorReady) break;
    }

    if (!editorReady) {
      throw new Error('Hộp thoại chỉnh sửa chi tiết video (Metadata editor) không xuất hiện sau khi chọn file.');
    }

    await pause(2500);

    // 4b. Lấy trước video URL xem trước từ dialog (nơi URL luôn hiện rõ ràng nhất)
    let preVideoUrl = null;
    for (let urlCheck = 0; urlCheck < 5; urlCheck++) {
      preVideoUrl = await client.eval(`(() => {
        const dialog = document.querySelector('ytcp-uploads-dialog');
        if (!dialog) return null;
        const linkEl = dialog.querySelector('a.ytcp-video-info[href*="youtu.be"], a.style-scope.ytcp-video-info, .video-url-fadeable a, a[href*="youtu.be"]');
        return linkEl && linkEl.href ? linkEl.href : null;
      })()`);
      if (preVideoUrl) break;
      await pause(1000);
    }
    if (preVideoUrl) {
      console.error(`    [✓] Đã nhận diện URL video xem trước: ${preVideoUrl}`);
    }

    // Đảm bảo tiêu đề <= 100 ký tự theo giới hạn bắt buộc của YouTube
    const safeTitle = title.length > 100 ? title.slice(0, 97).trim() + '...' : title;
    console.error(`[-] Điền tiêu đề (${safeTitle.length}/100 ký tự) và mô tả video (${description.length} ký tự)...`);

    // 5. Điền Title và Description (kết hợp execCommand('insertText') + Polymer events + kiểm tra đối soát chống ghi đè bởi Upload Defaults)
    for (let metaAttempt = 0; metaAttempt < 4; metaAttempt++) {
      const metaCheck = await client.eval(`((titleText, descText) => {
        const dialog = document.querySelector('ytcp-uploads-dialog') || document;
        const allBoxes = Array.from(dialog.querySelectorAll('#textbox[contenteditable="true"], ytcp-social-suggestions-textbox #textbox'));
        const titleContainer = dialog.querySelector('#title-textarea, ytcp-video-title, ytcp-mention-textbox[label*="Tiêu đề"], ytcp-mention-textbox[label*="Title"]');
        const descContainer = dialog.querySelector('#description-textarea, ytcp-video-description, ytcp-mention-textbox[label*="Mô tả"], ytcp-mention-textbox[label*="Description"]');
        const titleBox = (titleContainer && titleContainer.querySelector('#textbox')) || allBoxes[0];
        const descBox = (descContainer && descContainer.querySelector('#textbox')) || allBoxes[1];

        function fillPolymerBox(box, text) {
          if (!box || !text) return '';
          box.scrollIntoView({ block: 'center', behavior: 'instant' });
          box.focus();
          try {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(box);
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
            document.execCommand('insertText', false, text);
          } catch {}
          if ((box.innerText || '').trim() !== text.trim()) {
            box.textContent = text;
          }
          box.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
          box.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
          box.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          box.dispatchEvent(new Event('blur', { bubbles: true, composed: true }));
          const host = box.closest('ytcp-social-suggestions-textbox, ytcp-mention-textbox');
          if (host) {
            host.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            host.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          }
          return (box.innerText || '').trim();
        }

        const actualTitle = fillPolymerBox(titleBox, titleText);
        const actualDesc = descBox !== titleBox ? fillPolymerBox(descBox, descText) : '';

        const notForKids = dialog.querySelector('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"] #radioContainer, tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"], #not-made-for-kids');
        if (notForKids) {
          notForKids.click();
        }

        return { actualTitle, actualDesc };
      })(${JSON.stringify(safeTitle)}, ${JSON.stringify(description)})`);

      await pause(800);

      // Kiểm tra lại sau 800ms xem YouTube Upload Defaults có ghi đè lại "Original AI Video Production" không
      const verifyMeta = await client.eval(`(() => {
        const dialog = document.querySelector('ytcp-uploads-dialog') || document;
        const allBoxes = Array.from(dialog.querySelectorAll('#textbox[contenteditable="true"], ytcp-social-suggestions-textbox #textbox'));
        const titleContainer = dialog.querySelector('#title-textarea, ytcp-video-title');
        const descContainer = dialog.querySelector('#description-textarea, ytcp-video-description');
        const titleBox = (titleContainer && titleContainer.querySelector('#textbox')) || allBoxes[0];
        const descBox = (descContainer && descContainer.querySelector('#textbox')) || allBoxes[1];
        return {
          title: titleBox ? (titleBox.innerText || '').trim() : '',
          desc: descBox ? (descBox.innerText || '').trim() : ''
        };
      })()`);

      const titleOk = verifyMeta.title === safeTitle.trim();
      const expectedDefaultFallbackDesc = description.includes('Original AI Video Production');
      const descOk = !description || (
        verifyMeta.desc.length >= Math.min(20, description.trim().length) &&
        (expectedDefaultFallbackDesc || !verifyMeta.desc.includes('Original AI Video Production'))
      );
      if (titleOk && descOk) {
        console.error(`    [✓] Đã xác nhận Tiêu đề (${verifyMeta.title.length} ký tự) & Mô tả (${verifyMeta.desc.length} ký tự) trên YouTube Studio!`);
        break;
      }
      console.error(`    [!] Thử lại điền Tiêu đề/Mô tả (lần ${metaAttempt + 1}/4) — desc hiện tại: "${verifyMeta.desc.slice(0, 40)}"...`);
      await pause(1000);
    }

    // 6. Tải thumbnail (nếu có)
    if (stagedThumb && stagedThumb.winPath) {
      try {
        console.error(`[-] Đang tải thumbnail tùy chỉnh...`);
        const doc = await client.send('DOM.getDocument', { depth: -1 });
        const thumbNode = await client.send('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: 'input#file-loader[type="file"], input[type="file"][accept*="image"]'
        });
        if (thumbNode && thumbNode.nodeId) {
          await client.send('DOM.setFileInputFiles', {
            files: [stagedThumb.winPath],
            nodeId: thumbNode.nodeId
          });
          thumbHandedToChrome = true;
          console.error(`✓ Đã nạp thumbnail thành công.`);
        }
      } catch (thumbErr) {
        console.error(`[!] Bỏ qua thumbnail do lỗi: ${thumbErr.message}`);
      }
    }

    await pause(1000);

    // 7. Vượt qua các bước: Bước 1 (Chi tiết) -> Bước 2 (Thành phần) -> Bước 3 (Kiểm tra) -> Bước 4 (Hiển thị)
    console.error(`[-] Điều hướng qua các bước kiểm tra (Checks) sang bước Hiển thị...`);
    for (let step = 1; step <= 3; step++) {
      await client.eval(`(() => {
        const dialog = document.querySelector('ytcp-uploads-dialog') || document;
        const nextBtn = dialog.querySelector('#next-button button, #next-button, ytcp-button#next-button');
        if (nextBtn) nextBtn.click();
      })()`);
      await pause(1500);
    }

    // 8. Chọn chế độ hiển thị hoặc Lên lịch (scope chặt trong ytcp-uploads-dialog)
    if (schedData) {
      console.error(`[-] Cấu hình LÊN LỊCH: ${schedData.formattedDate} lúc ${schedData.time}...`);
      const scheduleOpened = await client.eval(`(() => {
        const dialog = document.querySelector('ytcp-uploads-dialog') || document;
        const visSelect = dialog.querySelector('ytcp-video-visibility-select');
        if (visSelect && typeof visSelect.expandSecondContainerCollapseOthers === 'function') {
          visSelect.expandSecondContainerCollapseOthers();
          if (typeof visSelect.changeSelectionToSchedule === 'function') {
            visSelect.changeSelectionToSchedule();
          }
          return true;
        }

        const expandBtn = dialog.querySelector('#second-container-expand-button, #schedule-radio-button #radioContainer, #schedule-radio-button, tp-yt-paper-radio-button[name="SCHEDULE"]');
        if (expandBtn) {
          expandBtn.click();
          return true;
        }
        return false;
      })()`);

      if (!scheduleOpened) {
        throw new Error('Không tìm thấy nút tùy chọn Lên lịch (Schedule) trên YouTube Studio');
      }

      await pause(1500);

      // Chờ ytcp-datetime-picker xuất hiện bên trong ytcp-uploads-dialog
      let pickerFound = false;
      for (let pAttempt = 0; pAttempt < 15; pAttempt++) {
        pickerFound = await client.eval(`(() => {
          const dialog = document.querySelector('ytcp-uploads-dialog') || document;
          return !!dialog.querySelector('ytcp-datetime-picker');
        })()`);
        if (pickerFound) break;
        await pause(800);
      }

      if (!pickerFound) {
        throw new Error('ytcp-datetime-picker không xuất hiện sau khi chọn Lên lịch');
      }

      // Điền Date & Time qua Polymer component model-change event
      console.error(`    [-] Điền ngày & giờ: ${schedData.year}-${schedData.month}-${schedData.day} ${schedData.time}...`);
      const setDateRes = await client.eval(`((targetYear, targetMonth, targetDay, targetTime) => {
        try {
          const dialog = document.querySelector('ytcp-uploads-dialog') || document;
          const picker = dialog.querySelector('ytcp-datetime-picker');
          const parent = dialog.querySelector('ytcp-video-visibility-select');
          if (!picker) return { ok: false, error: 'no picker' };

          const dateObj = { year: targetYear, month: targetMonth - 1, day: targetDay };
          const [hStr, mStr] = (targetTime || '08:00').split(':');
          const hours = parseInt(hStr, 10) || 0;
          const mins = parseInt(mStr, 10) || 0;
          const totalSeconds = hours * 3600 + mins * 60;

          const newModel = Object.assign({}, picker.model || {}, {
            date: dateObj,
            selectedTimeOfDayValue: totalSeconds,
            selectedTimezoneIndex: (picker.model && picker.model.selectedTimezoneIndex != null) ? picker.model.selectedTimezoneIndex : 0
          });

          if (typeof picker.fire === 'function') {
            picker.fire('model-change', newModel);
          } else {
            picker.dispatchEvent(new CustomEvent('model-change', { detail: newModel, bubbles: true, composed: true }));
          }

          if (parent && typeof parent.onScheduledVisibilityChange === 'function') {
            parent.onScheduledVisibilityChange({ detail: newModel });
          }

          return {
            ok: true,
            dateString: picker.renderData ? picker.renderData.dateString : null,
            timeString: picker.renderData ? picker.renderData.selectedTimeOfDayString : targetTime,
            model: picker.model
          };
        } catch(err) {
          return { ok: false, error: err.message, stack: err.stack };
        }
      })(${schedData.year}, ${schedData.month}, ${schedData.day}, ${JSON.stringify(schedData.time)})`);

      console.error(`    [+] Kết quả chọn ngày giờ:`, JSON.stringify(setDateRes));
      await pause(1000);

    } else {
      console.error(`[-] Thiết lập chế độ hiển thị: ${visibility.toUpperCase()}...`);
      await client.eval(`((vis) => {
        const dialog = document.querySelector('ytcp-uploads-dialog') || document;
        const radioName = vis === 'public' ? 'PUBLIC' : (vis === 'private' ? 'PRIVATE' : 'UNLISTED');
        const radio = dialog.querySelector(\`tp-yt-paper-radio-button[name="\${radioName}"]\`);
        if (radio) {
          radio.click();
        }
      })(${JSON.stringify(visibility)})`);
      await pause(1000);
    }

    // 9. Lấy đường link YouTube xem trước (ưu tiên preVideoUrl nếu có)
    const videoUrl = preVideoUrl || (await client.eval(`(() => {
      const dialog = document.querySelector('ytcp-uploads-dialog');
      if (!dialog) return null;
      const linkEl = dialog.querySelector('a.ytcp-video-info[href*="youtu.be"], a.ytcp-video-info[href*="youtube.com/shorts/"], a.style-scope.ytcp-video-info, .video-url-fadeable a, a[href*="youtu.be"], a[href*="youtube.com/shorts/"]');
      if (linkEl && linkEl.href) return linkEl.href;
      const m = (dialog.innerText || '').match(/https?:\\/\\/(?:youtu\\.be\\/|youtube\\.com\\/shorts\\/)[A-Za-z0-9_-]+/);
      return m ? m[0] : null;
    })()`));

    // 9b. Wait for the real end of the byte upload, then for clean checks (throws otherwise)
    console.error(`[-] Đang chờ upload hoàn tất và YouTube kiểm tra xong...`);
    await waitForUploadAndChecks(client, {
      sleepFn: pause,
      onUploadComplete: () => { uploadComplete = true; }
    });

    console.error(`[-] Lưu cài đặt xuất bản video...`);
    // 10. Bấm nút LƯU / XUẤT BẢN / LÊN LỊCH (#done-button trong ytcp-uploads-dialog)
    try {
      await Promise.race([
        client.eval(`(() => {
          const dialog = document.querySelector('ytcp-uploads-dialog') || document;
          const doneBtn = dialog.querySelector('#done-button button, #done-button [role="button"], #done-button, button#done-button, ytcp-button#done-button');
          if (doneBtn) doneBtn.click();
        })()`),
        new Promise((_, rej) => setTimeout(() => rej(new Error('EVAL_TIMEOUT')), 4000))
      ]);
    } catch {
      try { client.close(true); } catch {}
      await pause(500);
      const freshTab = await acquireStudioTab();
      client = createClient(freshTab.webSocketDebuggerUrl);
      await client.ready;
    }

    // 10b. Wait briefly for ytcp-prechecks-warning-dialog if preliminary checks are still running.
    // A post-save informational notice is dismissed and counts as confirmed. Anything else fails closed:
    // never bypass preliminary checks by clicking "Publish anyway".
    await pause(3500);
    let prechecksPending = false;
    let finalUrl = videoUrl;
    let publishConfirmed = false;
    try {
      const precheckRes = await Promise.race([
        client.eval(buildPrechecksWarningEval()),
        new Promise((_, rej) => setTimeout(() => rej(new Error('EVAL_TIMEOUT')), 4000))
      ]);
      if (precheckRes && precheckRes.informational) {
        console.warn(PRECHECKS_NOTICE_LOG);
        publishConfirmed = true;
      } else if (precheckRes && precheckRes.detected) {
        console.warn(PRECHECKS_WARNING_LOG);
        prechecksPending = true;
      }
    } catch {
      try { client.close(true); } catch {}
      await pause(500);
      const freshTab = await acquireStudioTab();
      client = createClient(freshTab.webSocketDebuggerUrl);
      await client.ready;
    }

    // 11. Chờ xác nhận rằng hộp thoại ytcp-uploads-dialog đã lưu xong hoặc hiện dialog xác nhận xuất bản/lên lịch
    if (!prechecksPending && !publishConfirmed) {
      for (let w = 0; w < CONFIRM_ATTEMPTS; w++) {
        await pause(1000);
        let checkState = { state: 'WAITING' };
        try {
          checkState = await Promise.race([
            client.eval(buildPublishConfirmEval()),
            new Promise((_, rej) => setTimeout(() => rej(new Error('EVAL_TIMEOUT')), 4000))
          ]);
        } catch (evalErr) {
          // Reconnect CDP client if YouTube Studio popup close froze the WebSocket
          try { client.close(true); } catch {}
          await pause(500);
          const freshTab = await acquireStudioTab();
          client = createClient(freshTab.webSocketDebuggerUrl);
          await client.ready;
          continue;
        }

        if (!finalUrl && checkState.url) finalUrl = checkState.url;
        if (checkState.state === 'PRECHECKS_PENDING') {
          console.warn(PRECHECKS_WARNING_LOG);
          prechecksPending = true;
          break;
        }
        if (checkState.informational) {
          console.warn(PRECHECKS_NOTICE_LOG);
        }
        if (checkState.state === 'QUOTA_LIMIT') {
          throw new Error(checkState.error);
        }
        if (checkState.state === 'CONFIRMED' || checkState.state === 'DIALOG_CLOSED') {
          publishConfirmed = true;
          break;
        }
        if (w % 3 === 2) await nudgeFrame(client);
      }
    }

    if (prechecksPending) {
      throw new Error(PRECHECKS_WARNING_LOG);
    }

    if (!publishConfirmed) {
      throw new Error('Hộp thoại tải lên chưa đóng hoặc chưa xác nhận trạng thái xuất bản/lên lịch sau khi bấm Lưu/Lên lịch!');
    }

    if (!finalUrl) {
      // Fallback: lấy từ dòng đầu tiên trên danh sách video của Studio vừa được cập nhật
      await pause(2000);
      try {
        finalUrl = await Promise.race([
          client.eval(`((expectedTitle) => {
            const rows = Array.from(document.querySelectorAll('ytcp-video-row'));
            const match = rows.find(r => (r.innerText || '').includes(expectedTitle.slice(0, 30))) || rows[0];
            if (match) {
              const a = match.querySelector('a[href*="/video/"]');
              if (a) {
                const m = a.getAttribute('href').match(/\\/video\\/([^\\/\\?]+)/);
                if (m && m[1]) return 'https://youtu.be/' + m[1];
              }
            }
            return null;
          })(${JSON.stringify(safeTitle)})`),
          new Promise((_, rej) => setTimeout(() => rej(new Error('EVAL_TIMEOUT')), 4000))
        ]);
      } catch {}
    }

    try {
      await Promise.race([
        client.eval(`(() => {
          const closeBtn = document.querySelector('ytcp-video-share-dialog #close-button, ytcp-uploads-still-processing-dialog #close-button, tp-yt-paper-dialog #close-button, #dismiss-button');
          if (closeBtn) closeBtn.click();
        })()`),
        new Promise((_, rej) => setTimeout(() => rej(new Error('EVAL_TIMEOUT')), 3000))
      ]);
    } catch {}

    try { client.close(true); } catch {}

    const videoId = finalUrl ? (finalUrl.split('/').pop().split('?')[0]) : null;

    if (!finalUrl || !videoId) {
      throw new Error('Không thể xác nhận video_id hoặc shareable URL từ YouTube Studio sau khi tải lên. Giao diện tải lên chưa hoàn tất hoặc bị gián đoạn!');
    }

    return {
      success: true,
      video_id: videoId,
      video_url: finalUrl,
      title: title,
      visibility: schedData ? `scheduled (${schedData.formattedDate} ${schedData.time})` : visibility,
      uploaded_at: new Date().toISOString()
    };

  } catch (err) {
    const errorDir = path.join(config.PROJECT_DIR, 'renders', 'qa_inspect');
    const errorFile = `yt_error_${Date.now()}.png`;
    let errorScreenshot = path.join(errorDir, errorFile);
    if (client && typeof client.captureDiagnosticScreenshot === 'function') {
      const saved = await client.captureDiagnosticScreenshot(errorFile, errorDir).catch(() => null);
      if (saved) errorScreenshot = saved;
    } else if (client) {
      await client.captureScreenshot(errorScreenshot).catch(() => {});
    }
    if (client) client.close();
    err.screenshot = errorScreenshot;
    throw err;
  } finally {
    if (staged && staged.stagedPath) {
      // Chrome reads the file lazily: deleting it mid-upload would break the preserved draft.
      if (handedToChrome && !uploadComplete) {
        console.error(`[!] Upload not confirmed complete; keeping staged copy: ${staged.stagedPath}`);
      } else if (removeStaged(staged.stagedPath, videoFile)) {
        console.error(`[✓] Removed temporary staged copy: ${staged.stagedPath}`);
      }
    }
    if (stagedThumb && stagedThumb.stagedPath) {
      if (thumbHandedToChrome && !uploadComplete) {
        console.error(`[!] Upload not confirmed complete; keeping staged thumbnail copy: ${stagedThumb.stagedPath}`);
      } else if (removeStaged(stagedThumb.stagedPath, thumbnail)) {
        console.error(`[✓] Removed temporary staged thumbnail copy: ${stagedThumb.stagedPath}`);
      }
    }
  }
}

function parseArgs(argsList) {
  const parsed = {};
  for (let i = 0; i < argsList.length; i++) {
    const arg = argsList[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argsList[i + 1];
      if (next && !next.startsWith('--')) {
        parsed[key] = next;
        i++;
      } else {
        parsed[key] = true;
      }
    }
  }
  return parsed;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';

  if (cmd === 'status') {
    await cmdStatus();
  } else if (cmd === 'upload') {
    const parsed = parseArgs(args.slice(1));
    await cmdUpload(parsed);
  } else {
    console.error('Usage: youtube_uploader.js {status | upload --video <path> [--title <t>] [--description <d>] [--visibility <unlisted|private|public>] [--schedule "DD/MM/YYYY HH:mm"]}');
    process.exit(1);
  }
}

const PRECHECKS_WARNING_LOG = '[YouTube] Prechecks still running — waiting/preserving draft rather than bypassing checks';

const PRECHECKS_NOTICE_LOG = '[YouTube] Video saved/scheduled; YouTube is still running background checks. Review them in Studio before it goes public.';

function flattenText(value) {
  return String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

const UPLOAD_PERCENT = /(?:đã tải (?:lên )?được|đã tải lên(?!\s*xong)|đang tải (?:video )?lên|uploading)[^%\d•|.;\n]{0,20}(\d{1,3})\s?%|(\d{1,3})\s?%\s*(?:uploaded|đã tải lên)/i;
const UPLOAD_PENDING = /đang tải (?:video )?lên|(?<!finished\s+)uploading|sau khi (?:video được )?tải (?:video )?lên|(?:after|once|when)\s+(?:the\s+|your\s+)?(?:video\s+)?(?:has\s+)?(?:upload|finished uploading)/i;
const UPLOAD_DONE = /đã tải (?:video )?lên xong|đã hoàn tất (?:quá trình )?tải (?:video )?lên|upload complete(?!s\b)|finished uploading/i;
// Phases Studio only reports once the bytes are on its servers. A bare "xử lý" / "processing" is not one.
const POST_UPLOAD_PHASE = /đang xử lý|đang kiểm tra|đã xử lý xong|đã kiểm tra xong|processing (?:up to|hd|sd|4k|\d)|finished processing|checking|checks? complete/i;

function isUploadComplete(state) {
  const footer = flattenText(state && state.footer);
  const percent = footer.match(UPLOAD_PERCENT);
  if (percent) return Number(percent[1] || percent[2]) === 100;
  if (UPLOAD_PENDING.test(footer)) return false;
  if (UPLOAD_DONE.test(footer) || POST_UPLOAD_PHASE.test(footer)) return true;
  return ((state && state.panels) || []).some((raw) => {
    const t = flattenText(raw);
    return !UPLOAD_PENDING.test(t) && UPLOAD_DONE.test(t);
  });
}

const NONE_SRC = '(?:không\\s+(?:phát hiện(?:\\s+thấy)?|tìm thấy)\\s+(?:bất kỳ\\s+)?vấn đề(?:\\s+nào)?|no\\s+(?:copyright\\s+)?issues?\\s+(?:were\\s+)?(?:found|detected))';
const CHECK_SEP = '[\\s.:•—–|-]*';
const FOOTER_CLEAN = new RegExp(`(?:đã kiểm tra xong|checks complete)${CHECK_SEP}${NONE_SRC}${CHECK_SEP}$`, 'i');
const COPYRIGHT_PANEL = /bản quyền|copyright/i;
const COMMUNITY_PANEL = /nguyên tắc cộng đồng|community guidelines/i;
const COPYRIGHT_CLEAN = new RegExp(`(?:đã kiểm tra xong vấn đề về bản quyền|copyright check complete)${CHECK_SEP}${NONE_SRC}${CHECK_SEP}$`, 'i');
const COMMUNITY_CLEAN = new RegExp(`(?:quá trình kiểm tra liên quan đến nguyên tắc cộng đồng đã hoàn tất|community guidelines check complete)${CHECK_SEP}${NONE_SRC}${CHECK_SEP}$`, 'i');
const NEGATED_FINDING = /không\s+phát hiện|no\s+(?:(?:copyright|community guidelines|policy)\s+)?(?:issues?|claims?|strikes?)(?:\s+(?:or|and)\s+(?:issues?|claims?|strikes?))*\s+(?:were\s+)?(?:found|detected)/gi;
const ISSUE_FOUND = /đã phát hiện|(?:claims?|issues?)\s+(?:was\s+|were\s+)?(?:found|detected)/i;

/**
 * Studio checks state: 'clean' | 'issue' | 'pending'. Clean means the footer summary reports
 * no issues, or both the copyright and the Community Guidelines panels do.
 */
function classifyChecks(state) {
  const footer = flattenText(state && state.footer);
  const panels = ((state && state.panels) || []).map(flattenText);

  if ([footer, ...panels].some((text) => ISSUE_FOUND.test(text.replace(NEGATED_FINDING, '')))) {
    return 'issue';
  }

  const confirmsCopyright = (text) => !COMMUNITY_PANEL.test(text) && COPYRIGHT_CLEAN.test(text);
  const confirmsCommunity = (text) => !COPYRIGHT_PANEL.test(text) && COMMUNITY_CLEAN.test(text);
  const hasUnconfirmedPanel = panels.some(
    (text) => (COPYRIGHT_PANEL.test(text) || COMMUNITY_PANEL.test(text)) && !confirmsCopyright(text) && !confirmsCommunity(text)
  );
  if (!hasUnconfirmedPanel && (FOOTER_CLEAN.test(footer) || (panels.some(confirmsCopyright) && panels.some(confirmsCommunity)))) {
    return 'clean';
  }
  return 'pending';
}

// Self-contained: serialized with toString() and evaluated inside the Studio page.
function readUploadStateInDom(doc) {
  const dialog = doc.querySelector('ytcp-uploads-dialog');
  if (!dialog) return null;
  const label = dialog.querySelector('.progress-label') || dialog.querySelector('ytcp-video-upload-progress');
  const text = dialog.innerText || '';
  return {
    footer: (label && label.innerText) || '',
    panels: Array.from(dialog.querySelectorAll('ytcp-video-upload-progress-hover')).map((e) => e.textContent || ''),
    quotaExceeded: text.includes('giới hạn tải video lên hằng ngày') || text.includes('Daily upload limit reached')
  };
}

function buildUploadStateEval() {
  return `(${readUploadStateInDom.toString()})(document)`;
}

// Self-contained: serialized into the Studio page. offsetParent is null for position:fixed
// dialogs, so visibility comes from computed style plus a non-zero box.
function isDialogVisibleInDom(el) {
  const hidden = (node) => {
    const style = getComputedStyle(node);
    return style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
  };
  const boxed = (node) => {
    if (!node || hidden(node)) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  if (!el || hidden(el)) return false;
  // The custom-element host can be zero-sized while the dialog inside it is on screen.
  return boxed(el) || boxed(el.querySelector && el.querySelector('tp-yt-paper-dialog, #dialog'));
}

// Self-contained: serialized with toString() and evaluated inside the Studio page.
function inspectPrechecksWarningInDom(doc) {
  function isVisible(el) {
    if (!el) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const style = getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) {
          return false;
        }
      } catch {}
    }
    if (el.offsetParent != null) return true;
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) return true;
    }
    return typeof el.hasAttribute === 'function' && el.hasAttribute('opened');
  }

  function textOf(el) {
    return String((el && (el.innerText || el.textContent)) || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  const preDialog = doc.querySelector('ytcp-prechecks-warning-dialog');
  if (!isVisible(preDialog)) {
    return { detected: false, dismissed: false, informational: false };
  }

  // Informational post-save notice: recognized only when every signal matches, otherwise fail closed.
  // Its body mentions possible strikes/restrictions, so only wording for an actual finding disqualifies it.
  const candidates = typeof preDialog.querySelectorAll === 'function'
    ? Array.from(preDialog.querySelectorAll('button, ytcp-button, tp-yt-paper-button, [role="button"]')).filter(isVisible)
    : [];
  // ytcp-button wraps a native <button>: keep only the innermost element of each control.
  const buttons = candidates.filter((el) => !candidates.some((other) => other !== el && typeof el.contains === 'function' && el.contains(other)));
  const body = textOf(preDialog);
  if (
    buttons.length === 1 &&
    /^(got it|đã hiểu)$/.test(textOf(buttons[0])) &&
    /still checking|vẫn đang kiểm tra/.test(body) &&
    !/copyright|claim|violat|bản quyền|khiếu nại|vi phạm/.test(body)
  ) {
    buttons[0].click();
    return { detected: true, dismissed: true, informational: true };
  }

  // Never click #secondary-action-button ("Publish anyway" / "xuất bản") to bypass preliminary checks.
  // Safely return to the upload dialog via #primary-action-button (Back/Close) when visible.
  const priBtn = preDialog.querySelector('#primary-action-button button, #primary-action-button');
  if (isVisible(priBtn) && !/publish|xuất bản/.test(textOf(priBtn))) {
    priBtn.click();
    return { detected: true, dismissed: true, informational: false };
  }
  return { detected: true, dismissed: false, informational: false };
}

function buildPrechecksWarningEval() {
  return `(${inspectPrechecksWarningInDom.toString()})(document)`;
}

function buildPublishConfirmEval() {
  return `(() => {
    const pre = (${inspectPrechecksWarningInDom.toString()})(document);
    if (pre.informational) {
      return { state: 'CONFIRMED', informational: true, url: null };
    }
    if (pre.detected) {
      return { state: 'PRECHECKS_PENDING', dismissed: pre.dismissed, url: null };
    }
    const isVisible = ${isDialogVisibleInDom.toString()};
    const shareDialog = Array.from(document.querySelectorAll('ytcp-video-share-dialog, ytcp-uploads-still-processing-dialog')).find(isVisible);
    const upDialog = document.querySelector('ytcp-uploads-dialog');
    const upDialogOpen = upDialog && (isVisible(upDialog) || upDialog.hasAttribute('opened'));
    if (shareDialog && /đã lên lịch|đã lưu|đã xuất bản|scheduled|video published|saved/i.test((shareDialog.innerText || '').normalize('NFC'))) {
      const link = shareDialog.querySelector('a[href*="youtu.be"], a[href*="youtube.com/shorts/"], .share-url a');
      const shareUrl = link ? link.href : null;
      const closeBtn = shareDialog.querySelector('#close-button, ytcp-button#close-button');
      if (closeBtn) closeBtn.click();
      return { state: 'CONFIRMED', url: shareUrl };
    }
    if (!upDialogOpen) {
      return { state: 'DIALOG_CLOSED', url: null };
    }
    const errText = upDialog ? (upDialog.innerText || '') : '';
    if (errText.includes('giới hạn tải video lên hằng ngày') || errText.includes('Daily upload limit reached')) {
      return { state: 'QUOTA_LIMIT', error: 'Daily upload limit reached on YouTube Studio' };
    }
    return { state: 'WAITING', url: null };
  })()`;
}

module.exports = {
  PRECHECKS_WARNING_LOG,
  PRECHECKS_NOTICE_LOG,
  inspectPrechecksWarningInDom,
  buildPrechecksWarningEval,
  buildPublishConfirmEval,
  isDialogVisibleInDom,
  isUploadComplete,
  classifyChecks,
  waitForUploadAndChecks,
  getStudioTab,
  runUpload,
  cmdStatus,
  fetchJson,
  postPut,
};

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

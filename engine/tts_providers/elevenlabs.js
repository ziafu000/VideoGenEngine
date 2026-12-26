'use strict';

/**
 * engine/tts_providers/elevenlabs.js: Optional ElevenLabs Chrome CDP TTS Adapter.
 *
 * Drives an authenticated ElevenLabs Text-to-Speech browser tab over CDP using inline
 * storyboard.voice_profiles entries, previousHistoryId polling, MD5 anti-doubling guard,
 * and non-blocking quota-axi preflight telemetry.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getClientForPage, sleep } = require('../cdp');
const config = require('../config');
const lifecycle = require('../lifecycle');
const jev = require('../jev');
const helpers = require('./helpers');

const METADATA = Object.freeze({
  id: 'elevenlabs',
  aliases: ['eleven', 'eleven-labs'],
  name: 'ElevenLabs (Optional CDP)',
  mode: 'cdp-browser',
  hardware: 'Browser CDP',
  languages: ['multi'],
  license: 'Commercial (CDP)',
  recommended: 'optional_cdp',
  implemented: true,
  requiresBridge: true,
  import_name: null,
  alt_import_names: [],
  missing_package: null,
  python_env_key: null,
  requirements_file: null,
  default_model: 'eleven_v3',
  default_backend: 'cdp',
  capabilities: {
    tts: true,
    voice_cloning: false,
    paralinguistic_tags: false,
    batch: false,
    onnx_cpu: false
  },
  setup_hint: 'Optional Chrome CDP tab (elevenlabs.io) via ./videogen bridge.',
  fix_command: './videogen bridge',
  fallback_suggestion: '--tts chatterbox, --tts vieneu, --tts f5-tts, or --tts none'
});

const DEFAULT_PROFILES = {
  Hero: {
    voiceName: 'Adam',
    searchKey: 'Adam',
    speed: 1.0,
    stability: 0.50,
    similarity: 0.75,
    style: 0.00
  },
  CoHost: {
    voiceName: 'Rachel',
    searchKey: 'Rachel',
    speed: 1.0,
    stability: 0.50,
    similarity: 0.75,
    style: 0.00
  },
  System: {
    voiceName: 'Marcus',
    searchKey: 'Marcus',
    speed: 0.95,
    stability: 0.60,
    similarity: 0.85,
    style: 0.00
  },
  Narrator: {
    voiceName: 'Brian',
    searchKey: 'Brian',
    model: 'eleven_v3',
    speed: 1.05,
    stability: 0.42,
    similarity: 0.80,
    style: 0.18
  },
  Dual_Voice: {
    voiceName: 'Adam',
    searchKey: 'Adam',
    speed: 1.0,
    stability: 0.50,
    similarity: 0.75,
    style: 0.00
  },
  narrator: {
    voiceName: 'Brian',
    searchKey: 'Brian',
    model: 'eleven_v3',
    speed: 1.05,
    stability: 0.42,
    similarity: 0.80,
    style: 0.18
  },
  narrator_fresh: {
    voiceName: 'Brian',
    searchKey: 'Brian',
    model: 'eleven_v3',
    speed: 1.05,
    stability: 0.42,
    similarity: 0.80,
    style: 0.18
  }
};

async function getElevenLabsClient() {
  const client = await getClientForPage('elevenlabs.io');
  const winDownloads = config.toWinPath(config.WIN_DOWNLOADS_DIR);
  try {
    await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: winDownloads });
    await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: winDownloads, eventsEnabled: true });
  } catch {}
  return client;
}

function getNewestDownload(downloadsDir) {
  try {
    const files = fs.readdirSync(downloadsDir)
      .filter(f => f.endsWith('.mp3') && !f.endsWith('.crdownload'))
      .map(f => ({ name: f, time: fs.statSync(path.join(downloadsDir, f)).mtime.getTime() }))
      .sort((a, b) => b.time - a.time);
    return files.length > 0 ? files[0] : null;
  } catch {
    return null;
  }
}

async function handleObstacles(cdp, jevClient = jev) {
  try {
    const obstacleInfo = await cdp.evaluate(`(() => {
      const dialog = document.querySelector('[role="dialog"]:not([data-voice-menu]), [role="alertdialog"], .modal');
      if (!dialog) return null;
      return {
        text: dialog.innerText ? dialog.innerText.slice(0, 300).replace(/[\\r\\n]+/g, ' ') : ''
      };
    })()`);

    if (obstacleInfo && obstacleInfo.text) {
      const parsed = jevClient.obstacle(obstacleInfo.text);
      if (parsed.has_obstacle) {
        console.warn(`    [!] TypeSafe Jev phát hiện popup ElevenLabs: ${parsed.obstacle_type} (${parsed.action || 'dismiss'})`);
        await cdp.evaluate(`(() => {
          const btn = document.querySelector('button[aria-label="Close"], button[aria-label="Đóng"], button[data-testid="close-button"]');
          if (btn) btn.click();
        })()`);
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
    }
  } catch {}
}

async function setVoice(cdp, profile) {
  const voiceName = profile.voiceName || profile.searchKey || 'Adam';

  await cdp.evaluate(`(() => {
    const tab = Array.from(document.querySelectorAll("button, [role=\\"tab\\"]")).find(e => e.innerText && e.innerText.trim() === "Settings");
    if (tab) tab.click();
  })()`);
  await sleep(400);

  const cur = await cdp.evaluate(`(() => {
    const h = Array.from(document.querySelectorAll("h5, h4, h6")).find(e => e.innerText && e.innerText.trim() === "Voice");
    if (h && h.parentElement) {
      const btn = h.parentElement.querySelector("button");
      if (btn) return btn.innerText.replace(/@keyframes[^{]+{[^}]+}/g, "").trim();
    }
    const btn = document.querySelector('button[aria-label*="Select voice"]');
    return btn ? btn.innerText.replace(/@keyframes[^{]+{[^}]+}/g, '').trim().replace(/\\s+/g, ' ') : '';
  })()`);

  if (cur && cur.includes(voiceName)) {
    return;
  }

  console.log(`    [-] Chuyển giọng ElevenLabs sang: ${voiceName}...`);

  await cdp.evaluate(`(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const isOpen = dialogs.some(d => d.innerText && (d.innerText.includes("Explore") || d.innerText.includes("My Voices")));
    if (!isOpen) {
      const h = Array.from(document.querySelectorAll("h5, h4, h6")).find(e => e.innerText && e.innerText.trim() === "Voice");
      if (h && h.parentElement) {
        const btn = h.parentElement.querySelector("button");
        if (btn) { btn.click(); return; }
      }
      const btn = document.querySelector('button[aria-label*="Select voice"]');
      if (btn) btn.click();
    }
  })()`);
  await sleep(1000);

  await cdp.evaluate(`(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const voiceDialog = dialogs.find(d => d.innerText && (d.innerText.includes("Explore") || d.innerText.includes("My Voices")));
    if (!voiceDialog) return;
    const el = Array.from(voiceDialog.querySelectorAll('button, [role="tab"]')).find(e => e.innerText && e.innerText.trim() === "Explore");
    if (el) el.click();
  })()`);
  await sleep(600);

  const searchKey = profile.searchKey || voiceName;

  await cdp.evaluate(`(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const voiceDialog = dialogs.find(d => d.innerText && (d.innerText.includes("Explore") || d.innerText.includes("My Voices")));
    if (!voiceDialog) return;
    const input = voiceDialog.querySelector('input[placeholder="Start typing to search..."]');
    if (!input) return;
    input.focus();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    nativeInputValueSetter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    nativeInputValueSetter.call(input, ${JSON.stringify(searchKey)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);

  let clicked = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    await sleep(500);
    const res = await cdp.evaluate(`(() => {
      const key = ${JSON.stringify(voiceName)};
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
      const voiceDialog = dialogs.find(d => d.innerText && (d.innerText.includes("Explore") || d.innerText.includes("My Voices")));
      if (!voiceDialog) return { ok: false };

      const lis = Array.from(voiceDialog.querySelectorAll('li'));
      if (lis.length === 0) return { ok: false };

      const match = (key.toLowerCase() === "marcus")
        ? (lis.find(li => li.innerText && li.innerText.toLowerCase().includes("robotic")) || lis.find(li => li.innerText && li.innerText.includes(key)))
        : (lis.find(li => li.innerText && li.innerText.includes(key)) || lis[0]);

      if (!match) return { ok: false };
      const btn = match.querySelector("button[class*='inset-0']") || match.querySelector("button");
      if (btn) {
        btn.click();
        return { ok: true };
      }
      return { ok: false };
    })()`);

    if (res && res.ok) {
      clicked = true;
      break;
    }
  }

  if (!clicked) {
    console.warn(`    [!] Không tìm thấy element cho giọng ${voiceName}`);
  }
  await sleep(1000);
}

async function getLatestHistoryItem(cdp) {
  try {
    const res = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        try {
          const key = Object.keys(localStorage).find(k => k.startsWith('firebase:authUser'));
          if (!key) return null;
          const user = JSON.parse(localStorage.getItem(key));
          const token = user?.stsTokenManager?.accessToken;
          if (!token) return null;

          const histRes = await fetch('https://api.us.elevenlabs.io/v1/history?page_size=5&source=TTS', {
            headers: { 'Authorization': 'Bearer ' + token }
          });
          const histData = await histRes.json();
          const item = histData.history && histData.history[0];
          return item ? { id: item.history_item_id, text: item.text, date_unix: item.date_unix } : null;
        } catch (e) {
          return null;
        }
      })()`,
      awaitPromise: true,
      returnByValue: true
    });
    return res?.result?.value || null;
  } catch {
    return null;
  }
}

function normalizeElevenLabsHistoryText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function matchElevenLabsHistoryItem(items, targetText, previousHistoryId = null) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const targetSnippet = normalizeElevenLabsHistoryText(targetText).slice(0, 30);
  if (!targetSnippet) return null;
  return items.find(it => {
    if (!it || !it.id) return false;
    if (previousHistoryId && it.id === previousHistoryId) return false;
    const itText = normalizeElevenLabsHistoryText(it.text || '');
    if (!itText || itText.length < 5) return false;
    return itText.includes(targetSnippet) || (itText.length >= 10 && targetSnippet.includes(itText.slice(0, 20)));
  }) || null;
}

async function generateClip(cdp, rawText, destFile, profile, previousAudioHashes = new Set(), knownPrevHistoryId = null) {
  const text = helpers.cleanDialogueText(rawText);
  if (!text || text.length === 0) {
    console.log(`    [-] Văn bản rỗng, bỏ qua.`);
    return null;
  }

  const dir = path.dirname(destFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const beforeDownload = getNewestDownload(config.WIN_DOWNLOADS_DIR);

  await handleObstacles(cdp);
  await setVoice(cdp, profile);

  const initialLatest = await getLatestHistoryItem(cdp);
  const previousHistoryId = knownPrevHistoryId || (initialLatest ? initialLatest.id : null);
  if (previousHistoryId) {
    console.log(`    [-] History item trước đó: ${previousHistoryId.slice(0, 10)}...`);
  }

  console.log(`    [-] Xóa trắng editor và nhập văn bản TTS: "${text.slice(0, 45)}..."`);
  await cdp.evaluate(`(() => {
    const clearBtn = document.querySelector('button[aria-label="Clear text"], button[data-agent-tooltip="Clear text"]');
    if (clearBtn) clearBtn.click();

    const pm = document.querySelector(".ProseMirror, [contenteditable=\\"true\\"]");
    if (pm) {
      pm.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      pm.dispatchEvent(new Event("input", { bubbles: true }));
    }
  })()`);
  await sleep(300);

  await cdp.evaluate(`(() => {
    const pm = document.querySelector(".ProseMirror, [contenteditable=\\"true\\"]");
    if (pm) {
      pm.focus();
      const cur = (pm.innerText || "").trim();
      if (cur.length > 0 && !cur.includes("Type your text")) {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
      document.execCommand("insertText", false, ${JSON.stringify(text)});
      pm.dispatchEvent(new Event("input", { bubbles: true }));
    }
  })()`);
  await sleep(400);

  const editorInspection = await cdp.evaluate(`(() => {
    const pm = document.querySelector(".ProseMirror, [contenteditable=\\"true\\"]");
    return pm ? (pm.innerText || '').trim() : '';
  })()`);
  if (!editorInspection || (!editorInspection.includes(text.slice(0, 20)) && !editorInspection.includes(text.slice(-20)))) {
    console.warn(`    [!] Cảnh báo editor text chưa đồng bộ. Thực hiện chèn lại khẩn cấp...`);
    await cdp.evaluate(`(() => {
      const pm = document.querySelector(".ProseMirror, [contenteditable=\\"true\\"]");
      if (pm) {
        pm.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, ${JSON.stringify(text)});
        pm.dispatchEvent(new Event("input", { bubbles: true }));
      }
    })()`);
    await sleep(400);
  }

  await cdp.evaluate(`(() => {
    const tab = Array.from(document.querySelectorAll("button, [role=\\"tab\\"]")).find(e => e.innerText === "History");
    if (tab) tab.click();
    const hi = document.querySelector("input[placeholder*='history' i]");
    if (hi && hi.value) {
      hi.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      hi.dispatchEvent(new Event("input", { bubbles: true }));
    }
  })()`);
  await sleep(400);

  console.log(`    [-] Bấm Generate speech (Eleven v3)...`);
  const clicked = await cdp.evaluate(`(() => {
    const btn = document.querySelector('[data-testid="tts-generate"]') ||
      Array.from(document.querySelectorAll("button")).find(b => b.innerText.includes("Generate speech") || b.innerText.includes("Regenerate speech"));
    if (btn && !btn.disabled) {
      btn.click();
      return true;
    }
    return false;
  })()`);

  if (!clicked) {
    throw new Error('Nút Generate speech bị vô hiệu hóa hoặc không tìm thấy!');
  }

  let ready = false;
  let sawLoading = false;
  process.stdout.write('    [-] Đang tổng hợp âm thanh: ');

  for (let i = 0; i < 40; i++) {
    await sleep(600);
    const state = await cdp.evaluate(`(() => {
      const b = document.querySelector('[data-testid="tts-generate"]') ||
        Array.from(document.querySelectorAll("button")).find(el => el.innerText.includes("Generate speech") || el.innerText.includes("Regenerate speech"));
      const errBanner = document.querySelector('[role="alert"], [class*="destructive"], [class*="error-message"]');
      const isLoading = b && (b.getAttribute("data-loading") === "true" || b.disabled);
      return {
        isLoading: !!isLoading,
        errorText: errBanner ? errBanner.innerText.trim().replace(/[\\r\\n]+/g, ' ') : null
      };
    })()`);

    if (state && state.errorText) {
      process.stdout.write(' ✗\n');
      throw new Error(`ElevenLabs báo lỗi TTS: ${state.errorText}`);
    }

    if (state && state.isLoading) {
      sawLoading = true;
      process.stdout.write('L');
    } else if (sawLoading || (i > 4 && !state.isLoading)) {
      ready = true;
      break;
    } else {
      process.stdout.write('.');
    }
  }
  process.stdout.write(ready ? ' ✓\n' : ' ✗\n');

  if (!ready) {
    throw new Error('Timeout khi chờ ElevenLabs tạo âm thanh!');
  }

  await sleep(1500);

  let audioSaved = false;
  let matchedHistoryItem = null;

  process.stdout.write('    [-] Chờ index audio mới trong ElevenLabs history: ');
  for (let poll = 0; poll < 20; poll++) {
    await sleep(1000);
    const histRes = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        try {
          const key = Object.keys(localStorage).find(k => k.startsWith('firebase:authUser'));
          if (!key) return { error: 'no_auth' };
          const user = JSON.parse(localStorage.getItem(key));
          const token = user?.stsTokenManager?.accessToken;
          if (!token) return { error: 'no_token' };

          const res = await fetch('https://api.us.elevenlabs.io/v1/history?page_size=5&source=TTS', {
            headers: { 'Authorization': 'Bearer ' + token }
          });
          const data = await res.json();
          const items = data.history || [];
          return {
            ok: true,
            items: items.map(h => {
              const textVal = h.text || (h.dialogue && Array.isArray(h.dialogue) && h.dialogue[0]?.text) || '';
              return { id: h.history_item_id, text: textVal, date_unix: h.date_unix };
            })
          };
        } catch (e) {
          return { error: e.message };
        }
      })()`,
      awaitPromise: true,
      returnByValue: true
    });

    const items = histRes?.result?.value?.items || [];
    const match = matchElevenLabsHistoryItem(items, text, previousHistoryId);

    if (match) {
      matchedHistoryItem = match;
      process.stdout.write(` ✓ [ID: ${match.id.slice(0, 8)}]\n`);
      break;
    } else {
      process.stdout.write('.');
    }
  }

  if (matchedHistoryItem && matchedHistoryItem.id) {
    try {
      const b64Data = await cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          try {
            const key = Object.keys(localStorage).find(k => k.startsWith('firebase:authUser'));
            const user = JSON.parse(localStorage.getItem(key));
            const token = user?.stsTokenManager?.accessToken;

            const audioRes = await fetch('https://api.us.elevenlabs.io/v1/history/' + ${JSON.stringify(matchedHistoryItem.id)} + '/audio', {
              headers: { 'Authorization': 'Bearer ' + token }
            });
            const buffer = await audioRes.arrayBuffer();
            const bytes = new Uint8Array(buffer);
            let binary = '';
            const len = bytes.byteLength;
            for (let i = 0; i < len; i++) {
              binary += String.fromCharCode(bytes[i]);
            }
            return { ok: true, b64: btoa(binary), size: len };
          } catch (e) {
            return { error: e.message };
          }
        })()`,
        awaitPromise: true,
        returnByValue: true
      });

      const resVal = b64Data?.result?.value;
      if (resVal && resVal.ok && resVal.b64 && resVal.size > 2000) {
        const buffer = Buffer.from(resVal.b64, 'base64');
        lifecycle.writeFileAtomically(destFile, buffer);
        audioSaved = true;
      }
    } catch (err) {
      console.warn(`    [!] Lỗi fetch audio trực tiếp: ${err.message}`);
    }
  }

  if (!audioSaved) {
    console.warn(`    [!] Fallback sang tải qua UI button...`);
    for (let attempt = 0; attempt < 8; attempt++) {
      await sleep(attempt === 0 ? 3000 : 2000);

      await cdp.evaluate(`(() => {
        const btn = document.querySelector('button[aria-label="Download Audio"]')
          || document.querySelector('[data-testid="audio-player-download-button"]')
          || document.querySelector('button[aria-label="Download"]');
        if (btn) btn.click();
      })()`);

      await sleep(1500);
      const newest = getNewestDownload(config.WIN_DOWNLOADS_DIR);
      if (newest) {
        const isNew = !beforeDownload || (newest.name !== beforeDownload.name) || (newest.time > beforeDownload.time);
        if (isNew) {
          const downloadedFile = path.join(config.WIN_DOWNLOADS_DIR, newest.name);
          try {
            if (fs.existsSync(downloadedFile) && fs.statSync(downloadedFile).size > 2000) {
              lifecycle.writeFileAtomically(destFile, fs.readFileSync(downloadedFile));
              audioSaved = true;
              break;
            }
          } catch {}
        }
      }
    }
  }

  if (!audioSaved || !fs.existsSync(destFile) || fs.statSync(destFile).size < 2000) {
    throw new Error('Không thể tải hoặc lưu file MP3 từ ElevenLabs!');
  }

  const fileHash = crypto.createHash('md5').update(fs.readFileSync(destFile)).digest('hex');
  if (previousAudioHashes.has(fileHash)) {
    throw new Error(`PHÁT HIỆN LỖI LẶP VOICE: File vừa tạo (${path.basename(destFile)}) có MD5 trùng 100% với một shot trước đó (${fileHash})! Dừng lại ngay lập tức.`);
  }
  previousAudioHashes.add(fileHash);

  console.log(`    [✓] Đã lưu voice clip: ${destFile} (${fs.statSync(destFile).size} bytes | MD5: ${fileHash.slice(0, 10)})`);
  return { file: destFile, historyId: matchedHistoryItem ? matchedHistoryItem.id : null, hash: fileHash };
}

function resolveElevenLabsProfile(rawProf = {}) {
  const safeProf = (rawProf && typeof rawProf === 'object') ? rawProf : {};
  const pickNonEmpty = (...candidates) => {
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().length > 0) return c.trim();
    }
    return '';
  };
  const explicitName = pickNonEmpty(safeProf.voiceName, safeProf.voice_name, safeProf.voice);
  const voiceName = explicitName || 'Brian - Relatable Everyman';
  const explicitKey = pickNonEmpty(safeProf.searchKey, safeProf.search_key);
  const derivedKey = explicitName ? explicitName.split(/\s*[-–—]\s*/)[0].trim() : '';
  const searchKey = explicitKey || derivedKey || 'Brian';
  return {
    ...safeProf,
    voiceName,
    searchKey
  };
}

function preflightElevenLabsQuota(pendingShots) {
  const totalChars = pendingShots.reduce((sum, s) => sum + s.text.length, 0);
  console.log(`\n--- TIỀN KIỂM HẠN NGẠCH ELEVENLABS (QUOTA PREFLIGHT) ---`);
  console.log(`  [i] Ước tính: ${pendingShots.length} shot(s) cần tổng hợp (~${totalChars} ký tự).`);

  if (totalChars === 0) {
    console.log(`  [✓] Không có ký tự nào cần tạo mới.`);
    return { ok: true, totalChars };
  }

  try {
    const { spawnSync } = require('child_process');
    const res = spawnSync('quota-axi', ['--provider', 'elevenlabs', '--json'], {
      encoding: 'utf8',
      timeout: 5000
    });
    if (res.stdout) {
      try {
        const data = JSON.parse(res.stdout);
        const p = data.providers?.find(item => item.provider === 'elevenlabs');
        if (p) {
          if (p.notSetUp || p.state?.status === 'auth_required') {
            console.log(`  [i] quota-axi: ElevenLabs API key chưa cấu hình CLI. Tiếp tục tổng hợp qua phiên CDP trực tiếp.`);
          } else {
            const avail = p.quotaSemantics?.effectiveAvailability?.[0];
            const win = p.windows?.[0];
            const pct = avail?.effectivePercentRemaining ?? win?.percentRemaining ?? null;
            const resetsAt = win?.resetsAt || 'N/A';
            if (pct !== null && pct <= 0) {
              console.warn(`  [!] CẢNH BÁO: Hạn ngạch ElevenLabs đã cạn (0%)! Reset: ${resetsAt}`);
              console.warn(`      Việc tạo ${totalChars} ký tự có thể gặp lỗi quota_exceeded.`);
            } else if (pct !== null && pct <= 10) {
              console.warn(`  [!] CẢNH BÁO: Hạn ngạch ElevenLabs sắp hết (~${pct}%)! Cần ~${totalChars} ký tự.`);
            } else if (pct !== null) {
              console.log(`  [✓] Hạn ngạch ElevenLabs khả dụng: ~${pct}% (Reset: ${resetsAt}).`);
            }
          }
        }
      } catch {}
    }
  } catch {}
  return { ok: true, totalChars };
}

async function generateAllVoicesElevenLabs(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const shots = (storyboardData && storyboardData.shots) || [];
  const profiles = (storyboardData && storyboardData.voice_profiles) || {};
  const force = Boolean(options && options.force);
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'shorts');

  console.log(`\n=== BẮT ĐẦU TỔNG HỢP VOICE TIẾNG VIỆT (ELEVEN V3): ${episodeName.toUpperCase()} ===`);
  console.log(`Thư mục đích: ${outDir}`);

  const computeElevenHash = (s, voiceoverText) => {
    const speaker = (s.voice && (s.voice.speaker || s.voice.voice_model))
      || (s.audio && (s.audio.speaker || s.audio.voice_model))
      || s.speaker
      || s.voice_model
      || 'narrator';
    const rawProf = profiles[speaker] || DEFAULT_PROFILES[speaker] || DEFAULT_PROFILES.narrator || DEFAULT_PROFILES.Hero;
    const prof = resolveElevenLabsProfile(rawProf);
    const contentHash = helpers.computeTtsShotHash({
      provider: 'elevenlabs',
      model: prof.model || 'eleven_v3',
      backend: 'cdp',
      text: voiceoverText,
      voice: prof.voiceName,
      profile: speaker,
      speed: prof.speed !== undefined ? prof.speed : null,
      temperature: null,
      refAudioFingerprint: '',
      refText: '',
      studioEq: null
    });
    return { speaker, prof, contentHash };
  };

  const pendingShots = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) continue;
    if (helpers.isContinuationSubCut(s, i, shots)) continue;
    const voiceoverText = helpers.getShotVoiceoverText(s, i, shots, false);
    if (helpers.isNonSpokenMarker(voiceoverText, storyboardData)) continue;
    const destFile = helpers.resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = helpers.resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const { contentHash } = computeElevenHash(s, voiceoverText);
    if (!force && helpers.shouldSkipCachedTts(destFile, hashFile, contentHash).skip) continue;
    pendingShots.push({ shotId, text: voiceoverText });
  }

  preflightElevenLabsQuota(pendingShots);

  if (pendingShots.length === 0) {
    helpers.buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
    console.log(`[✓] Toàn bộ voice clips đã tồn tại đầy đủ trong ${outDir}, bỏ qua kết nối CDP.`);
    return outDir;
  }

  const getClientFn = (options && typeof options.getClientFn === 'function')
    ? options.getClientFn
    : getElevenLabsClient;
  const generateClipFn = (options && typeof options.generateClipFn === 'function')
    ? options.generateClipFn
    : generateClip;
  const sleepFn = (options && typeof options.sleepFn === 'function')
    ? options.sleepFn
    : sleep;

  const cdp = await getClientFn();
  const seenHashes = new Set();
  const pendingShotIds = new Set(pendingShots.map(p => p.shotId));
  let lastHistoryId = null;

  for (let i = 0; i < shots.length; i++) {
    const rawSId = shots[i].id || `shot_${String(i + 1).padStart(2, '0')}`;
    const sId = config.sanitizeIdentifier(String(rawSId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (pendingShotIds.has(sId)) continue;
    const existingFile = helpers.resolveSafeAudioFile(outDir, `voice_${sId}.mp3`);
    if (fs.existsSync(existingFile) && fs.statSync(existingFile).size > 2000) {
      const h = crypto.createHash('md5').update(fs.readFileSync(existingFile)).digest('hex');
      seenHashes.add(h);
    }
  }

  try {
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
      const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);

      if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) {
        continue;
      }

      if (helpers.isContinuationSubCut(s, i, shots)) {
        console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Sub-cut thị giác (${s.sub_clause || 'shared clause'}) -> Dùng chung voice của mệnh đề gốc.`);
        continue;
      }

      const voiceoverText = helpers.getShotVoiceoverText(s, i, shots, false);
      if (helpers.isNonSpokenMarker(voiceoverText, storyboardData)) {
        console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Không có lời thoại (SFX/Ambient/Outro) -> Bỏ qua.`);
        continue;
      }

      const destFile = helpers.resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
      const hashFile = helpers.resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
      const { speaker, prof, contentHash } = computeElevenHash(s, voiceoverText);
      const cacheDecision = force ? { skip: false, reason: 'forced' } : helpers.shouldSkipCachedTts(destFile, hashFile, contentHash);
      if (cacheDecision.skip) {
        console.log(`[✓] [${i + 1}/${shots.length}] ${shotId}: Cached voice matches content hash (${cacheDecision.size} bytes), skipping.`);
        continue;
      }

      console.log(`\n>>> [${i + 1}/${shots.length}] Tạo voice cho ${shotId} (Nhân vật: ${speaker} | Giọng: ${prof.voiceName})...`);
      const clipRes = await generateClipFn(cdp, voiceoverText, destFile, prof, seenHashes, lastHistoryId);
      if (clipRes && fs.existsSync(destFile) && fs.statSync(destFile).size > 2000) {
        try { lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8'); } catch {}
      }
      if (clipRes && clipRes.historyId) {
        lastHistoryId = clipRes.historyId;
      }
      if (clipRes && clipRes.hash) {
        seenHashes.add(clipRes.hash);
      }
      await sleepFn(1000);
    }
  } finally {
    if (cdp && typeof cdp.close === 'function') {
      cdp.close();
    }
  }

  helpers.buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  console.log(`\n✓ Hoàn tất tạo voiceover Tiếng Việt cho ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  DEFAULT_PROFILES,
  getElevenLabsClient,
  handleObstacles,
  normalizeElevenLabsHistoryText,
  matchElevenLabsHistoryItem,
  generateClip,
  resolveElevenLabsProfile,
  preflightElevenLabsQuota,
  generateAllVoicesElevenLabs,
  synthesizeStoryboard: generateAllVoicesElevenLabs
};

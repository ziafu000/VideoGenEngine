const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getClientForPage, sleep } = require('./cdp');
const config = require('./config');
const lifecycle = require('./lifecycle');
const jev = require('./jev');

// Built-in generic fallback profiles for multi-speaker voiceover on Eleven v3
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

// Helper: Detect and dismiss popups/obstacles using TypeSafe Jev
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

  // 1. Ensure Settings tab is selected on the right panel
  await cdp.evaluate(`(() => {
    const tab = Array.from(document.querySelectorAll("button, [role=\\"tab\\"]")).find(e => e.innerText && e.innerText.trim() === "Settings");
    if (tab) tab.click();
  })()`);
  await sleep(400);

  // 2. Check current voice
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

  // 3. Open Voice selector dialog if not open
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

  // 4. Click Explore tab in voice modal
  await cdp.evaluate(`(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const voiceDialog = dialogs.find(d => d.innerText && (d.innerText.includes("Explore") || d.innerText.includes("My Voices")));
    if (!voiceDialog) return;
    const el = Array.from(voiceDialog.querySelectorAll('button, [role="tab"]')).find(e => e.innerText && e.innerText.trim() === "Explore");
    if (el) el.click();
  })()`);
  await sleep(600);

  // 5. Search for the voice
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

  // 6. Wait for search results and click matching voice row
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

function cleanDialogueText(text) {
  if (!text) return '';
  return text
    .replace(/\{\\[^}]+\}/g, '') // Remove ASS formatting tags e.g. {\b1}, {\b0}
    .replace(/\\N/g, ' ')        // Replace line breaks with spaces
    .replace(/\[\s+/g, '[')      // Generic bracket normalization
    .replace(/\s+\]/g, ']')
    .replace(/\s+/g, ' ')
    .trim();
}

// Helper: Retrieve the latest history item from ElevenLabs internal API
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
  const text = cleanDialogueText(rawText);
  if (!text || text.length === 0) {
    console.log(`    [-] Văn bản rỗng, bỏ qua.`);
    return null;
  }

  const dir = path.dirname(destFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const beforeDownload = getNewestDownload(config.WIN_DOWNLOADS_DIR);

  // 0. Check & dismiss any unexpected popups
  await handleObstacles(cdp);

  // 1. Select Voice
  await setVoice(cdp, profile);

  // 2. Query previous latest history item to detect index update
  const initialLatest = await getLatestHistoryItem(cdp);
  const previousHistoryId = knownPrevHistoryId || (initialLatest ? initialLatest.id : null);
  if (previousHistoryId) {
    console.log(`    [-] History item trước đó: ${previousHistoryId.slice(0, 10)}...`);
  }

  // 3. Thoroughly clear and set text in ProseMirror editor (prevent voice accumulation / doubling)
  console.log(`    [-] Xóa trắng editor và nhập văn bản TTS: "${text.slice(0, 45)}..."`);
  await cdp.evaluate(`(() => {
    // 3a. Try native Clear text button if present
    const clearBtn = document.querySelector('button[aria-label="Clear text"], button[data-agent-tooltip="Clear text"]');
    if (clearBtn) clearBtn.click();

    // 3b. Select all and delete contents inside ProseMirror
    const pm = document.querySelector(".ProseMirror, [contenteditable=\\"true\\"]");
    if (pm) {
      pm.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      pm.dispatchEvent(new Event("input", { bubbles: true }));
    }
  })()`);
  await sleep(300);

  // Verify editor is cleared, then insert text
  await cdp.evaluate(`(() => {
    const pm = document.querySelector(".ProseMirror, [contenteditable=\\"true\\"]");
    if (pm) {
      pm.focus();
      // Double check if text remained, clear again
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

  // 4. Validate editor text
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

  // 5. Ensure History tab is open on the right panel & search is clean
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

  // 6. Click generate speech button via DOM click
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

  // 7. Wait for generation to start and finish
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

  // 8. Poll for the specific NEW history item (strict check against previousHistoryId and target text)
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
    // Strict requirement: item must have different history_item_id than previous shot AND non-empty matching text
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

  // Fallback to UI download if direct API fetch failed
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
          } catch (err) {
            // Retry next loop
          }
        }
      }
    }
  }

  if (!audioSaved || !fs.existsSync(destFile) || fs.statSync(destFile).size < 2000) {
    throw new Error('Không thể tải hoặc lưu file MP3 từ ElevenLabs!');
  }

  // 9. Check MD5 checksum against previous shots in the same storyboard
  const fileHash = crypto.createHash('md5').update(fs.readFileSync(destFile)).digest('hex');
  if (previousAudioHashes.has(fileHash)) {
    throw new Error(`PHÁT HIỆN LỖI LẶP VOICE: File vừa tạo (${path.basename(destFile)}) có MD5 trùng 100% với một shot trước đó (${fileHash})! Dừng lại ngay lập tức.`);
  }
  previousAudioHashes.add(fileHash);

  console.log(`    [✓] Đã lưu voice clip: ${destFile} (${fs.statSync(destFile).size} bytes | MD5: ${fileHash.slice(0, 10)})`);
  return { file: destFile, historyId: matchedHistoryItem ? matchedHistoryItem.id : null, hash: fileHash };
}

/**
 * Determine whether a shot is a continuation visual sub-cut from applyMultiImagePacing
 * that shares the voiceover of its parent clause and should NOT trigger duplicate TTS synthesis.
 */
function isContinuationSubCut(shot, index, shots) {
  if (!shot) return true;
  if (shot.is_clause_start === false) return true;
  if (shot.audio && shot.audio.shared_from && !shot.audio.voiceover) return true;
  if (typeof shot.sub_cut_index === 'number' && shot.sub_cut_index > 1) return true;

  // Backward-compatibility guard for pre-existing storyboards where applyMultiImagePacing duplicated clause text
  if (index > 0 && shot.sub_clause) {
    const prev = shots[index - 1];
    if (prev && shot.clause && prev.clause === shot.clause) {
      const sc = String(shot.sub_clause);
      if (
        /^Hook Cut [2-9]\//.test(sc) ||
        sc === 'Reaction / Punchline' ||
        sc === 'Key Action / Metaphor' ||
        sc === 'Consequence / Meme Reaction'
      ) {
        return true;
      }
    }
  }
  return false;
}

function getShotVoiceoverText(s, index, shots, allowNonAsciiFallback = true) {
  if (isContinuationSubCut(s, index, shots)) return null;
  if (allowNonAsciiFallback) {
    return (s.voice && s.voice.text)
      || s.dialogue
      || (s.audio && s.audio.voiceover)
      || (s.audio && s.audio.sub_text)
      || s.text
      || s.subtitles
      || null;
  }
  return (s.voice && s.voice.text)
    || s.dialogue
    || ((s.audio && s.audio.voiceover && !/[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\uff00-\uffef\u4e00-\u9faf]/.test(s.audio.voiceover)) ? s.audio.voiceover : null)
    || (s.audio && s.audio.sub_text)
    || s.vietnamese_subtitles
    || (s.audio && s.audio.voiceover)
    || s.text
    || s.subtitles
    || null;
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

function resolveSafeAudioFile(outDir, filename) {
  const target = path.resolve(outDir, filename);
  if (!config.isPathContained(outDir, target)) {
    throw new Error(`Unsafe audio output path outside audio directory: ${target}`);
  }
  return target;
}

function probeAudioDuration(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return 0;
    const winPath = config.toWinPath(filePath);
    const out = lifecycle.runExecFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      winPath
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfprobeTimeoutMs() }).trim();
    const val = parseFloat(out);
    return (!isNaN(val) && val > 0) ? Math.round(val * 100) / 100 : 0;
  } catch {
    return 0;
  }
}

/**
 * Compute a deterministic fingerprint for a local reference audio file (used by F5-TTS cache hashing).
 * @param {string|null} refAudioPath
 * @returns {string}
 */
function computeRefAudioFingerprint(refAudioPath) {
  if (!refAudioPath || typeof refAudioPath !== 'string') return '';
  const resolved = path.resolve(refAudioPath);
  if (!fs.existsSync(resolved)) return `${resolved}:missing`;
  try {
    const stat = fs.statSync(resolved);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex').slice(0, 16);
    return `${resolved}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${digest}`;
  } catch {
    return `${resolved}:unreadable`;
  }
}

/**
 * Compute deterministic SHA-256 content hash for a TTS shot across provider, text, voice/profile,
 * speed/temperature, reference audio/text, and studio EQ settings.
 */
function computeTtsShotHash({
  provider = '',
  text = '',
  voice = '',
  profile = '',
  speed = null,
  temperature = null,
  refAudioFingerprint = '',
  refText = '',
  studioEq = null
} = {}) {
  const normNum = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const payload = JSON.stringify({
    v: 1,
    provider: String(provider || '').trim().toLowerCase(),
    text: cleanDialogueText(String(text || '')),
    voice: voice ? String(voice).trim() : '',
    profile: profile ? String(profile).trim() : '',
    speed: normNum(speed),
    temperature: normNum(temperature),
    refAudioFingerprint: refAudioFingerprint ? String(refAudioFingerprint) : '',
    refText: refText ? String(refText).trim() : '',
    studioEq: studioEq === null || studioEq === undefined ? null : Boolean(studioEq)
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Determine whether a cached TTS audio file can be skipped.
 * Skips ONLY when the output MP3 exists (> 2000 bytes) AND its sidecar `.voice_<shotId>.hash` matches.
 */
function shouldSkipCachedTts(destFile, hashFile, contentHash) {
  if (!destFile || !fs.existsSync(destFile)) {
    return { skip: false, reason: 'missing' };
  }
  const size = fs.statSync(destFile).size;
  if (size <= 2000) {
    return { skip: false, reason: 'file_too_small', size };
  }
  if (!hashFile || !fs.existsSync(hashFile)) {
    return { skip: false, reason: 'hash_missing', size };
  }
  const storedHash = fs.readFileSync(hashFile, 'utf8').trim();
  if (storedHash !== contentHash) {
    return { skip: false, reason: 'content_hash_changed', size };
  }
  return { skip: true, reason: 'valid_cached', size };
}

const DEFAULT_F5_REF_AUDIO = path.join(config.ASSETS_DIR, 'voices', 'reference_voice.wav');
const DEFAULT_F5_REF_TEXT = 'The quick brown fox jumps over the lazy dog.';

function isNonSpokenMarker(text, storyboardData = null) {
  if (!text || typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^\[?\s*(?:end of episode|outro|credits)\s*\]?$/i.test(trimmed)) {
    return true;
  }
  const customMarkers = storyboardData && storyboardData.voice && Array.isArray(storyboardData.voice.skip_markers)
    ? storyboardData.voice.skip_markers
    : [];
  for (const marker of customMarkers) {
    if (typeof marker === 'string' && marker.trim() && trimmed.toLowerCase().includes(marker.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Sync clause-indexed audio alias (voice_clause_XXX.mp3 <-> voice_shot_YYY.mp3)
 * and assemble master_voice_clauses.wav / master_voice_tight.wav for static cut composition.
 */
function buildMasterClauseAudio(storyboardData, outDir, sbPath = null, options = {}) {
  if (!storyboardData || !outDir || !fs.existsSync(outDir)) return null;
  const shots = storyboardData.shots || [];
  if (shots.length === 0) return null;

  // Group shots by clause (each primary shot starts a group of 1..N visual sub-cuts)
  const clauseGroups = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (!isContinuationSubCut(s, i, shots) || clauseGroups.length === 0) {
      const clauseNum = clauseGroups.length + 1;
      const rawClauseId = s.clause_id || (s.audio && s.audio.clause_id) || `clause_${String(clauseNum).padStart(3, '0')}`;
      const clauseId = config.sanitizeIdentifier(String(rawClauseId), `clause_${String(clauseNum).padStart(3, '0')}`);
      clauseGroups.push({
        clauseId,
        primaryShot: s,
        primaryShotId: shotId,
        subShots: [{ shot: s, shotId }]
      });
    } else {
      clauseGroups[clauseGroups.length - 1].subShots.push({ shot: s, shotId });
    }
  }

  const clauseAudioFiles = [];
  const clauseTimings = [];
  const shotDurations = {};
  let durationsUpdated = false;

  // Determine required voiceover groups (A07)
  let requiredGroupsCount = 0;
  for (const group of clauseGroups) {
    const text = getShotVoiceoverText(group.primaryShot, 0, [group.primaryShot], false);
    if (!isNonSpokenMarker(text, storyboardData)) {
      requiredGroupsCount++;
    }
  }

  for (const group of clauseGroups) {
    const text = getShotVoiceoverText(group.primaryShot, 0, [group.primaryShot], false);
    const hasSpoken = !isNonSpokenMarker(text, storyboardData);
    if (!hasSpoken) continue;

    const shotFile = resolveSafeAudioFile(outDir, `voice_${group.primaryShotId}.mp3`);
    const clauseFile = resolveSafeAudioFile(outDir, `voice_${group.clauseId}.mp3`);

    // Primary shot audio always takes precedence over legacy alias to avoid stale audio (A07)
    let activeAudio = null;
    if (fs.existsSync(shotFile) && fs.statSync(shotFile).size > 0) {
      activeAudio = shotFile;
      try { fs.copyFileSync(shotFile, clauseFile); } catch {}
    } else if (fs.existsSync(clauseFile) && fs.statSync(clauseFile).size > 0) {
      activeAudio = clauseFile;
      try { fs.copyFileSync(clauseFile, shotFile); } catch {}
    }

    if (activeAudio && fs.statSync(activeAudio).size > 0) {
      clauseAudioFiles.push(activeAudio);

      // Proportionally synchronize sub-cut durations to actual measured clause audio duration (only for multi-cut or static cut explainers, preserving fixed video clip durations like 10s Shorts)
      const isFixedVideoTimeline = Boolean(
        (storyboardData.timeline && storyboardData.timeline.duration_per_shot_sec >= 8) ||
        (group.subShots.length === 1 && group.primaryShot.flow_prompt && group.primaryShot.duration_sec >= 8)
      );
      const measuredDur = probeAudioDuration(activeAudio);
      const groupShotsTiming = [];
      if (measuredDur > 0 && group.subShots.length > 0) {
        if (!isFixedVideoTimeline) {
          const currentTotal = group.subShots.reduce((sum, entry) => sum + (Number(entry.shot.duration) || 1.0), 0);
          if (currentTotal > 0 && Math.abs(currentTotal - measuredDur) > 0.05) {
            let allocated = 0;
            for (let k = 0; k < group.subShots.length; k++) {
              const { shot: sub, shotId: subId } = group.subShots[k];
              if (k === group.subShots.length - 1) {
                sub.duration = Math.max(0.2, Math.round((measuredDur - allocated) * 100) / 100);
              } else {
                const ratio = (Number(sub.duration) || 1.0) / currentTotal;
                const scaled = Math.max(0.2, Math.round(measuredDur * ratio * 100) / 100);
                sub.duration = scaled;
                allocated += scaled;
              }
              shotDurations[subId] = sub.duration;
              groupShotsTiming.push({ id: subId, duration: sub.duration });
            }
            durationsUpdated = true;
          } else {
            for (const { shot: sub, shotId: subId } of group.subShots) {
              const durVal = Number(sub.duration) || measuredDur;
              shotDurations[subId] = durVal;
              groupShotsTiming.push({ id: subId, duration: durVal });
            }
          }
        }
        for (let k = 0; k < group.subShots.length; k++) {
          const { shot: sub } = group.subShots[k];
          if (sub.audio) {
            sub.audio.file = activeAudio;
            sub.audio.voice_duration = measuredDur;
          }
        }
      }
      clauseTimings.push({
        clause_id: group.clauseId,
        primary_shot_id: group.primaryShotId,
        audio_file: activeAudio,
        measured_duration_sec: measuredDur,
        shots: groupShotsTiming
      });
    }
  }

  // Fail-closed if required clauses are missing (A07)
  if (clauseAudioFiles.length !== requiredGroupsCount || clauseAudioFiles.length === 0) {
    console.warn(`    [!] Master audio build halted: Cần ${requiredGroupsCount} clause audio nhưng chỉ tìm thấy ${clauseAudioFiles.length}. Thiếu audio thoại cho một số phân cảnh!`);
    return null;
  }

  const concatListPath = path.join(outDir, 'concat_clauses.txt');
  // Escape single quotes for ffconcat grammar (A14)
  const concatLines = clauseAudioFiles.map(f => {
    const winF = config.toWinPath(f).replace(/\\/g, '/').replace(/'/g, "'\\''");
    return `file '${winF}'`;
  });
  lifecycle.writeFileAtomically(concatListPath, concatLines.join('\n') + '\n', 'utf8');

  const masterClausesPath = path.join(outDir, 'master_voice_clauses.wav');
  const masterTightPath = path.join(outDir, 'master_voice_tight.wav');
  const masterVoicePath = path.join(outDir, 'master_voice.wav');
  const timingsPath = path.join(outDir, 'clause_timings.json');

  try {
    lifecycle.runExecFileSync('ffmpeg', [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', config.toWinPath(concatListPath),
      '-c:a', 'pcm_s16le',
      config.toWinPath(masterClausesPath)
    ], { stdio: 'ignore', timeout: lifecycle.getFfmpegTimeoutMs() });

    if (fs.existsSync(masterClausesPath)) {
      fs.copyFileSync(masterClausesPath, masterTightPath);
      fs.copyFileSync(masterClausesPath, masterVoicePath);
      storyboardData.audio_master = masterClausesPath;
      console.log(`[✓] Đã ghép nối master clause audio (${clauseAudioFiles.length} clauses): ${masterClausesPath}`);
    }
  } catch (err) {
    console.warn(`    [!] Không thể ghép master_voice_clauses.wav qua ffmpeg: ${err.message}`);
  }

  // Write measured clause timings to a non-destructive sidecar file in audio/<ep>/clause_timings.json
  try {
    const timingsPayload = {
      generated_at: new Date().toISOString(),
      audio_master: fs.existsSync(masterClausesPath) ? masterClausesPath : null,
      clauses: clauseTimings,
      shot_durations: shotDurations
    };
    lifecycle.writeFileAtomically(timingsPath, JSON.stringify(timingsPayload, null, 2), 'utf8');
  } catch (err) {
    console.warn(`    [!] Could not write clause_timings.json sidecar: ${err.message}`);
  }

  // Never mutate the input storyboard JSON on disk unless explicitly opted in via --write-back-durations
  const writeBackDurations = Boolean(options && options.writeBackDurations === true);
  if (writeBackDurations && durationsUpdated && sbPath && typeof sbPath === 'string' && fs.existsSync(sbPath)) {
    try {
      lifecycle.writeFileAtomically(sbPath, JSON.stringify(storyboardData, null, 2), 'utf8');
    } catch {}
  }

  return fs.existsSync(masterClausesPath) ? masterClausesPath : null;
}

// Generate voices using local VieNeu-TTS v3 Turbo engine (48 kHz)
async function generateAllVoicesVieNeu(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const shots = storyboardData.shots || [];
  const baseName = sbPath ? path.basename(sbPath, '.json') : '';
  const rawEpisodeName = storyboardData.series_id ||
    (storyboardData.project && storyboardData.project.id ? storyboardData.project.id : '') ||
    storyboardData.project_name ||
    baseName ||
    'shorts';
  const episodeName = config.sanitizeIdentifier(rawEpisodeName, 'shorts');

  const outDir = path.resolve(config.AUDIO_DIR, episodeName);
  if (!config.isPathContained(config.AUDIO_DIR, outDir)) {
    throw new Error(`Đường dẫn audio không an toàn: ${outDir}`);
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // Resolve voice profile name and settings from storyboard or default
  const profileName = storyboardData.voice_profile || (storyboardData.voice && storyboardData.voice.profile) || 'default';
  const voiceName = (storyboardData.voice && storyboardData.voice.voice) || null;
  const voiceTemp = (storyboardData.voice && storyboardData.voice.settings && typeof storyboardData.voice.settings.temperature === 'number')
    ? storyboardData.voice.settings.temperature
    : ((storyboardData.voice && typeof storyboardData.voice.temperature === 'number') ? storyboardData.voice.temperature : null);
  const force = Boolean(options && options.force);
  const execFn = (options && typeof options.execFn === 'function') ? options.execFn : lifecycle.runExecFileSync;

  console.log(`\n=== BẮT ĐẦU TỔNG HỢP VOICE VIENEU (48 kHz): ${episodeName.toUpperCase()} ===`);
  console.log(`Profile: ${profileName} | Thư mục đích: ${outDir}`);

  const pythonBin = (options && options.pythonBin) || config.VIENEU_PYTHON || 'python3';
  const runnerScript = path.join(__dirname, 'vieneu_engine.py');

  const pendingItems = [];
  let spokenCount = 0;
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);

    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) {
      continue;
    }

    if (isContinuationSubCut(s, i, shots)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Sub-cut thị giác (${s.sub_clause || 'shared clause'}) -> Dùng chung voice của mệnh đề gốc.`);
      continue;
    }

    const voiceoverText = getShotVoiceoverText(s, i, shots, false);

    if (isNonSpokenMarker(voiceoverText, storyboardData)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Không có lời thoại -> Bỏ qua.`);
      continue;
    }
    spokenCount++;

    const destFile = resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const itemVoice = (s.voice && s.voice.voice) || voiceName || '';
    const itemProfile = (s.voice && s.voice.profile) || profileName;
    const itemTemp = (s.voice && typeof s.voice.temperature === 'number') ? s.voice.temperature : voiceTemp;
    const contentHash = computeTtsShotHash({
      provider: 'vieneu',
      text: voiceoverText,
      voice: itemVoice,
      profile: itemProfile,
      speed: null,
      temperature: itemTemp,
      refAudioFingerprint: '',
      refText: '',
      studioEq: null
    });

    if (!force && clauseFile && !fs.existsSync(destFile) && shouldSkipCachedTts(clauseFile, clauseHashFile, contentHash).skip) {
      lifecycle.writeFileAtomically(destFile, fs.readFileSync(clauseFile));
      lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8');
    }

    const cacheDecision = force ? { skip: false, reason: 'forced' } : shouldSkipCachedTts(destFile, hashFile, contentHash);
    if (cacheDecision.skip) {
      if (clauseFile && !fs.existsSync(clauseFile)) {
        try {
          lifecycle.writeFileAtomically(clauseFile, fs.readFileSync(destFile));
          if (clauseHashFile) lifecycle.writeFileAtomically(clauseHashFile, contentHash, 'utf8');
        } catch {}
      }
      console.log(`[✓] [${i + 1}/${shots.length}] ${shotId}: Cached voice matches content hash (${cacheDecision.size} bytes), skipping.`);
      continue;
    }

    pendingItems.push({
      shotId,
      clauseFile,
      clauseHashFile,
      hashFile,
      contentHash,
      text: voiceoverText,
      output: destFile,
      voice: itemVoice || undefined,
      temperature: itemTemp !== null ? itemTemp : undefined
    });
  }

  if (pendingItems.length > 0) {
    const batchJsonPath = path.join(outDir, `vieneu_batch_${process.pid}_${Date.now()}.json`);
    const batchPayload = pendingItems.map(item => ({
      shotId: item.shotId,
      text: item.text,
      output: item.output,
      ...(item.voice !== undefined ? { voice: item.voice } : {}),
      ...(item.temperature !== undefined ? { temperature: item.temperature } : {})
    }));
    lifecycle.writeFileAtomically(batchJsonPath, JSON.stringify(batchPayload, null, 2), 'utf8');
    console.log(`\n>>> Tổng hợp hàng loạt ${pendingItems.length} phân cảnh qua VieNeu-TTS v3 Turbo (1-Pass CUDA)...`);
    const pyArgs = [
      runnerScript,
      '--batch-json', batchJsonPath,
      '--profile', profileName
    ];
    if (voiceName) pyArgs.push('--voice', voiceName);
    if (voiceTemp !== null) pyArgs.push('--temperature', String(voiceTemp));
    try {
      execFn(pythonBin, pyArgs, { stdio: 'inherit', timeout: lifecycle.getTtsTimeoutMs() });
      const missingOutputs = [];
      for (const item of pendingItems) {
        if (fs.existsSync(item.output) && fs.statSync(item.output).size > 2000) {
          try { lifecycle.writeFileAtomically(item.hashFile, item.contentHash, 'utf8'); } catch {}
          if (item.clauseFile) {
            try {
              lifecycle.writeFileAtomically(item.clauseFile, fs.readFileSync(item.output));
              if (item.clauseHashFile) lifecycle.writeFileAtomically(item.clauseHashFile, item.contentHash, 'utf8');
            } catch {}
          }
        } else {
          missingOutputs.push(item.shotId);
        }
      }
      if (missingOutputs.length > 0) {
        throw new Error(
          `[VieNeu-TTS Error] Batch synthesis completed without valid audio (>2KB) for shots: ${missingOutputs.join(', ')}`
        );
      }
    } catch (err) {
      console.error(`    [!] Lỗi khi sinh voice batch VieNeu:`, err.message);
      throw err;
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }
  }

  const masterResult = buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  if (spokenCount > 0 && (!targetShotIds || targetShotIds.length === 0) && !masterResult) {
    throw new Error(`[VieNeu-TTS Error] Không thể tạo master audio hợp lệ cho ${episodeName}`);
  }
  console.log(`\n✓ Hoàn tất tạo voiceover VieNeu cho ${episodeName}!`);
  return outDir;
}

// Generate voices using F5-TTS local zero-shot cloning engine (English)
async function generateAllVoicesF5(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const baseName = sbPath ? path.basename(sbPath, '.json') : '';
  const rawEpisodeName = storyboardData.series_id ||
    (storyboardData.project && storyboardData.project.id ? storyboardData.project.id : '') ||
    storyboardData.project_name ||
    baseName ||
    (storyboardData.series ? `ep${String(storyboardData.episode || 1).padStart(2, '0')}` : '') ||
    'episode_01';
  const episodeName = config.sanitizeIdentifier(String(rawEpisodeName), 'episode_01');

  const shots = storyboardData.shots || [];
  const audioRoot = (options && options.audioDir) ? path.resolve(options.audioDir) : config.AUDIO_DIR;
  const outDir = path.resolve(audioRoot, episodeName);
  if (!config.isPathContained(audioRoot, outDir)) {
    throw new Error(`Unsafe audio output directory outside AUDIO_DIR: ${outDir}`);
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const voiceConfig = storyboardData.voice || {};
  const defaultSpeed = parseFloat(process.env.F5_SPEED || '0.90');
  const speed = voiceConfig.speed || (voiceConfig.settings && voiceConfig.settings.speed) || defaultSpeed;
  const rawRef = voiceConfig.ref_audio || process.env.F5_REF_AUDIO || DEFAULT_F5_REF_AUDIO;
  const refAudio = path.isAbsolute(rawRef) ? rawRef : path.resolve(config.PROJECT_DIR, rawRef);
  const refText = voiceConfig.ref_text || process.env.F5_REF_TEXT || DEFAULT_F5_REF_TEXT;
  const studioEq = voiceConfig.studio_eq !== false;
  const refAudioFingerprint = computeRefAudioFingerprint(refAudio);
  const force = Boolean(options && options.force);
  const execFn = (options && typeof options.execFn === 'function') ? options.execFn : lifecycle.runExecFileSync;

  console.log(`\n=== BẮT ĐẦU TỔNG HỢP VOICE F5-TTS (LOCAL ZERO-SHOT ENGLISH): ${episodeName.toUpperCase()} ===`);
  console.log(`Speed: ${speed}x | Ref Audio: ${path.basename(refAudio)} | Thư mục đích: ${outDir}`);

  const pythonBin = (options && options.pythonBin) || config.VIENEU_PYTHON || 'python3';
  const runnerScript = path.join(__dirname, 'f5_engine.py');

  // Fast Batch F5-TTS Synthesis: generate all missing or cache-invalidated clause primary shots in a single process
  const pendingItems = [];
  let spokenCount = 0;
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) continue;
    if (isContinuationSubCut(s, i, shots)) continue;

    const voiceoverText = getShotVoiceoverText(s, i, shots, true);
    if (isNonSpokenMarker(voiceoverText, storyboardData)) continue;
    spokenCount++;

    const destFile = resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const contentHash = computeTtsShotHash({
      provider: 'f5-tts',
      text: voiceoverText,
      voice: '',
      profile: '',
      speed,
      temperature: null,
      refAudioFingerprint,
      refText,
      studioEq
    });

    if (!force && clauseFile && !fs.existsSync(destFile) && shouldSkipCachedTts(clauseFile, clauseHashFile, contentHash).skip) {
      lifecycle.writeFileAtomically(destFile, fs.readFileSync(clauseFile));
      lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8');
    }

    const cacheDecision = force ? { skip: false, reason: 'forced' } : shouldSkipCachedTts(destFile, hashFile, contentHash);
    if (cacheDecision.skip) {
      if (clauseFile && !fs.existsSync(clauseFile)) {
        try {
          lifecycle.writeFileAtomically(clauseFile, fs.readFileSync(destFile));
          if (clauseHashFile) lifecycle.writeFileAtomically(clauseHashFile, contentHash, 'utf8');
        } catch {}
      }
      continue;
    }
    pendingItems.push({ text: voiceoverText, output: destFile, shotId, clauseFile, clauseHashFile, hashFile, contentHash });
  }

  if (pendingItems.length > 1) {
    console.log(`\n>>> [Batch F5-TTS] Synthesizing ${pendingItems.length} clauses in a single batch run...`);
    const batchJsonPath = path.join(outDir, `batch_f5_${process.pid}.json`);
    lifecycle.writeFileAtomically(
      batchJsonPath,
      JSON.stringify(pendingItems.map(p => ({ text: p.text, output: p.output })), null, 2),
      'utf8'
    );
    const cmdArgs = [
      runnerScript,
      '--batch-json', batchJsonPath,
      '--ref-audio', refAudio,
      '--ref-text', refText,
      '--speed', String(speed),
      '--force'
    ];
    if (!studioEq) cmdArgs.push('--no-studio-eq');
    let batchSucceeded = false;
    try {
      execFn(pythonBin, cmdArgs, { stdio: 'inherit', timeout: lifecycle.getTtsTimeoutMs() });
      const missingBatchOutputs = [];
      for (const item of pendingItems) {
        if (fs.existsSync(item.output) && fs.statSync(item.output).size > 2000) {
          try { lifecycle.writeFileAtomically(item.hashFile, item.contentHash, 'utf8'); } catch {}
          if (item.clauseFile) {
            try {
              lifecycle.writeFileAtomically(item.clauseFile, fs.readFileSync(item.output));
              if (item.clauseHashFile) lifecycle.writeFileAtomically(item.clauseHashFile, item.contentHash, 'utf8');
            } catch {}
          }
        } else {
          missingBatchOutputs.push(item.shotId);
        }
      }
      if (missingBatchOutputs.length > 0) {
        throw new Error(`Batch F5-TTS omitted or produced empty audio (>2KB) for shots: ${missingBatchOutputs.join(', ')}`);
      }
      batchSucceeded = true;
    } catch (err) {
      console.error(`    [!] Batch F5-TTS failed, falling back to per-shot synthesis:`, err.message);
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }

    if (batchSucceeded) {
      const batchMaster = buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
      if (spokenCount > 0 && (!targetShotIds || targetShotIds.length === 0) && !batchMaster) {
        throw new Error(`[F5-TTS Error] Không thể tạo master audio hợp lệ sau batch F5-TTS cho ${episodeName}`);
      }
      console.log(`\n✓ Completed batch F5-TTS voiceover generation for ${episodeName}!`);
      return outDir;
    }
  }

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);

    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) {
      continue;
    }

    if (isContinuationSubCut(s, i, shots)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Sub-cut thị giác (${s.sub_clause || 'shared clause'}) -> Dùng chung voice của mệnh đề gốc.`);
      continue;
    }

    const voiceoverText = getShotVoiceoverText(s, i, shots, true);

    if (isNonSpokenMarker(voiceoverText, storyboardData)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Không có lời thoại -> Bỏ qua.`);
      continue;
    }

    const destFile = resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const contentHash = computeTtsShotHash({
      provider: 'f5-tts',
      text: voiceoverText,
      voice: '',
      profile: '',
      speed,
      temperature: null,
      refAudioFingerprint,
      refText,
      studioEq
    });

    if (!force && clauseFile && !fs.existsSync(destFile) && shouldSkipCachedTts(clauseFile, clauseHashFile, contentHash).skip) {
      lifecycle.writeFileAtomically(destFile, fs.readFileSync(clauseFile));
      lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8');
    }

    const cacheDecision = force ? { skip: false, reason: 'forced' } : shouldSkipCachedTts(destFile, hashFile, contentHash);
    if (cacheDecision.skip) {
      if (clauseFile && !fs.existsSync(clauseFile)) {
        try {
          lifecycle.writeFileAtomically(clauseFile, fs.readFileSync(destFile));
          if (clauseHashFile) lifecycle.writeFileAtomically(clauseHashFile, contentHash, 'utf8');
        } catch {}
      }
      console.log(`[✓] [${i + 1}/${shots.length}] ${shotId}: Cached voice matches content hash (${cacheDecision.size} bytes), skipping.`);
      continue;
    }

    console.log(`\n>>> [${i + 1}/${shots.length}] Tạo voice F5-TTS cho ${shotId}...`);
    console.log(`    Text: "${voiceoverText.slice(0, 80)}${voiceoverText.length > 80 ? '...' : ''}"`);

    const cmdArgs = [
      runnerScript,
      '--text', voiceoverText,
      '--output', destFile,
      '--ref-audio', refAudio,
      '--ref-text', refText,
      '--speed', String(speed),
      '--force'
    ];
    if (!studioEq) {
      cmdArgs.push('--no-studio-eq');
    }

    try {
      execFn(pythonBin, cmdArgs, { stdio: 'inherit', timeout: lifecycle.getTtsTimeoutMs() });
      if (fs.existsSync(destFile) && fs.statSync(destFile).size > 2000) {
        try { lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8'); } catch {}
        if (clauseFile) {
          try {
            lifecycle.writeFileAtomically(clauseFile, fs.readFileSync(destFile));
            if (clauseHashFile) lifecycle.writeFileAtomically(clauseHashFile, contentHash, 'utf8');
          } catch {}
        }
      } else {
        throw new Error(`Expected audio file missing or empty (>2KB): ${destFile}`);
      }
      console.log(`    [✓] Hoàn thành voice clip: ${destFile}`);
    } catch (err) {
      console.error(`    [!] Lỗi khi sinh voice cho ${shotId}:`, err.message);
      throw new Error(`[F5-TTS Error] Sinh voice thất bại cho ${shotId}: ${err.message}`);
    }
  }

  const masterResult = buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  if (spokenCount > 0 && (!targetShotIds || targetShotIds.length === 0) && !masterResult) {
    throw new Error(`[F5-TTS Error] Không thể tạo master audio hợp lệ cho ${episodeName}`);
  }
  console.log(`\n✓ Hoàn tất tạo voiceover F5-TTS cho ${episodeName}!`);
  return outDir;
}

// Generate all voices defined in a storyboard
/**
 * Run ElevenLabs character estimation & quota preflight check via quota-axi
 * @param {Array} pendingShots - Array of { shotId, text } to be synthesized
 */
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

function resolveTtsProvider(storyboardData = {}, env = process.env) {
  const raw = (storyboardData && storyboardData.voice && storyboardData.voice.provider)
    || (storyboardData && storyboardData.tts_provider)
    || (env && env.TTS_PROVIDER)
    || 'vieneu';

  const normalized = String(raw).trim().toLowerCase();
  if (!normalized || normalized === 'vieneu') {
    return 'vieneu';
  }
  if (normalized === 'f5' || normalized === 'f5-tts' || normalized === 'f5tts' || normalized === 'kokoro') {
    return 'f5-tts';
  }
  if (normalized === 'elevenlabs') {
    return 'elevenlabs';
  }

  throw new Error(
    `Unsupported TTS provider "${raw}". Supported providers: vieneu, f5-tts (aliases: f5, f5tts, kokoro), elevenlabs.`
  );
}

function ttsProviderRequiresBridge(storyboardData = {}, env = process.env) {
  return resolveTtsProvider(storyboardData, env) === 'elevenlabs';
}

async function generateAllVoices(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const rawProvider = (storyboardData && storyboardData.voice && storyboardData.voice.provider)
    || (storyboardData && storyboardData.tts_provider)
    || process.env.TTS_PROVIDER
    || 'vieneu'; // Default to VieNeu-TTS

  const provider = resolveTtsProvider(storyboardData, process.env);
  if (provider === 'f5-tts') {
    if (String(rawProvider).trim().toLowerCase() === 'kokoro') {
      console.log(`[Notice] Kokoro engine has been completely retired. Upgrading automatically to F5-TTS zero-shot studio clone.`);
    }
    return await generateAllVoicesF5(storyboardData, targetShotIds, sbPath, options);
  }

  if (provider === 'vieneu') {
    return await generateAllVoicesVieNeu(storyboardData, targetShotIds, sbPath, options);
  }

  const shots = (storyboardData && storyboardData.shots) || [];
  const profiles = (storyboardData && storyboardData.voice_profiles) || {};
  const force = Boolean(options && options.force);
  const baseName = sbPath ? path.basename(sbPath, '.json') : '';
  const rawEpisodeName = (storyboardData && storyboardData.series_id) ||
    (storyboardData && storyboardData.project && storyboardData.project.id ? storyboardData.project.id : '') ||
    (storyboardData && storyboardData.project_name) ||
    baseName ||
    'shorts';
  const episodeName = config.sanitizeIdentifier(String(rawEpisodeName), 'shorts');

  const audioRoot = (options && options.audioDir) ? path.resolve(options.audioDir) : config.AUDIO_DIR;
  const outDir = path.resolve(audioRoot, episodeName);
  if (!config.isPathContained(audioRoot, outDir)) {
    throw new Error(`Unsafe audio output directory outside AUDIO_DIR: ${outDir}`);
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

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
    const contentHash = computeTtsShotHash({
      provider: 'elevenlabs',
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

  // Preflight character estimation and quota audit
  const pendingShots = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) continue;
    if (isContinuationSubCut(s, i, shots)) continue;
    const voiceoverText = getShotVoiceoverText(s, i, shots, false);
    if (isNonSpokenMarker(voiceoverText, storyboardData)) continue;
    const destFile = resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const { contentHash } = computeElevenHash(s, voiceoverText);
    if (!force && shouldSkipCachedTts(destFile, hashFile, contentHash).skip) continue;
    pendingShots.push({ shotId, text: voiceoverText });
  }

  preflightElevenLabsQuota(pendingShots);

  if (pendingShots.length === 0) {
    buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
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

  // Track hashes of already existing files, excluding shots scheduled to be regenerated/overwritten
  // in this run so --force / cache-invalidated re-renders never self-collide against their own prior file.
  for (let i = 0; i < shots.length; i++) {
    const rawSId = shots[i].id || `shot_${String(i + 1).padStart(2, '0')}`;
    const sId = config.sanitizeIdentifier(String(rawSId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (pendingShotIds.has(sId)) continue;
    const existingFile = resolveSafeAudioFile(outDir, `voice_${sId}.mp3`);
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

      if (isContinuationSubCut(s, i, shots)) {
        console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Sub-cut thị giác (${s.sub_clause || 'shared clause'}) -> Dùng chung voice của mệnh đề gốc.`);
        continue;
      }

      const voiceoverText = getShotVoiceoverText(s, i, shots, false);

      if (isNonSpokenMarker(voiceoverText, storyboardData)) {
        console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Không có lời thoại (SFX/Ambient/Outro) -> Bỏ qua.`);
        continue;
      }

      const destFile = resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
      const hashFile = resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
      const { speaker, prof, contentHash } = computeElevenHash(s, voiceoverText);
      const cacheDecision = force ? { skip: false, reason: 'forced' } : shouldSkipCachedTts(destFile, hashFile, contentHash);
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

  buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  console.log(`\n✓ Hoàn tất tạo voiceover Tiếng Việt cho ${episodeName}!`);
  return outDir;
}

module.exports = {
  getElevenLabsClient,
  handleObstacles,
  normalizeElevenLabsHistoryText,
  matchElevenLabsHistoryItem,
  generateClip,
  resolveTtsProvider,
  ttsProviderRequiresBridge,
  computeRefAudioFingerprint,
  computeTtsShotHash,
  shouldSkipCachedTts,
  generateAllVoices,
  generateAllVoicesVieNeu,
  generateAllVoicesF5,
  getShotVoiceoverText,
  resolveElevenLabsProfile,
  isContinuationSubCut,
  isNonSpokenMarker,
  buildMasterClauseAudio,
  preflightElevenLabsQuota,
  DEFAULT_PROFILES,
  DEFAULT_F5_REF_AUDIO,
  DEFAULT_F5_REF_TEXT
};


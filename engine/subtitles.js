const fs = require('fs');
const path = require('path');

function secToAss(s) {
  const safe = Math.max(0, Number.isFinite(s) ? s : 0);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const sec = safe % 60;
  return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(2).padStart(5, '0')}`;
}

function secToSrt(s) {
  const safe = Math.max(0, Number.isFinite(s) ? s : 0);
  const totalMs = Math.round(safe * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const sec = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function resolveShotSubtitleText(shot) {
  if (!shot || typeof shot !== 'object') return { text: '', sysText: '' };
  const audioConf = shot.audio || {};
  const text = (shot.voice && shot.voice.text) || shot.dialogue || audioConf.sub_text || shot.vietnamese_subtitles || shot.subtitles || '';
  const sysText = audioConf.sys_sub || shot.system_vietnamese || '';
  return { text, sysText };
}

function computeSubtitleWindow(currentTime, rawDur, voiceDelay, audioDuration) {
  const startBase = Math.max(0, Number.isFinite(currentTime) ? currentTime : 0);
  const dur = Math.max(0, Number.isFinite(rawDur) ? rawDur : 0);
  const maxEnd = startBase + dur;
  const rawDelay = (typeof voiceDelay === 'number' && Number.isFinite(voiceDelay) && voiceDelay >= 0) ? voiceDelay : 0.3;

  if (dur <= 0) {
    return { subStart: startBase, subEnd: startBase };
  }

  // Clamp delay so very short shots (dur <= voiceDelay + 0.1) never produce inverted timestamps
  const maxStartOffset = Math.max(0, dur - 0.1);
  const effectiveDelay = Math.min(rawDelay, maxStartOffset);
  const subStart = startBase + effectiveDelay;

  const fallbackAudioDur = Math.max(0.1, dur - effectiveDelay - 0.1);
  const effectiveAudioDur = (typeof audioDuration === 'number' && Number.isFinite(audioDuration) && audioDuration > 0)
    ? audioDuration
    : fallbackAudioDur;

  const tailMarginEnd = Math.max(subStart, maxEnd - 0.1);
  const preferredEnd = Math.min(tailMarginEnd, subStart + effectiveAudioDur + 0.3);
  const minNonZeroEnd = Math.min(maxEnd, subStart + 0.05);
  const subEnd = Math.max(minNonZeroEnd, preferredEnd);

  return { subStart, subEnd: Math.max(subStart, subEnd) };
}

function resolveShotVoiceDelay(shot) {
  if (shot && shot.voice && typeof shot.voice.voice_delay_sec === 'number' && Number.isFinite(shot.voice.voice_delay_sec)) {
    return shot.voice.voice_delay_sec;
  }
  if (shot && shot.audio && typeof shot.audio.voice_delay_sec === 'number' && Number.isFinite(shot.audio.voice_delay_sec)) {
    return shot.audio.voice_delay_sec;
  }
  return 0.3;
}

function resolveSubtitleStyleConfig(storyboardData) {
  const projStyle = (storyboardData && storyboardData.project && typeof storyboardData.project.subtitle_style === 'object' && storyboardData.project.subtitle_style) || {};
  const legacyStyle = (storyboardData && typeof storyboardData.subtitle_style === 'object' && storyboardData.subtitle_style) || {};
  const canonicalSubs = (storyboardData && typeof storyboardData.subtitles === 'object' && !Array.isArray(storyboardData.subtitles) && storyboardData.subtitles) || {};
  const merged = { ...projStyle, ...legacyStyle };
  for (const key of ['dialogueFontSize', 'protocolFontSize', 'dialogueMarginV', 'protocolMarginV']) {
    if (typeof canonicalSubs[key] === 'number' && Number.isFinite(canonicalSubs[key])) {
      merged[key] = canonicalSubs[key];
    }
  }
  return merged;
}

function resolveUseShortsSubtitleStyle(storyboardData) {
  const rawStyle = (storyboardData && storyboardData.subtitles && typeof storyboardData.subtitles.style === 'string')
    ? storyboardData.subtitles.style.trim().toLowerCase()
    : '';
  if (rawStyle === 'bouncy_neon') {
    return true;
  }
  if (rawStyle === 'dual_zone_cinema' || rawStyle === 'dual_zone' || rawStyle === 'clean') {
    return false;
  }
  return Boolean(
    (storyboardData && storyboardData.aspect_ratio === '9:16') ||
    (storyboardData && storyboardData.geometry && storyboardData.geometry.aspect_ratio === '9:16') ||
    (storyboardData && storyboardData.format === 'shorts_40s') ||
    (storyboardData && storyboardData.project && (storyboardData.project.mode === 'shorts' || storyboardData.project.aspect_ratio === '9:16'))
  );
}

function getDualZoneHeader(styleConfig = {}) {
  const dialogueSize = (typeof styleConfig.dialogueFontSize === 'number' && Number.isFinite(styleConfig.dialogueFontSize) && styleConfig.dialogueFontSize > 0)
    ? styleConfig.dialogueFontSize
    : 34;
  const protocolSize = (typeof styleConfig.protocolFontSize === 'number' && Number.isFinite(styleConfig.protocolFontSize) && styleConfig.protocolFontSize > 0)
    ? styleConfig.protocolFontSize
    : 28;
  const dialogueMarginV = (typeof styleConfig.dialogueMarginV === 'number' && Number.isFinite(styleConfig.dialogueMarginV) && styleConfig.dialogueMarginV >= 0)
    ? styleConfig.dialogueMarginV
    : 38;
  const protocolMarginV = (typeof styleConfig.protocolMarginV === 'number' && Number.isFinite(styleConfig.protocolMarginV) && styleConfig.protocolMarginV >= 0)
    ? styleConfig.protocolMarginV
    : 30;

  return `[Script Info]
Title: VideoGen Dual-Zone Subtitles
ScriptType: v4.00+
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.601
PlayResX: 1280
PlayResY: 720

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: AnimeDialogue,Arial,${dialogueSize},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2.2,1.2,2,30,30,${dialogueMarginV},1
Style: SystemProtocol,Consolas,${protocolSize},&H00FFFF00,&H000000FF,&H00112222,&H80000000,1,0,0,0,100,100,1.0,0,1,1.8,0.0,8,30,30,${protocolMarginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
}

function getShortsHeader(styleConfig = {}) {
  const fontSize = (typeof styleConfig.dialogueFontSize === 'number' && Number.isFinite(styleConfig.dialogueFontSize) && styleConfig.dialogueFontSize > 0)
    ? styleConfig.dialogueFontSize
    : 50;
  const marginV = (typeof styleConfig.dialogueMarginV === 'number' && Number.isFinite(styleConfig.dialogueMarginV) && styleConfig.dialogueMarginV >= 0)
    ? styleConfig.dialogueMarginV
    : 280;

  return `[Script Info]
Title: VideoGen Shorts Subtitles
ScriptType: v4.00+
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.601
PlayResX: 720
PlayResY: 1280

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: ShortsYellow,Arial Black,${fontSize},&H0000FFFF,&H000000FF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,4.5,2.0,2,30,30,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
}

function collectSoftSubtitleCues(storyboardData, clipTimelines) {
  const cues = [];
  let srtTime = 0.0;

  for (let i = 0; i < clipTimelines.length; i++) {
    const item = clipTimelines[i];
    const shot = (storyboardData.shots || []).find(s => s.id === item.shotId) || (storyboardData.shots || [])[i];
    const dur = item.duration;
    const voiceDelay = resolveShotVoiceDelay(shot);

    const { subStart, subEnd } = computeSubtitleWindow(srtTime, dur, voiceDelay, item.audioDuration);

    if (shot) {
      const { text, sysText } = resolveShotSubtitleText(shot);
      let combined = '';
      if (sysText && text && sysText !== text) {
        combined = `${sysText}\n${text}`;
      } else {
        combined = sysText || text;
      }
      combined = combined.replace(/\{\\[^}]+\}/g, '').replace(/\\N/g, '\n').trim();

      if (combined) {
        cues.push({ subStart, subEnd, combined });
      }
    }
    srtTime += dur;
  }

  return cues;
}

function isWebVttEnabled(storyboardData) {
  const subs = storyboardData && storyboardData.subtitles;
  return Boolean(subs && subs.enabled !== false && subs.export_vtt === true);
}

/** Export a standalone UTF-8 WebVTT sidecar, without changing ASS/SRT. */
function generateWebVtt(storyboardData, clipTimelines, outputPath, options = {}) {
  if (!isWebVttEnabled(storyboardData)) return null;
  let content = 'WEBVTT\n\n';
  for (const { subStart, subEnd, combined } of collectSoftSubtitleCues(storyboardData, clipTimelines)) {
    if (Math.round(subEnd * 1000) <= Math.round(subStart * 1000)) continue;
    // Empty lines terminate a WebVTT cue. Escape text, not the generated timestamp arrow.
    const payload = combined.replace(/\r\n?/g, '\n').replace(/\0/g, '')
      .split('\n').filter(line => line.trim()).join('\n')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (!payload) continue;
    content += `${secToSrt(subStart).replace(',', '.')} --> ${secToSrt(subEnd).replace(',', '.')}\n${payload}\n\n`;
  }
  // Keep importing the subtitle helpers side-effect free.
  require('./lifecycle').writeFileAtomically(outputPath, content, { encoding: 'utf8', baseDir: options.baseDir });
  console.log(`[✓] Đã tạo file WebVTT: ${outputPath}`);
  return outputPath;
}

/**
 * Generate ASS subtitles from storyboard and clip durations
 * @param {Object} storyboardData 
 * @param {Array<{shotId: string, duration: number, audioDuration?: number}>} clipTimelines 
 * @param {string} outputPath 
 */
function generateSubtitles(storyboardData, clipTimelines, outputPath, options = {}) {
  const useShortsStyle = resolveUseShortsSubtitleStyle(storyboardData);
  const customStyles = resolveSubtitleStyleConfig(storyboardData);
  let assContent = useShortsStyle ? getShortsHeader(customStyles) : getDualZoneHeader(customStyles);

  let currentTime = 0.0;

  for (let i = 0; i < clipTimelines.length; i++) {
    const item = clipTimelines[i];
    const shot = (storyboardData.shots || []).find(s => s.id === item.shotId) || (storyboardData.shots || [])[i];
    const dur = item.duration;
    const audioConf = (shot && shot.audio) || {};
    const voiceDelay = resolveShotVoiceDelay(shot);

    const { subStart, subEnd } = computeSubtitleWindow(currentTime, dur, voiceDelay, item.audioDuration);
    const startStr = secToAss(subStart);
    const endStr = secToAss(subEnd);

    if (shot) {
      const layer = audioConf.sub_layer || shot.subtitle_layer || 'bottom';
      const { text, sysText } = resolveShotSubtitleText(shot);

      if (layer === 'dual') {
        if (sysText) {
          assContent += `Dialogue: 0,${startStr},${endStr},SystemProtocol,,0,0,0,,${sysText}\n`;
        }
        if (text) {
          assContent += `Dialogue: 0,${startStr},${endStr},AnimeDialogue,,0,0,0,,${text}\n`;
        }
      } else if (layer === 'top') {
        const cleanSys = sysText || text;
        if (cleanSys) {
          assContent += `Dialogue: 0,${startStr},${endStr},SystemProtocol,,0,0,0,,${cleanSys}\n`;
        }
      } else if (text) {
        const styleName = useShortsStyle ? 'ShortsYellow' : 'AnimeDialogue';
        assContent += `Dialogue: 0,${startStr},${endStr},${styleName},,0,0,0,,${text}\n`;
      }
    }

    currentTime += dur;
  }

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(outputPath, assContent, 'utf8');
  console.log(`[✓] Đã tạo file phụ đề ASS: ${outputPath}`);

  // Tự động tạo file Softsub SRT chuẩn cho YouTube Studio
  const srtPath = outputPath.replace(/\.ass$/i, '.srt');
  const cues = collectSoftSubtitleCues(storyboardData, clipTimelines);
  const srtContent = cues.map(({ subStart, subEnd, combined }, index) =>
    `${index + 1}\n${secToSrt(subStart)} --> ${secToSrt(subEnd)}\n${combined}\n\n`).join('');

  if (srtContent) {
    fs.writeFileSync(srtPath, srtContent, 'utf8');
    console.log(`[✓] Đã tạo file Softsub SRT (YouTube CC): ${srtPath}`);
  }

  if (isWebVttEnabled(storyboardData)) {
    const vttPath = options.vttPath || path.join(path.dirname(outputPath), `${path.basename(outputPath, path.extname(outputPath))}.vtt`);
    generateWebVtt(storyboardData, clipTimelines, vttPath, { baseDir: options.vttBaseDir });
  }
  return outputPath;
}

module.exports = {
  generateSubtitles,
  generateWebVtt,
  isWebVttEnabled,
  computeSubtitleWindow,
  resolveShotSubtitleText,
  resolveShotVoiceDelay,
  resolveSubtitleStyleConfig,
  resolveUseShortsSubtitleStyle,
  secToAss,
  secToSrt
};

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const jev = require('./jev');
const providers = require('./providers');

/**
 * engine/thumbnail.js: Automated 16:9 / 9:16 YouTube Thumbnail Generator via Unified Provider Registry.
 *
 * Routes image generation through `engine/providers/` (defaulting to `google-flow` / `Nano Banana 3`,
 * overridable via `--provider`, `--model`, `--image-model`, storyboard fields, or `.env`),
 * upscales outputs to Full HD (1920x1080 or 1080x1920), and syncs to local storage and Downloads.
 */

function craftThumbnailPrompt(sb) {
  const p = sb.project || {};
  const ep = p.episode || 1;
  const title = p.title || `Episode ${ep}`;

  // Prioritize custom thumbnail prompt if defined in storyboard
  if (sb.thumbnail && sb.thumbnail.prompt) {
    return sb.thumbnail.prompt;
  }
  if (p.thumbnail_prompt) {
    return p.thumbnail_prompt;
  }

  // Neutral parameter-driven default thumbnail template
  const hookText = (sb.thumbnail && sb.thumbnail.hook) || p.thumbnail_hook || (title.split(/[^a-zA-Z0-9]+/).find(w => w.length >= 5) || 'DISCOVER').toUpperCase();
  const subject = (sb.thumbnail && sb.thumbnail.subject) || p.thumbnail_subject || `a bold central visual focal point representing "${title}"`;
  const style = (sb.thumbnail && sb.thumbnail.style) || p.thumbnail_style || 'High-contrast 2D editorial graphic illustration, clean line art, vibrant accent colors, strong figure-ground separation';
  const mood = (sb.thumbnail && sb.thumbnail.mood) || p.thumbnail_mood || 'warm dramatic gradient backdrop with soft directional lighting and generous negative space for readability';

  return `A high-contrast video thumbnail. HEADLINE: At the top, bold display typography with thick dark outlines reads: "${hookText}". SCENE: Centered below the headline, ${subject}, framed dynamically for clarity at small preview sizes. ENVIRONMENT: ${mood}. STYLE: ${style}. STRICTLY NO WATERMARK, NO LOGO, NO CLUTTERED SMALL TEXT.`;
}

async function generateThumbnails({
  prompt,
  storyboard,
  projectId,
  isVertical = false,
  count = 4,
  provider: cliProvider = null,
  model: cliModel = null,
  imageModel: cliImageModel = null,
  maxPaidCalls = undefined,
  paidCallBudget = null,
  env = process.env
}) {
  let finalPrompt = prompt;

  if (!finalPrompt && storyboard) {
    finalPrompt = craftThumbnailPrompt(storyboard);
  }

  if (!finalPrompt || typeof finalPrompt !== 'string') {
    throw new Error('Cần cung cấp câu lệnh prompt hoặc file storyboard chứa thông tin thumbnail!');
  }

  const rawPid = projectId || (storyboard && storyboard.project && storyboard.project.series
    ? `${storyboard.project.series}_ep${String(storyboard.project.episode || 1).padStart(2, '0')}`
    : (storyboard && (storyboard.project_name || storyboard.series_id || (storyboard.project && storyboard.project.id))) || 'custom');
  const pid = config.sanitizeIdentifier(String(rawPid).toLowerCase(), 'custom');

  // Pre-flight screening with TypeSafe Jev if available
  try {
    const parsed = jev.screenPrompt(finalPrompt);
    if (parsed.safe === false && parsed.risk_score > 0.70) {
      console.warn(`[!] CẢNH BÁO JEV: Prompt thumbnail có rủi ro chính sách (${parsed.risk_score}): ${parsed.reason}`);
    }
  } catch {}

  const target = providers.resolveGenerationTarget(
    {},
    storyboard || {},
    {
      provider: cliProvider || undefined,
      model: cliModel || undefined,
      imageModel: cliImageModel || undefined,
      modality: 'image'
    },
    env
  );
  const activeProvider = providers.resolveProvider(target.provider);
  providers.validateCapabilities(activeProvider, { image: true }, 'thumbnail generation');

  const activePaidCallBudget = paidCallBudget instanceof providers.PaidCallBudget
    ? paidCallBudget
    : (() => {
      const lim = providers.resolveMaxPaidCalls({ maxPaidCalls }, env);
      return lim !== null ? providers.createPaidCallBudget(lim) : null;
    })();

  const ratio = isVertical ? '9:16' : '16:9';
  const totalCount = Math.max(1, Number(count) || 4);
  const flowProjectUrl = (storyboard && (storyboard.flow_project_url || (storyboard.project && storyboard.project.flow_project_url))) || null;

  console.log(`[-] Dự án: ${pid}`);
  console.log(`[-] Provider/Model: ${target.qualifiedModel} (${target.model}) | Ratio: ${ratio} | Count: ${totalCount}`);
  console.log(`[-] Prompt: "${finalPrompt.slice(0, 80)}..."`);

  const syncToDownloads = config.shouldSyncDownloads({ env });
  const outDirLocal = path.join(config.PROJECT_DIR, 'assets', 'thumbnails', pid);
  const outDirWin = config.DEST_FINAL ? path.join(config.DEST_FINAL, 'thumbnails', pid) : null;
  const outDirDownloads = (syncToDownloads && config.WIN_DOWNLOADS_DIR)
    ? path.join(config.WIN_DOWNLOADS_DIR, `thumbnails_${pid}`)
    : null;

  for (const d of [outDirLocal, outDirWin, outDirDownloads].filter(Boolean)) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  }

  const tempThumbDir = path.join(config.RENDERS_DIR, `temp_thumbs_${pid}_${Date.now()}`);
  if (!fs.existsSync(tempThumbDir)) fs.mkdirSync(tempThumbDir, { recursive: true });
  lifecycle.registerTempDir(tempThumbDir);

  const savedFiles = [];
  const seenHashes = new Set();
  let session = null;

  try {
    if (typeof activeProvider.openSession === 'function') {
      session = await activeProvider.openSession({ sb: storyboard });
    }

    for (let i = 0; i < totalCount; i++) {
      const optNum = i + 1;
      const rawImg = path.join(tempThumbDir, `raw_thumb_${pid}_${optNum}.png`);

      console.log(`[-] Đang sinh thumbnail ${optNum}/${totalCount} qua ${target.qualifiedModel}...`);
      await providers.generateImage({
        prompt: finalPrompt,
        outputPath: rawImg,
        ratio,
        storyboard: storyboard || {},
        provider: target.provider,
        model: target.model,
        imageModel: target.model,
        flowProjectUrl,
        seenHashes,
        session,
        paidCallBudget: activePaidCallBudget,
        env,
        contextLabel: `thumbnail option ${optNum}`
      });

      const scaleFilter = isVertical ? 'scale=1080:1920:flags=lanczos' : 'scale=1920:1080:flags=lanczos';
      const resSuffix = isVertical ? '1080x1920' : '1080p';
      const fileNameFhd = `${pid}_thumb_opt${optNum}_${resSuffix}.jpg`;
      const localFhd = path.join(outDirLocal, fileNameFhd);
      const winFhd = outDirWin ? path.join(outDirWin, fileNameFhd) : null;
      const dlFhd = outDirDownloads ? path.join(outDirDownloads, fileNameFhd) : null;

      // Scale to Full HD
      lifecycle.runExecFileSync('ffmpeg', [
        '-nostdin',
        '-y',
        '-i', config.toWinPath(rawImg),
        '-vf', scaleFilter,
        '-q:v', '1',
        config.toWinPath(localFhd)
      ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfmpegTimeoutMs() });

      if (winFhd) fs.copyFileSync(localFhd, winFhd);
      if (dlFhd && fs.existsSync(path.dirname(dlFhd))) fs.copyFileSync(localFhd, dlFhd);

      savedFiles.push({
        option: optNum,
        provider: target.provider,
        model: target.model,
        local: localFhd,
        win: winFhd || '(DEST_FINAL not configured)',
        downloads: dlFhd || '(Downloads sync disabled)'
      });

      console.log(`[✓] Thumbnail ${optNum} (${isVertical ? '1080x1920' : '1920x1080'}): ${localFhd}`);
    }

    return savedFiles;
  } finally {
    if (session && typeof activeProvider.closeSession === 'function') {
      await activeProvider.closeSession(session).catch(() => {});
    }
    try {
      if (fs.existsSync(tempThumbDir)) fs.rmSync(tempThumbDir, { recursive: true, force: true });
    } catch {}
    lifecycle.unregisterTempDir(tempThumbDir);
  }
}

module.exports = {
  generateThumbnails,
  craftThumbnailPrompt
};

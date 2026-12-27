/**
 * engine/pipeline_loop.js: Automated Continuous Video Production Pipeline Loop.
 *
 * Provides batch and continuous production workflows:
 *   - Visual rendering via Unified Provider Registry (`google-flow`, `gateway`, or custom providers)
 *   - Multi-engine voiceover synthesis (`vieneu`, `f5-tts`, or `elevenlabs`; skipped in silent-cinema mode)
 *   - Unified master assembly via `compositor.assembleStoryboard()` (video-concat, static-cuts, silent-cinema)
 *   - Per-storyboard atomic lockfile protection (`engine/lifecycle.js`)
 *   - Selective render Chrome CDP bridge preflight (skipped when render/TTS are headless) & fail-closed publish CDP isolation preflight
 *   - Fail-closed defaults on shot/TTS/assembly errors (opt-in `allowPartial`), pre-upload FFmpeg QC gate (`engine/qc.js`, opt-out `skipQc`), and shared `--max-paid-calls` budget (`PaidCallBudget`)
 *   - Bounded random inter-episode pacing (`FLOW_JITTER_MIN_MS`/`FLOW_JITTER_MAX_MS`) & fail-closed Flow circuit-breaker / paid-budget halt propagation
 *   - Optional synchronization to Windows Downloads
 *   - Multi-platform distribution / upload (YouTube Studio, Facebook Reels, and/or TikTok Studio) or local staging bundle export (`engine/stage.js`) via `--stage-only` or storyboard `distribution.mode: "stage_only"`
 *
 * Respects existing renders/assets so completed steps are not redundantly re-executed.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const lifecycle = require('./lifecycle');
const { assertValidStoryboard } = require('./storyboard_validator');
const bridge = require('./bridge');
const cdp = require('./cdp');
const flow = require('./flow');
const providers = require('./providers');
const tts = require('./tts');
const compositor = require('./compositor');
const qc = require('./qc');
const stage = require('./stage');
const youtube = require('./youtube');
const facebook = require('./facebook');
const tiktok = require('./tiktok_uploader');

function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, Math.floor(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function getPublicationManifestPath() {
  return path.join(config.OUTPUT_DIR, 'publication_manifest.json');
}

function loadPublicationManifest(manifestPath = null) {
  const p = manifestPath || getPublicationManifestPath();
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {}
  }
  return {};
}

function acquireManifestLockWithRetry(lockDir, options = {}) {
  const maxAttempts = typeof options.maxAttempts === 'number' ? options.maxAttempts : 250;
  const retryDelayMs = typeof options.retryDelayMs === 'number' ? options.retryDelayMs : 20;
  let lastErr = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return lifecycle.acquireStoryboardLock('__publication_manifest__', {
        lockDir,
        staleMs: 30000
      });
    } catch (err) {
      if (err && err.code === 'STORYBOARD_LOCKED') {
        lastErr = err;
        sleepSyncMs(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`Timed out acquiring publication manifest lock in ${lockDir}`);
}

function recordPublication(entry, options = {}) {
  const p = (options && options.manifestPath) || getPublicationManifestPath();
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const lockHandle = acquireManifestLockWithRetry(dir, options);
  try {
    const manifest = loadPublicationManifest(p);
    const key = `${entry.episode}:${entry.platform}:${entry.artifactHash}:${entry.channel || 'default'}`;
    manifest[key] = {
      ...entry,
      recordedAt: new Date().toISOString()
    };
    lifecycle.writeFileAtomically(p, JSON.stringify(manifest, null, 2), 'utf8');
    return manifest[key];
  } finally {
    lockHandle.release();
  }
}

function isQuotaError(errOrMessage) {
  if (!errOrMessage) return false;
  if (typeof errOrMessage === 'object') {
    if (errOrMessage.status === 429 || errOrMessage.statusCode === 429) return true;
  }
  const msg = String(
    (typeof errOrMessage === 'object' && errOrMessage !== null && errOrMessage.message)
      ? errOrMessage.message
      : errOrMessage
  ).toLowerCase();
  return (
    msg.includes('credit') ||
    msg.includes('insufficient credit') ||
    msg.includes('quota') ||
    msg.includes('quota exceeded') ||
    msg.includes('hạn ngạch') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('http 429') ||
    /\b429\b/.test(msg)
  );
}

function isAlreadyPublished(episode, platform, artifactHash, channel) {
  const manifest = loadPublicationManifest();
  const key = `${episode}:${platform}:${artifactHash}:${channel || 'default'}`;
  return Boolean(manifest[key] && manifest[key].success);
}

/**
 * Resolve storyboard path, parse JSON, and validate against schema_v2 via assertValidStoryboard().
 * Accepts an inline storyboard object, full path, relative path, or filename under storyboards/ or examples/storyboards/.
 * @param {string|object} storyboardPath
 * @param {{ allowPlaceholders?: boolean }} [options]
 */
function resolveStoryboard(storyboardPath, options = {}) {
  if (typeof storyboardPath === 'object' && storyboardPath !== null && !storyboardPath.trim) {
    // Already parsed storyboard object
    const ctx = storyboardPath._filePath || 'inline_storyboard.json';
    assertValidStoryboard(storyboardPath, ctx, options);
    return { path: ctx, data: storyboardPath };
  }

  const rawPath = String(storyboardPath || '').trim();
  const resolved = config.resolveStoryboardFile(rawPath);
  if (resolved) {
    const data = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    assertValidStoryboard(data, resolved, options);
    return { path: resolved, data };
  }

  throw new Error(`Không tìm thấy file kịch bản storyboard tại: ${storyboardPath}`);
}

/**
 * Discover storyboard JSON files in storyboards/ (or examples/storyboards/ fallback).
 */
function discoverStoryboards(customDir = null) {
  const targetDir = customDir ? path.resolve(customDir) : config.STORYBOARDS_DIR;
  let files = [];

  if (fs.existsSync(targetDir)) {
    files = fs.readdirSync(targetDir)
      .filter(f => f.endsWith('.json') && !f.startsWith('.'))
      .sort()
      .map(f => path.join(targetDir, f));
  }

  // If no storyboards found in private storyboards/, check examples/storyboards/
  if (files.length === 0 && !customDir) {
    const examplesDir = path.join(config.PROJECT_DIR, 'examples', 'storyboards');
    if (fs.existsSync(examplesDir)) {
      // Only storyboard templates (with a `shots` array); other example specs (e.g. 9:16 clip specs) are skipped.
      files = fs.readdirSync(examplesDir)
        .filter(f => f.endsWith('.json') && !f.startsWith('.'))
        .sort()
        .map(f => path.join(examplesDir, f))
        .filter(f => {
          try {
            return Array.isArray(JSON.parse(fs.readFileSync(f, 'utf8')).shots);
          } catch {
            return false;
          }
        });
    }
  }

  return files;
}

/**
 * Execute full production pipeline for a single storyboard.
 *
 * @param {string|object} sbPath - Path to storyboard JSON file or parsed object
 * @param {object} options
 * @param {boolean} [options.draft=false] - When uploading to Facebook/YouTube, use draft/private visibility
 * @param {boolean} [options.noUpload=false] - Skip upload step completely
 * @param {boolean} [options.stageOnly=false] - Export ready_to_publish bundle without publishing via CDP
 * @param {string} [options.resolution='1080p'] - Video render resolution ('1080p' or '720p')
 * @param {string} [options.targetPlatform='youtube'] - 'youtube', 'facebook', or 'both'
 * @param {boolean} [options.skipBridge=false] - Skip bridge readiness check
 * @param {boolean} [options.skipRender=false] - Skip Google Flow render step
 * @param {boolean} [options.skipVoice=false] - Skip ElevenLabs voice step
 * @returns {Promise<object>} Pipeline execution report
 */
async function runPipelineForStoryboard(sbPath, options = {}) {
  const {
    draft = false,
    visibility = null,
    noUpload = false,
    stageOnly = false,
    explicitPlatform: explicitPlatformOpt = undefined,
    thumbnailPath = null,
    storyboardId: explicitStoryboardId = null,
    resolution: requestedResolution = null,
    targetPlatform = 'all',
    skipBridge = false,
    skipRender = false,
    skipVoice = false,
    skipCharacters = false,
    skipQc = false,
    force = false,
    allowPartial = false,
    channel = null,
    audioMix = null,
    provider = null,
    model = null,
    imageModel = null,
    maxPaidCalls = undefined,
    paidCallBudget = null,
    writeBackDurations = false,
    circuitBreaker = null,
    jitterMinMs = undefined,
    jitterMaxMs = undefined,
    rng = undefined,
    sleepFn = undefined,
    env = process.env
  } = options;

  const activePaidCallBudget = paidCallBudget instanceof providers.PaidCallBudget
    ? paidCallBudget
    : (() => {
      const lim = providers.resolveMaxPaidCalls({ maxPaidCalls }, env);
      return lim !== null ? providers.createPaidCallBudget(lim) : null;
    })();

  const { path: resolvedPath, data: sb } = resolveStoryboard(sbPath);
  const episodeName = lifecycle.resolveStoryboardLockId(sb, resolvedPath);
  const lockOpts = options.lockDir ? { lockDir: options.lockDir } : {};
  const explicitPlatform = explicitPlatformOpt !== undefined
    ? Boolean(explicitPlatformOpt)
    : (options.targetPlatform !== undefined && options.targetPlatform !== null);
  const sbDistMode = (sb && sb.distribution && typeof sb.distribution.mode === 'string')
    ? sb.distribution.mode.trim().toLowerCase()
    : null;
  const effectiveStageOnly = Boolean(stageOnly || (!noUpload && !explicitPlatform && sbDistMode === 'stage_only'));

  return await lifecycle.withStoryboardLock(episodeName, async () => {
    const isSilentCinema = compositor.isSilentCinemaStoryboard(sb, env);
    const effectiveSkipVoice = Boolean(skipVoice || isSilentCinema);
    const resolution = requestedResolution || sb.resolution || (sb.project && sb.project.resolution) || '1080p';

    const epRenderDir = path.resolve(config.RENDERS_DIR, episodeName);
    const epAudioDir = path.resolve(config.AUDIO_DIR, episodeName);

  if (!config.isPathContained(config.RENDERS_DIR, epRenderDir)) {
    throw new Error(`Đường dẫn thư mục render không an toàn: ${epRenderDir}`);
  }
  if (!config.isPathContained(config.AUDIO_DIR, epAudioDir)) {
    throw new Error(`Đường dẫn thư mục audio không an toàn: ${epAudioDir}`);
  }

  if (!fs.existsSync(epRenderDir)) fs.mkdirSync(epRenderDir, { recursive: true });
  if (!fs.existsSync(epAudioDir)) fs.mkdirSync(epAudioDir, { recursive: true });

  const episodeTitle = sb.episode_title || (sb.project && sb.project.title) || sb.title || episodeName;
  const uploadModeLabel = effectiveStageOnly
    ? 'STAGE-ONLY (output/ready_to_publish)'
    : (noUpload
      ? 'BỎ QUA (--no-upload)'
      : (draft ? 'DRAFT / PRIVATE' : (visibility ? visibility.toUpperCase() : 'METADATA PRECEDENCE')));
  console.log(`\n============================================================`);
  console.log(`🎬 BẮT ĐẦU SẢN XUẤT TẬP: ${episodeTitle}`);
  console.log(`   Storyboard: ${resolvedPath}`);
  console.log(`   Chế độ: ${isSilentCinema ? 'SILENT CINEMA (Không TTS)' : 'STANDARD'} | Độ phân giải: ${resolution.toUpperCase()} | Upload: ${uploadModeLabel}`);
  console.log(`============================================================`);

  const shots = sb.shots || [];
  const effectiveSkipRender = Boolean(skipRender || providers.isOfflineVisualStoryboard(sb, { provider, model, imageModel }, env));

  // Ensure bridge connection ONLY when a browser-backed step is actually required
  const renderBridgeOpts = {
    provider,
    model,
    imageModel,
    skipCharacters,
    env
  };
  const renderNeedsBridge = !effectiveSkipRender && providers.storyboardRequiresBridge(sb, renderBridgeOpts);
  const voiceNeedsBridge = !effectiveSkipVoice && tts.ttsProviderRequiresBridge(sb, env);

  if (!noUpload && !effectiveStageOnly) {
    await cdp.assertCdpPublishIsolation();
  }

  if (!skipBridge && (renderNeedsBridge || voiceNeedsBridge)) {
    const requiredTabs = new Set();
    if (renderNeedsBridge) {
      for (const tab of providers.getRequiredBridgeTabs(sb, renderBridgeOpts)) {
        requiredTabs.add(tab);
      }
    }
    if (voiceNeedsBridge) {
      requiredTabs.add('elevenlabs');
    }
    const tabsList = Array.from(requiredTabs);
    try {
      await bridge.ensureBridge({ tabs: tabsList });
    } catch (err) {
      throw new Error(
        `CDP render bridge preflight failed for required tabs [${tabsList.join(', ')}]: ${err.message}`,
        { cause: err }
      );
    }
  }

  const activeCircuitBreaker = circuitBreaker || new flow.FlowCircuitBreaker({ env });

  // 0. OPTIONAL CHARACTER ASSETS CREATION (if storyboard.characters is defined)
  if (!effectiveSkipRender && !skipCharacters && Array.isArray(sb.characters) && sb.characters.length > 0) {
    console.log(`\n[-] [0/4] Kiểm tra & tạo tài sản nhân vật (${sb.characters.length} nhân vật) qua Unified Provider Registry...`);
    await providers.createCharacterAssets(sb, {
      force,
      provider,
      imageModel,
      paidCallBudget: activePaidCallBudget,
      circuitBreaker: activeCircuitBreaker,
      jitterMinMs,
      jitterMaxMs,
      rng,
      sleepFn,
      env
    });
  }

  // 1. RENDER VISUALS VIA UNIFIED PROVIDER REGISTRY (skips valid cached shots unless --force)
  const renderResults = [];
  let renderAttributions = null;

  if (!effectiveSkipRender && shots.length > 0) {
    console.log(`\n[-] [1/4] Kiểm tra & render cảnh quay qua Unified Provider Registry [${resolution.toUpperCase()}]...`);
    const renderSummary = await providers.renderStoryboard(sb, {
      resolution,
      sbPath: resolvedPath,
      force,
      provider,
      model,
      imageModel,
      paidCallBudget: activePaidCallBudget,
      circuitBreaker: activeCircuitBreaker,
      jitterMinMs,
      jitterMaxMs,
      rng,
      sleepFn,
      env
    });
    renderAttributions = Array.isArray(renderSummary && renderSummary.attributions)
      ? renderSummary.attributions
      : [];
    const summaryByShot = new Map(
      Array.isArray(renderSummary && renderSummary.results)
        ? renderSummary.results.map(r => [r.shotId, r])
        : []
    );
    const failedOrMissingShots = [];

    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
      const shotId = config.sanitizeIdentifier(rawShotId, `shot_${i + 1}`);
      const shotTarget = providers.resolveGenerationTarget(s, sb, { provider, model, imageModel }, env);
      const ext = shotTarget.modality === 'image' ? '.png' : '.mp4';
      const outFile = path.join(epRenderDir, `${shotId}${ext}`);
      const summaryEntry = summaryByShot.get(shotId);
      const exists = fs.existsSync(outFile);

      let status;
      if (summaryEntry && summaryEntry.status === 'offline') {
        status = 'offline';
      } else if (summaryEntry && summaryEntry.status === 'failed') {
        status = 'failed';
        failedOrMissingShots.push(shotId);
      } else if (!exists) {
        status = 'missing';
        failedOrMissingShots.push(shotId);
      } else {
        status = (summaryEntry && summaryEntry.status) || 'rendered';
      }

      renderResults.push({
        shotId,
        status,
        file: outFile,
        provider: shotTarget.provider,
        model: shotTarget.model,
        ...(summaryEntry && summaryEntry.error ? { error: summaryEntry.error } : {})
      });
    }

    if (failedOrMissingShots.length > 0 && !allowPartial) {
      throw new Error(
        `Render thất bại/thiếu cho ${failedOrMissingShots.length} shot(s): ${failedOrMissingShots.join(', ')}. ` +
        `Dừng pipeline (fail-closed). Dùng --allow-partial để cho phép ghép nối một phần.`
      );
    }
    if (failedOrMissingShots.length > 0 && allowPartial) {
      console.warn(
        `    [!] --allow-partial đang bật: bỏ qua ${failedOrMissingShots.length} shot lỗi/thiếu (${failedOrMissingShots.join(', ')}) và tiếp tục.`
      );
    }
  } else {
    console.log(`\n[-] [1/4] Bỏ qua bước render visual.`);
  }

  // 2. TẠO LỜI THOẠI TTS (Tự động bỏ qua khi chế độ cinema_silent / tts: false)
  let voiceDir = epAudioDir;
  if (!effectiveSkipVoice) {
    console.log(`\n[-] [2/4] Tạo giọng đọc thuyết minh...`);
    try {
      const generatedDir = await tts.generateAllVoices(sb, [], resolvedPath, { force, writeBackDurations, env });
      if (generatedDir) voiceDir = generatedDir;
    } catch (err) {
      if (!allowPartial) {
        if (tts.isTtsMissingDepError(err)) {
          throw err;
        }
        throw new Error(
          `Tổng hợp giọng đọc (TTS) thất bại: ${err.message}. ` +
          `Dừng pipeline (fail-closed). Dùng --allow-partial để tiếp tục với audio hiện có.`
        );
      }
      console.warn(`    [!] --allow-partial đang bật: bỏ qua lỗi TTS (${err.message}) và tiếp tục với audio hiện có.`);
    }
  } else {
    console.log(`\n[-] [2/4] Bỏ qua bước voice synthesis${isSilentCinema ? ' (Chế độ Silent-Cinema / tts: false)' : ''}.`);
  }

  // 3. HẬU KỲ & HÒA ÂM MASTER VIDEO (Unified assembly across video-concat, static-cuts, image-mode, and silent-cinema)
  console.log(`\n[-] [3/4] Hòa âm đa tầng & ghép nối master video...`);
  const compositeRes = await compositor.assembleStoryboard(sb, {
    noSubs: isSilentCinema ? true : false,
    sbPath: resolvedPath,
    resolution,
    audioMix,
    allowPartial,
    voiceDir,
    env
  });
  const masterOutput = typeof compositeRes === 'string' ? compositeRes : compositeRes.outputVideoPath;
  const masterDuration = (compositeRes && typeof compositeRes.duration === 'number')
    ? compositeRes.duration
    : compositor.getDuration(masterOutput);
  console.log(`[✓] Master video hoàn tất: ${masterOutput} (${masterDuration.toFixed(2)}s)`);

  const artifactHash = fs.existsSync(masterOutput)
    ? await lifecycle.hashFileSha256Stream(masterOutput)
    : 'no_hash';

  // Opt-in copy to Downloads directory (disabled by default; enable via VIDEOGEN_SYNC_DOWNLOADS=1)
  if (config.shouldSyncDownloads()) {
    try {
      const winDownloads = config.WIN_DOWNLOADS_DIR;
      if (winDownloads && fs.existsSync(winDownloads)) {
        const destPath = path.join(winDownloads, path.basename(masterOutput));
        fs.copyFileSync(masterOutput, destPath);
        console.log(`    [✓] Copied master video to Downloads: ${destPath}`);
      }
    } catch (err) {
      console.warn(`    [!] Could not copy master video to Downloads: ${err.message}`);
    }
  }

  // 4. PRE-UPLOAD FFMPEG QC GATE + STAGE-ONLY EXPORT OR UPLOAD (YouTube Studio / Facebook Reels / TikTok)
  const uploadResults = {};
  let stagedBundle = null;
  let qcReport = null;

  if (!noUpload && !effectiveStageOnly) {
    if (skipQc) {
      console.warn(`    [!] Pre-upload QC gate skipped (--skip-qc).`);
    } else {
      console.log(`\n[-] [QC] Running pre-upload FFmpeg content quality gate...`);
      qcReport = qc.assertVideoQcPasses(masterOutput, { storyboard: sb, env });
    }
  }

  const ytMeta = sb.youtube || {};
  // Safe visibility precedence (A10):
  // 1. Explicit CLI draft flag -> 'private'
  // 2. Explicit CLI visibility flag (e.g. --visibility=private, --public)
  // 3. Storyboard metadata (sb.youtube?.visibility)
  // 4. Default -> 'private' (NEVER default to 'public' implicitly!)
  let ytVisibility = 'private';
  if (draft) {
    ytVisibility = 'private';
  } else if (visibility) {
    ytVisibility = visibility;
  } else if (ytMeta.visibility) {
    ytVisibility = ytMeta.visibility;
  } else {
    ytVisibility = 'private';
  }

  const ytTitle = ytMeta.title || episodeTitle;
  const ytDescription = ytMeta.description || sb.description || (sb.project && sb.project.series) || '';
  const effectiveChannel = channel || ytMeta.channel || ytMeta.channel_id || sb.channel || null;
  const ytSchedule = (!draft && (ytMeta.schedule || sb.schedule)) || null;

  if (effectiveStageOnly) {
    console.log(`\n[-] [4/4] Cờ --stage-only / distribution.mode=stage_only: Xuất gói ready_to_publish (bỏ qua upload CDP)...`);
    const rawStageStoryboardId = explicitStoryboardId !== null && explicitStoryboardId !== undefined
      ? explicitStoryboardId
      : (sb.series_id || (sb.project && sb.project.id) || sb.project_name || episodeName);
    stagedBundle = stage.stagePublishBundle({
      videoPath: masterOutput,
      storyboard: sb,
      storyboardId: rawStageStoryboardId,
      channel: effectiveChannel,
      thumbnailPath,
      title: ytTitle,
      description: ytDescription,
      visibility: (!draft && !visibility && ytSchedule) ? 'scheduled' : ytVisibility,
      schedule: ytSchedule,
      durationSec: masterDuration,
      artifactHash,
      attributions: renderAttributions,
      rendersDir: config.RENDERS_DIR
    });
    console.log(`    [✓] Đã xuất gói staging tại: ${stagedBundle.dir}`);
  } else if (!noUpload) {
    console.log(`\n[-] [4/4] Tự động tải video lên nền tảng phân phối...`);

    // Upload to YouTube
    if (targetPlatform === 'youtube' || targetPlatform === 'both' || targetPlatform === 'all') {
      const isAlreadyOnYt = isAlreadyPublished(episodeName, 'youtube', artifactHash, effectiveChannel);
      if (isAlreadyOnYt) {
        console.log(`    [✓] YouTube: Đã xuất bản thành công artifact ${artifactHash.slice(0, 8)} trước đó (Idempotent skip).`);
        uploadResults.youtube = { success: true, cached: true, visibility: ytVisibility, channel: effectiveChannel };
      } else {
        try {
          console.log(`    [-] Đang tải lên YouTube Studio (Chế độ: ${ytSchedule ? `SCHEDULED (${ytSchedule})` : ytVisibility.toUpperCase()})...`);
          const ytRes = await youtube.uploadVideo({
            videoPath: masterOutput,
            title: ytTitle,
            description: ytDescription,
            visibility: ytVisibility,
            schedule: ytSchedule,
            channel: effectiveChannel
          });
          uploadResults.youtube = { success: true, result: ytRes, visibility: ytVisibility, schedule: ytSchedule, channel: effectiveChannel };
          recordPublication({
            episode: episodeName,
            platform: 'youtube',
            artifactHash,
            channel: effectiveChannel,
            visibility: ytVisibility,
            success: true
          });
          console.log(`    [✓] YouTube Studio upload thành công.`);
        } catch (err) {
          console.error(`    [!] Lỗi khi upload lên YouTube Studio: ${err.message}`);
          uploadResults.youtube = { success: false, error: err.message };
        }
      }
    }

    // Upload to TikTok
    if (targetPlatform === 'tiktok' || targetPlatform === 'all') {
      const isAlreadyOnTt = isAlreadyPublished(episodeName, 'tiktok', artifactHash, 'default');
      if (isAlreadyOnTt) {
        console.log(`    [✓] TikTok: Đã xuất bản artifact ${artifactHash.slice(0, 8)} trước đó.`);
        uploadResults.tiktok = { success: true, cached: true };
      } else {
        try {
          const ttMeta = sb.tiktok || {};
          const ttCaption = ttMeta.caption || (sb.series_title ? `${sb.series_title} - ${sb.episode_title}` : sb.title);
          const ttSchedule = (!draft && (ttMeta.schedule || sb.schedule)) || null;
          console.log(`    [-] Đang tải lên TikTok Studio (Schedule: ${ttSchedule || 'Now'})...`);
          const ttRes = await tiktok.uploadSingleShortToTikTok({
            videoPath: masterOutput,
            caption: ttCaption,
            scheduleTime: ttSchedule
          });
          uploadResults.tiktok = { success: true, result: ttRes, schedule: ttSchedule };
          recordPublication({
            episode: episodeName,
            platform: 'tiktok',
            artifactHash,
            channel: 'default',
            success: true
          });
          console.log(`    [✓] TikTok Studio upload thành công.`);
        } catch (err) {
          console.error(`    [!] Lỗi khi upload lên TikTok Studio: ${err.message}`);
          uploadResults.tiktok = { success: false, error: err.message };
        }
      }
    }

    // Upload to Facebook Reels
    if (targetPlatform === 'facebook' || targetPlatform === 'both' || targetPlatform === 'all') {
      const isAlreadyOnFb = isAlreadyPublished(episodeName, 'facebook', artifactHash, 'default');
      if (isAlreadyOnFb) {
        console.log(`    [✓] Facebook Reels: Đã xuất bản artifact ${artifactHash.slice(0, 8)} trước đó (Idempotent skip).`);
        uploadResults.facebook = { success: true, cached: true };
      } else {
        try {
          console.log(`    [-] Đang tải lên Facebook Reels (Draft: ${draft ? 'BẬT' : 'TẮT'})...`);
          const fbRes = await facebook.uploadReel({
            videoPath: masterOutput,
            draft: Boolean(draft),
            storyboard: sb
          });
          if (fbRes && fbRes.confirmed) {
            uploadResults.facebook = { success: true, result: fbRes };
            recordPublication({
              episode: episodeName,
              platform: 'facebook',
              artifactHash,
              channel: 'default',
              success: true
            });
            console.log(`    [✓] Facebook Reels upload thành công.`);
          } else {
            uploadResults.facebook = { success: false, error: 'Facebook report missing positive confirmation' };
            console.error(`    [!] Facebook Reels upload chưa nhận được xác nhận từ máy chủ.`);
          }
        } catch (err) {
          console.error(`    [!] Lỗi khi upload lên Facebook Reels: ${err.message}`);
          uploadResults.facebook = { success: false, error: err.message };
        }
      }
    }
  } else {
    console.log(`\n[-] [4/4] Cờ --no-upload được bật: Bỏ qua bước tải video lên mạng.`);
  }

  // Publication Success Accounting (A01)
  let publicationSuccess = true;
  if (!noUpload && !effectiveStageOnly) {
    const reqYt = targetPlatform === 'youtube' || targetPlatform === 'both' || targetPlatform === 'all';
    const reqFb = targetPlatform === 'facebook' || targetPlatform === 'both' || targetPlatform === 'all';
    const reqTt = targetPlatform === 'tiktok' || targetPlatform === 'all';

    if (reqYt && (!uploadResults.youtube || !uploadResults.youtube.success)) publicationSuccess = false;
    if (reqFb && (!uploadResults.facebook || !uploadResults.facebook.success)) publicationSuccess = false;
    if (reqTt && (!uploadResults.tiktok || !uploadResults.tiktok.success)) publicationSuccess = false;
  }

  const report = {
    storyboard: resolvedPath,
    episode: episodeName,
    title: episodeTitle,
    masterVideo: masterOutput,
    artifactHash,
    duration: masterDuration,
    renders: renderResults,
    qc: qcReport,
    uploads: uploadResults,
    staged: stagedBundle,
    stageOnly: Boolean(effectiveStageOnly),
    paidCallsUsed: activePaidCallBudget ? activePaidCallBudget.used : 0,
    maxPaidCalls: activePaidCallBudget ? activePaidCallBudget.limit : null,
    publicationSuccess: (noUpload || effectiveStageOnly) ? true : publicationSuccess,
    productionOnly: Boolean(noUpload && !effectiveStageOnly),
    completedAt: new Date().toISOString()
  };

    if (publicationSuccess) {
      console.log(`\n🎉 HOÀN THÀNH TẬP: ${episodeTitle}`);
    } else {
      console.warn(`\n⚠️ HOÀN THÀNH BẢN DỰNG NHƯNG CHƯA XUẤT BẢN THÀNH CÔNG ĐẦY ĐỦ: ${episodeTitle}`);
    }
    return report;
  }, lockOpts);
}

/**
 * Run continuous production loop over a list of storyboards.
 *
 * @param {string[]} [storyboardPaths=[]] - Array of storyboard paths or empty to discover all
 * @param {object} [options={}]
 * @param {boolean} [options.draft=false] - Draft/private visibility
 * @param {boolean} [options.noUpload=false] - Skip uploads
 * @param {boolean} [options.stageOnly=false] - Export ready_to_publish bundles without publishing
 * @param {string} [options.resolution='1080p'] - '1080p' or '720p'
 * @param {number|null} [options.delayMs=null] - Explicit fixed inter-episode delay override (defaults to bounded random Flow jitter)
 * @param {boolean} [options.stopOnQuota=true] - Stop loop if quota exhausted
 * @returns {Promise<object>} Summary report of the batch run
 */
async function runLoop(storyboardPaths = [], options = {}) {
  const {
    draft = false,
    visibility = null,
    noUpload = false,
    stageOnly = false,
    explicitPlatform: explicitPlatformOpt = undefined,
    thumbnailPath = null,
    resolution = null,
    targetPlatform = 'both',
    skipBridge = false,
    skipRender = false,
    skipVoice = false,
    skipQc = false,
    force = false,
    allowPartial = false,
    channel = null,
    audioMix = null,
    provider = null,
    model = null,
    imageModel = null,
    maxPaidCalls = undefined,
    paidCallBudget = null,
    writeBackDurations = false,
    lockDir = null,
    delayMs = null,
    jitterMinMs = undefined,
    jitterMaxMs = undefined,
    rng = undefined,
    sleepFn = undefined,
    env = process.env,
    circuitBreaker = null,
    stopOnQuota = true
  } = options;

  const activePaidCallBudget = paidCallBudget instanceof providers.PaidCallBudget
    ? paidCallBudget
    : (() => {
      const lim = providers.resolveMaxPaidCalls({ maxPaidCalls }, env);
      return lim !== null ? providers.createPaidCallBudget(lim) : null;
    })();

  const explicitPlatform = explicitPlatformOpt !== undefined
    ? Boolean(explicitPlatformOpt)
    : (options.targetPlatform !== undefined && options.targetPlatform !== null);

  let queue = Array.isArray(storyboardPaths) ? [...storyboardPaths] : [];

  if (queue.length === 0) {
    queue = discoverStoryboards();
  }

  if (queue.length === 0) {
    console.log('[!] Không tìm thấy storyboard nào trong hàng đợi.');
    return { success: false, total: 0, completed: [], failed: [] };
  }

  const activeCircuitBreaker = circuitBreaker || new flow.FlowCircuitBreaker({ env });
  const effectiveSleep = typeof sleepFn === 'function'
    ? sleepFn
    : ((ms) => new Promise(r => setTimeout(r, ms)));

  const paceBetweenEpisodes = async () => {
    if (delayMs !== null && delayMs !== undefined) {
      if (delayMs > 0) {
        console.log(`\n⏳ Tạm nghỉ ${(delayMs / 1000).toFixed(1)}s trước khi xử lý tập tiếp theo...\n`);
        await effectiveSleep(delayMs);
      }
      return;
    }
    const waitMs = config.computeFlowJitterMs({
      minMs: jitterMinMs,
      maxMs: jitterMaxMs,
      env,
      rng
    });
    if (waitMs > 0) {
      console.log(`\n⏳ [Loop Pacing] Tạm nghỉ ngẫu nhiên ${(waitMs / 1000).toFixed(2)}s trước khi xử lý tập tiếp theo...\n`);
      await effectiveSleep(waitMs);
    }
  };

  console.log(`\n============================================================`);
  console.log(`🔄 VIDEOGEN PRODUCTION LOOP: BẮT ĐẦU VÒNG LẶP SẢN XUẤT`);
  console.log(`   Tổng số tập trong hàng đợi: ${queue.length}`);
  console.log(`   Độ phân giải: ${(resolution || 'AUTO').toUpperCase()} | Visibility: ${visibility || (draft ? 'PRIVATE' : 'METADATA')} | Mode: ${stageOnly ? 'STAGE-ONLY' : (noUpload ? 'NO-UPLOAD' : 'UPLOAD')}`);
  console.log(`============================================================`);

  const completed = [];
  const failed = [];

  for (let idx = 0; idx < queue.length; idx++) {
    const sbItem = queue[idx];
    console.log(`\n------------------------------------------------------------`);
    console.log(`[${idx + 1}/${queue.length}] Tiến trình sản xuất: ${sbItem}`);
    console.log(`------------------------------------------------------------`);

    try {
      const res = await runPipelineForStoryboard(sbItem, {
        draft,
        visibility,
        noUpload,
        stageOnly,
        explicitPlatform,
        thumbnailPath,
        resolution,
        targetPlatform,
        skipBridge,
        skipRender,
        skipVoice,
        skipQc,
        force,
        allowPartial,
        channel,
        audioMix,
        provider,
        model,
        imageModel,
        paidCallBudget: activePaidCallBudget,
        writeBackDurations,
        lockDir,
        circuitBreaker: activeCircuitBreaker,
        jitterMinMs,
        jitterMaxMs,
        rng,
        sleepFn,
        env
      });

      if (res.publicationSuccess) {
        completed.push(res);
      } else {
        console.error(`\n[!] TẬP CHƯA XUẤT BẢN THÀNH CÔNG ĐẦY ĐỦ: ${sbItem}. Một hoặc nhiều nền tảng upload bị lỗi.`);
        failed.push({ storyboard: sbItem, error: 'Upload unverified or failed on one or more platforms', report: res });
      }

      if (idx < queue.length - 1) {
        await paceBetweenEpisodes();
      }
    } catch (err) {
      if (flow.isCircuitBreakerError(err)) {
        console.error(`\n🛑 [CIRCUIT BREAKER TRIPPED] Dừng ngay toàn bộ vòng lặp tại ${sbItem} (${err.reason}): ${err.message}`);
        throw err;
      }

      if (providers.isMaxPaidCallsError(err)) {
        console.error(`\n🛑 [PAID CALL BUDGET EXCEEDED] Dừng ngay toàn bộ vòng lặp tại ${sbItem}: ${err.message}`);
        throw err;
      }

      if (tts.isTtsMissingDepError(err) && typeof err.toJSON === 'function') {
        const details = err.toJSON();
        console.error(`\n❌ LỖI TRONG QUY TRÌNH TẠI ${sbItem}: TTS MISSING DEPENDENCY:`, JSON.stringify(details));
        failed.push({ storyboard: sbItem, error: err.message, errorDetails: details });
      } else {
        console.error(`\n❌ LỖI TRONG QUY TRÌNH TẠI ${sbItem}: ${err.message}`);
        failed.push({ storyboard: sbItem, error: err.message });
      }

      const hitQuota = stopOnQuota && isQuotaError(err);

      if (hitQuota) {
        console.error(`🛑 PHÁT HIỆN HẾT HẠN NGẠCH! Dừng vòng lặp tự động để bảo vệ tài khoản.`);
        break;
      }
      console.error(`Bỏ qua tập này và tiếp tục tập kế tiếp trong hàng đợi...`);
      if (idx < queue.length - 1) {
        await paceBetweenEpisodes();
      }
    }
  }

  console.log(`\n============================================================`);
  console.log(`🏁 KẾT THÚC VÒNG LẶP SẢN XUẤT VIDEOGEN LOOP`);
  console.log(`   Xuất bản hoàn tất: ${completed.length}/${queue.length}`);
  console.log(`   Thất bại / Chưa hoàn tất: ${failed.length}/${queue.length}`);
  console.log(`============================================================\n`);

  return {
    success: failed.length === 0,
    total: queue.length,
    completed,
    failed
  };
}

module.exports = {
  getPublicationManifestPath,
  loadPublicationManifest,
  recordPublication,
  isAlreadyPublished,
  isQuotaError,
  resolveStoryboard,
  discoverStoryboards,
  runPipelineForStoryboard,
  runLoop
};

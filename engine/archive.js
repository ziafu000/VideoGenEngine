const fs = require('fs');
const path = require('path');
const config = require('./config');

const PROTECTED_WORKSPACE_ENTRIES = new Set(['.gitkeep', '.locks']);
const RENDER_ARCHIVE_EXTENSIONS = new Set(['.mp4', '.png', '.jpg', '.jpeg', '.webp', '.hash']);
const AUDIO_ARCHIVE_EXTENSIONS = new Set(['.mp3', '.wav', '.hash']);
const AUDIO_ARCHIVE_EXTRA_FILES = new Set(['clause_timings.json']);
const SUBTITLE_FILENAMES = ['subtitles.ass', 'subtitles.srt'];

function entryExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isRealDirectory(dirPath) {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isSafeContainedFile(rootDir, filePath) {
  if (!rootDir || !filePath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  if (resolvedFile === resolvedRoot) return false;
  if (!config.isPathContained(resolvedRoot, resolvedFile)) return false;
  try {
    fs.lstatSync(resolvedFile);
    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedFile);
    if (realTarget === realRoot) return false;
    if (!config.isPathContained(realRoot, realTarget)) return false;
  } catch {
    return false;
  }
  return true;
}

function resolveContainedEpisodeDir(rootDir, candidateDir, label) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidateDir);
  if (!config.isPathContained(resolvedRoot, resolvedCandidate) || resolvedCandidate === resolvedRoot) {
    throw new Error(`Unsafe ${label} source directory outside allowed root: ${resolvedCandidate}`);
  }
  let lst;
  try {
    lst = fs.lstatSync(resolvedCandidate);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`Unsafe symlinked ${label} source directory: ${resolvedCandidate}`);
  }
  if (!lst.isDirectory()) return null;
  const realRoot = fs.realpathSync(resolvedRoot);
  const realCandidate = fs.realpathSync(resolvedCandidate);
  if (realCandidate === realRoot || !config.isPathContained(realRoot, realCandidate)) {
    throw new Error(`Unsafe ${label} source directory outside allowed root: ${resolvedCandidate}`);
  }
  return resolvedCandidate;
}

function copyAndVerifyFile(srcPath, destPath, allowedSrcRoot, allowedDestRoot) {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);
  if (allowedSrcRoot && !isSafeContainedFile(allowedSrcRoot, resolvedSrc)) {
    throw new Error(`Unsafe archive source path outside allowed directory: ${resolvedSrc}`);
  }
  if (allowedDestRoot && !config.isPathContained(path.resolve(allowedDestRoot), resolvedDest)) {
    throw new Error(`Unsafe archive destination path outside allowed directory: ${resolvedDest}`);
  }

  const srcStat = fs.statSync(resolvedSrc);
  if (!srcStat.isFile()) {
    throw new Error(`Archive source is not a regular file: ${resolvedSrc}`);
  }

  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  fs.copyFileSync(resolvedSrc, resolvedDest);

  if (!fs.existsSync(resolvedDest)) {
    throw new Error(`Archive verification failed (missing destination): ${resolvedDest}`);
  }
  const destStat = fs.statSync(resolvedDest);
  if (!destStat.isFile() || destStat.size !== srcStat.size) {
    throw new Error(
      `Archive verification failed (size mismatch for ${path.basename(resolvedSrc)}: expected ${srcStat.size}, got ${destStat.size})`
    );
  }
  return { src: resolvedSrc, dest: resolvedDest, size: destStat.size };
}

function cleanDirectory(dirPath, options = {}) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const resolvedDir = path.resolve(dirPath);
  const preserve = new Set(PROTECTED_WORKSPACE_ENTRIES);
  if (options && Array.isArray(options.preserveNames)) {
    for (const name of options.preserveNames) {
      if (name) preserve.add(String(name));
    }
  }

  const items = fs.readdirSync(resolvedDir);
  for (const it of items) {
    if (preserve.has(it)) continue;
    const p = path.resolve(resolvedDir, it);
    if (!config.isPathContained(resolvedDir, p) || p === resolvedDir) {
      console.warn(`[!] Skipping unsafe cleanup path outside ${resolvedDir}: ${p}`);
      continue;
    }
    try {
      const lst = fs.lstatSync(p);
      if (lst.isSymbolicLink()) {
        fs.unlinkSync(p);
      } else if (lst.isDirectory()) {
        fs.rmSync(p, { recursive: true, force: true });
      } else {
        fs.unlinkSync(p);
      }
    } catch (e) {
      console.warn(`[!] Could not delete ${p}:`, e.message);
    }
  }
}

function resolveEpisodeScope({
  storyboard = null,
  storyboardPath = null,
  episodeName: explicitEpisodeName = null,
  rendersRoot = config.RENDERS_DIR,
  audioRoot = config.AUDIO_DIR
} = {}) {
  const sb = storyboard && typeof storyboard === 'object' ? storyboard : null;
  const baseName = storyboardPath ? path.basename(storyboardPath, '.json') : '';
  const safeBaseName = baseName ? config.sanitizeIdentifier(baseName, '') : '';
  const rawEpisodeName =
    explicitEpisodeName ||
    (sb && sb.series_id) ||
    (sb && sb.project && sb.project.id ? sb.project.id : '') ||
    (sb && sb.project_name) ||
    baseName ||
    '';
  const episodeName = rawEpisodeName ? config.sanitizeIdentifier(String(rawEpisodeName), '') : '';

  const resolvedRendersRoot = path.resolve(rendersRoot);
  const resolvedAudioRoot = path.resolve(audioRoot);

  let epRenderDir = null;
  if (episodeName && !PROTECTED_WORKSPACE_ENTRIES.has(episodeName)) {
    const candidate = path.resolve(resolvedRendersRoot, episodeName);
    if (config.isPathContained(resolvedRendersRoot, candidate) && candidate !== resolvedRendersRoot) {
      epRenderDir = candidate;
    }
  }

  let epAudioDir = null;
  if (episodeName && !PROTECTED_WORKSPACE_ENTRIES.has(episodeName)) {
    const primaryAudio = path.resolve(resolvedAudioRoot, episodeName);
    if (config.isPathContained(resolvedAudioRoot, primaryAudio) && primaryAudio !== resolvedAudioRoot) {
      epAudioDir = primaryAudio;
    }
  }
  if ((!epAudioDir || !entryExists(epAudioDir)) && safeBaseName && !PROTECTED_WORKSPACE_ENTRIES.has(safeBaseName)) {
    const fallbackAudio = path.resolve(resolvedAudioRoot, safeBaseName);
    if (config.isPathContained(resolvedAudioRoot, fallbackAudio) && fallbackAudio !== resolvedAudioRoot && entryExists(fallbackAudio)) {
      epAudioDir = fallbackAudio;
    }
  }

  const shotIds = new Set();
  if (sb && Array.isArray(sb.shots)) {
    for (let i = 0; i < sb.shots.length; i++) {
      const rawId = (sb.shots[i] && sb.shots[i].id) || `shot_${String(i + 1).padStart(2, '0')}`;
      const safeId = config.sanitizeIdentifier(String(rawId), '');
      if (safeId) shotIds.add(safeId);
    }
  }

  return {
    episodeName,
    safeBaseName,
    epRenderDir,
    epAudioDir,
    shotIds
  };
}

function matchesLegacyRenderFile(fileName, shotIds) {
  if (!shotIds || shotIds.size === 0) return false;
  const ext = path.extname(fileName).toLowerCase();
  if (!RENDER_ARCHIVE_EXTENSIONS.has(ext)) return false;
  const stem = fileName.startsWith('.') && ext === '.hash'
    ? fileName.slice(1, -ext.length)
    : fileName.slice(0, -ext.length);
  return shotIds.has(stem);
}

function matchesLegacyAudioFile(fileName, shotIds) {
  if (!shotIds || shotIds.size === 0) return false;
  const ext = path.extname(fileName).toLowerCase();
  if (!AUDIO_ARCHIVE_EXTENSIONS.has(ext)) return false;
  const rawStem = fileName.startsWith('.') && ext === '.hash'
    ? fileName.slice(1, -ext.length)
    : fileName.slice(0, -ext.length);
  const normalizedStem = rawStem.startsWith('voice_') ? rawStem.slice('voice_'.length) : rawStem;
  return shotIds.has(rawStem) || shotIds.has(normalizedStem);
}

async function archiveProject({
  storyboardPath,
  storyboard = null,
  episodeName: explicitEpisodeName = null,
  masterVideoPath = null,
  videoClipsDir = null,
  audioDir = null,
  assSubtitlePath = null,
  cleanAll = false,
  rendersRoot = config.RENDERS_DIR,
  audioRoot = config.AUDIO_DIR,
  outputRoot = config.OUTPUT_DIR,
  destOriginal = config.DEST_ORIGINAL,
  destFinal = config.DEST_FINAL
} = {}) {
  console.log(`\n============================================================`);
  console.log(`        VIDEOGEN: ARCHIVE MATERIALS & WORKSPACE CLEANUP     `);
  console.log(`============================================================`);

  if (!destOriginal || !destFinal || !fs.existsSync(destOriginal) || !fs.existsSync(destFinal)) {
    console.warn('[!] Warning: Configured archive directories (DEST_ORIGINAL / DEST_FINAL) do not exist. Skipping archive.');
    return false;
  }

  let sb = storyboard && typeof storyboard === 'object' ? storyboard : null;
  if (!sb && storyboardPath && fs.existsSync(storyboardPath)) {
    try {
      sb = JSON.parse(fs.readFileSync(storyboardPath, 'utf8'));
    } catch {}
  }

  const title =
    (sb && sb.project && sb.project.title) ||
    (sb && sb.series && `${sb.series} - ${sb.episode_title || ''}`.trim()) ||
    (sb && sb.title) ||
    (sb && sb.project_name) ||
    (sb && sb.series_id) ||
    (storyboardPath ? path.basename(storyboardPath, '.json') : null) ||
    'video_project';

  const safeName = config.sanitizeIdentifier(String(title).replace(/\s+/g, '_'), 'video_project');
  const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

  const resolvedDestOriginal = path.resolve(destOriginal);
  const resolvedDestFinal = path.resolve(destFinal);
  const resolvedRendersRoot = path.resolve(rendersRoot);
  const resolvedAudioRoot = path.resolve(audioRoot);
  const resolvedOutputRoot = path.resolve(outputRoot);

  const archiveMatDir = path.resolve(resolvedDestOriginal, `${safeName}_materials_${timestamp}`);
  if (!config.isPathContained(resolvedDestOriginal, archiveMatDir)) {
    throw new Error(`Unsafe archive destination path outside DEST_ORIGINAL: ${archiveMatDir}`);
  }
  fs.mkdirSync(archiveMatDir, { recursive: true });

  const scope = resolveEpisodeScope({
    storyboard: sb,
    storyboardPath,
    episodeName: explicitEpisodeName,
    rendersRoot: resolvedRendersRoot,
    audioRoot: resolvedAudioRoot
  });

  console.log(`[-] Target episode scope: ${scope.episodeName || '(legacy top-level)'}`);
  console.log(`[-] Raw materials archive directory: ${archiveMatDir}`);

  // Determine episode-scoped render source directory (prefer renders/<episode>/ over legacy top-level)
  let renderSrcDir = null;
  let renderScopeMode = 'none';
  if (videoClipsDir && path.resolve(videoClipsDir) !== resolvedRendersRoot) {
    const resolvedExplicit = resolveContainedEpisodeDir(resolvedRendersRoot, videoClipsDir, 'render');
    if (resolvedExplicit) {
      renderSrcDir = resolvedExplicit;
      renderScopeMode = 'episode_dir';
    }
  } else {
    const resolvedEpRender = scope.epRenderDir
      ? resolveContainedEpisodeDir(resolvedRendersRoot, scope.epRenderDir, 'render')
      : null;
    if (resolvedEpRender) {
      renderSrcDir = resolvedEpRender;
      renderScopeMode = 'episode_dir';
    } else if (isRealDirectory(resolvedRendersRoot)) {
      renderSrcDir = resolvedRendersRoot;
      renderScopeMode = 'legacy_top_level';
    }
  }

  // Determine episode-scoped audio source directory (prefer audio/<episode>/ over legacy top-level)
  let audioSrcDir = null;
  let audioScopeMode = 'none';
  if (audioDir && path.resolve(audioDir) !== resolvedAudioRoot) {
    const resolvedExplicit = resolveContainedEpisodeDir(resolvedAudioRoot, audioDir, 'audio');
    if (resolvedExplicit) {
      audioSrcDir = resolvedExplicit;
      audioScopeMode = 'episode_dir';
    }
  } else {
    const resolvedEpAudio = scope.epAudioDir
      ? resolveContainedEpisodeDir(resolvedAudioRoot, scope.epAudioDir, 'audio')
      : null;
    if (resolvedEpAudio) {
      audioSrcDir = resolvedEpAudio;
      audioScopeMode = 'episode_dir';
    } else if (isRealDirectory(resolvedAudioRoot)) {
      audioSrcDir = resolvedAudioRoot;
      audioScopeMode = 'legacy_top_level';
    }
  }

  const archivedLegacyRenderFiles = [];
  const archivedLegacyAudioFiles = [];
  const archivedSubtitles = new Set();

  // 1. Copy episode render materials (.mp4, .png, .jpg, .jpeg, .webp, .hash)
  if (renderSrcDir) {
    const entries = fs.readdirSync(renderSrcDir);
    const legacySharedSubtitles = [];
    let renderCount = 0;
    for (const f of entries) {
      if (PROTECTED_WORKSPACE_ENTRIES.has(f)) continue;
      const fullSrc = path.resolve(renderSrcDir, f);
      let st;
      try {
        st = fs.lstatSync(fullSrc);
      } catch {
        continue;
      }
      if (!st.isFile() && !st.isSymbolicLink()) continue;

      const ext = path.extname(f).toLowerCase();
      const isSubtitle = SUBTITLE_FILENAMES.includes(f);
      if (isSubtitle) {
        if (renderScopeMode === 'episode_dir') {
          copyAndVerifyFile(fullSrc, path.resolve(archiveMatDir, f), resolvedRendersRoot, archiveMatDir);
          archivedSubtitles.add(f);
        } else {
          legacySharedSubtitles.push({ name: f, fullSrc });
        }
        continue;
      }

      if (renderScopeMode === 'episode_dir') {
        if (!RENDER_ARCHIVE_EXTENSIONS.has(ext)) continue;
      } else {
        if (!matchesLegacyRenderFile(f, scope.shotIds)) continue;
      }

      copyAndVerifyFile(fullSrc, path.resolve(archiveMatDir, f), resolvedRendersRoot, archiveMatDir);
      renderCount++;
      if (renderScopeMode === 'legacy_top_level') archivedLegacyRenderFiles.push(fullSrc);
    }
    if (renderScopeMode === 'legacy_top_level' && renderCount > 0) {
      for (const { name, fullSrc } of legacySharedSubtitles) {
        copyAndVerifyFile(fullSrc, path.resolve(archiveMatDir, name), resolvedRendersRoot, archiveMatDir);
        archivedSubtitles.add(name);
      }
    }
    console.log(`  [✓] Archived ${renderCount} render material file(s) from ${renderSrcDir}`);
  }

  // 2. Copy episode audio files (.mp3, .wav, .hash, clause_timings.json)
  if (audioSrcDir) {
    const destAudio = path.resolve(archiveMatDir, 'audio');
    const entries = fs.readdirSync(audioSrcDir);
    const legacySharedAudioExtras = [];
    let audioCount = 0;
    for (const f of entries) {
      if (PROTECTED_WORKSPACE_ENTRIES.has(f)) continue;
      const fullSrc = path.resolve(audioSrcDir, f);
      let st;
      try {
        st = fs.lstatSync(fullSrc);
      } catch {
        continue;
      }
      if (!st.isFile() && !st.isSymbolicLink()) continue;

      const ext = path.extname(f).toLowerCase();
      if (audioScopeMode === 'episode_dir') {
        if (!AUDIO_ARCHIVE_EXTENSIONS.has(ext) && !AUDIO_ARCHIVE_EXTRA_FILES.has(f)) continue;
      } else {
        if (AUDIO_ARCHIVE_EXTRA_FILES.has(f)) {
          legacySharedAudioExtras.push({ name: f, fullSrc });
          continue;
        }
        if (!matchesLegacyAudioFile(f, scope.shotIds)) continue;
      }

      copyAndVerifyFile(fullSrc, path.resolve(destAudio, f), resolvedAudioRoot, archiveMatDir);
      audioCount++;
      if (audioScopeMode === 'legacy_top_level') archivedLegacyAudioFiles.push(fullSrc);
    }
    if (audioScopeMode === 'legacy_top_level' && audioCount > 0) {
      for (const { name, fullSrc } of legacySharedAudioExtras) {
        copyAndVerifyFile(fullSrc, path.resolve(destAudio, name), resolvedAudioRoot, archiveMatDir);
      }
    }
    console.log(`  [✓] Archived ${audioCount} audio file(s) from ${audioSrcDir}`);
  }

  // 3. Copy explicit ASS subtitle (if not already copied from episode render dir) & Storyboard backup
  if (assSubtitlePath && fs.existsSync(assSubtitlePath)) {
    const baseSub = path.basename(assSubtitlePath);
    if (!archivedSubtitles.has(baseSub)) {
      const resolvedSub = path.resolve(assSubtitlePath);
      if (!config.isPathContained(resolvedRendersRoot, resolvedSub)) {
        throw new Error(`Unsafe subtitle source path outside RENDERS_DIR: ${resolvedSub}`);
      }
      copyAndVerifyFile(resolvedSub, path.resolve(archiveMatDir, baseSub), resolvedRendersRoot, archiveMatDir);
      archivedSubtitles.add(baseSub);
      console.log(`  [✓] Archived subtitle file (${baseSub})`);
    }
  } else if (archivedSubtitles.size > 0) {
    console.log(`  [✓] Archived episode subtitle file(s): ${Array.from(archivedSubtitles).join(', ')}`);
  }

  if (storyboardPath && fs.existsSync(storyboardPath)) {
    const resolvedSb = path.resolve(storyboardPath);
    copyAndVerifyFile(resolvedSb, path.resolve(archiveMatDir, 'storyboard_backup.json'), path.dirname(resolvedSb), archiveMatDir);
    console.log(`  [✓] Archived storyboard_backup.json`);
  }

  // 4. Copy & verify Master Final Video to DEST_FINAL
  let masterArchived = false;
  if (masterVideoPath && fs.existsSync(masterVideoPath)) {
    const resolvedMaster = path.resolve(masterVideoPath);
    const destMasterTimestamped = path.resolve(resolvedDestFinal, `${safeName}_${timestamp}.mp4`);
    const destMasterPrimary = path.resolve(resolvedDestFinal, `${safeName}.mp4`);
    if (!config.isPathContained(resolvedDestFinal, destMasterTimestamped) || !config.isPathContained(resolvedDestFinal, destMasterPrimary)) {
      throw new Error(`Unsafe master archive destination outside DEST_FINAL`);
    }

    copyAndVerifyFile(resolvedMaster, destMasterTimestamped, path.dirname(resolvedMaster), resolvedDestFinal);
    copyAndVerifyFile(resolvedMaster, destMasterPrimary, path.dirname(resolvedMaster), resolvedDestFinal);
    masterArchived = true;

    console.log(`[✓] Archived final master video to DEST_FINAL:`);
    console.log(`  -> ${destMasterPrimary}`);
  }

  // 5. Cleanup (only reached after all copies succeeded & verified)
  if (cleanAll) {
    console.log(`[-] --clean-all enabled: cleaning workspace directories (preserving .gitkeep and .locks/)...`);
    cleanDirectory(resolvedRendersRoot);
    cleanDirectory(resolvedAudioRoot);
    cleanDirectory(resolvedOutputRoot);
  } else {
    console.log(`[-] Cleaning archived episode ephemeral files (preserving sibling episodes, .locks/, and ready_to_publish/)...`);

    if (renderScopeMode === 'episode_dir' && renderSrcDir) {
      if (
        config.isPathContained(resolvedRendersRoot, renderSrcDir) &&
        renderSrcDir !== resolvedRendersRoot &&
        !PROTECTED_WORKSPACE_ENTRIES.has(path.basename(renderSrcDir)) &&
        !fs.lstatSync(renderSrcDir).isSymbolicLink()
      ) {
        fs.rmSync(renderSrcDir, { recursive: true, force: true });
      }
    } else if (renderScopeMode === 'legacy_top_level') {
      for (const f of archivedLegacyRenderFiles) {
        if (isSafeContainedFile(resolvedRendersRoot, f)) {
          try { fs.unlinkSync(f); } catch {}
        }
      }
    }

    if (audioScopeMode === 'episode_dir' && audioSrcDir) {
      if (
        config.isPathContained(resolvedAudioRoot, audioSrcDir) &&
        audioSrcDir !== resolvedAudioRoot &&
        !PROTECTED_WORKSPACE_ENTRIES.has(path.basename(audioSrcDir)) &&
        !fs.lstatSync(audioSrcDir).isSymbolicLink()
      ) {
        fs.rmSync(audioSrcDir, { recursive: true, force: true });
      }
    } else if (audioScopeMode === 'legacy_top_level') {
      for (const f of archivedLegacyAudioFiles) {
        if (isSafeContainedFile(resolvedAudioRoot, f)) {
          try { fs.unlinkSync(f); } catch {}
        }
      }
    }

    if (masterArchived && masterVideoPath) {
      const resolvedMaster = path.resolve(masterVideoPath);
      const readyToPublishDir = path.resolve(resolvedOutputRoot, 'ready_to_publish');
      const isInsideReadyToPublish =
        resolvedMaster === readyToPublishDir || config.isPathContained(readyToPublishDir, resolvedMaster);
      if (!isInsideReadyToPublish && isSafeContainedFile(resolvedOutputRoot, resolvedMaster)) {
        try { fs.unlinkSync(resolvedMaster); } catch {}
      }
    }
  }

  console.log(`✓ Archive and workspace cleanup complete.`);
  console.log(`============================================================\n`);
  return true;
}

module.exports = {
  PROTECTED_WORKSPACE_ENTRIES,
  resolveEpisodeScope,
  archiveProject,
  cleanDirectory
};

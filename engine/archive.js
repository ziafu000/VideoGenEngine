const fs = require('fs');
const path = require('path');
const config = require('./config');

function cleanDirectory(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const items = fs.readdirSync(dirPath);
  for (const it of items) {
    if (it === '.gitkeep') continue;
    const p = path.join(dirPath, it);
    try {
      if (fs.statSync(p).isDirectory()) {
        fs.rmSync(p, { recursive: true, force: true });
      } else {
        fs.unlinkSync(p);
      }
    } catch (e) {
      console.warn(`[!] Could not delete ${p}:`, e.message);
    }
  }
}

async function archiveProject({
  storyboardPath,
  masterVideoPath,
  videoClipsDir,
  audioDir,
  assSubtitlePath
}) {
  console.log(`\n============================================================`);
  console.log(`        VIDEOGEN: ARCHIVE MATERIALS & WORKSPACE CLEANUP     `);
  console.log(`============================================================`);

  if (!config.DEST_ORIGINAL || !config.DEST_FINAL || !fs.existsSync(config.DEST_ORIGINAL) || !fs.existsSync(config.DEST_FINAL)) {
    console.warn('[!] Warning: Configured archive directories (DEST_ORIGINAL / DEST_FINAL) do not exist. Skipping archive.');
    return false;
  }

  let title = 'video_project';
  if (storyboardPath && fs.existsSync(storyboardPath)) {
    try {
      const sb = JSON.parse(fs.readFileSync(storyboardPath, 'utf8'));
      title = (sb.project && sb.project.title) || (sb.series && sb.series + ' - ' + sb.episode_title) || sb.title || sb.project_name || 'video_project';
    } catch {}
  }

  const safeName = config.sanitizeIdentifier(String(title).replace(/\s+/g, '_'), 'video_project');
  const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);

  const archiveMatDir = path.resolve(config.DEST_ORIGINAL, `${safeName}_materials_${timestamp}`);
  if (!config.isPathContained(config.DEST_ORIGINAL, archiveMatDir)) {
    throw new Error(`Unsafe archive destination path outside DEST_ORIGINAL: ${archiveMatDir}`);
  }
  fs.mkdirSync(archiveMatDir, { recursive: true });

  console.log(`[-] Raw materials archive directory: ${archiveMatDir}`);

  // 1. Copy raw video clips
  if (videoClipsDir && fs.existsSync(videoClipsDir)) {
    const vFiles = fs.readdirSync(videoClipsDir).filter(f => f.endsWith('.mp4'));
    for (const f of vFiles) {
      fs.copyFileSync(path.join(videoClipsDir, f), path.join(archiveMatDir, f));
    }
    console.log(`  [✓] Archived ${vFiles.length} raw video clip(s)`);
  }

  // 2. Copy audio files
  if (audioDir && fs.existsSync(audioDir)) {
    const destAudio = path.join(archiveMatDir, 'audio');
    fs.mkdirSync(destAudio, { recursive: true });
    const aFiles = fs.readdirSync(audioDir).filter(f => f.endsWith('.mp3') || f.endsWith('.wav'));
    for (const f of aFiles) {
      fs.copyFileSync(path.join(audioDir, f), path.join(destAudio, f));
    }
    console.log(`  [✓] Archived ${aFiles.length} audio file(s)`);
  }

  // 3. Copy ASS subtitle & Storyboard
  if (assSubtitlePath && fs.existsSync(assSubtitlePath)) {
    fs.copyFileSync(assSubtitlePath, path.join(archiveMatDir, path.basename(assSubtitlePath)));
    console.log(`  [✓] Archived ASS subtitle file`);
  }

  if (storyboardPath && fs.existsSync(storyboardPath)) {
    fs.copyFileSync(storyboardPath, path.join(archiveMatDir, 'storyboard_backup.json'));
    console.log(`  [✓] Archived storyboard_backup.json`);
  }

  // 4. Copy Master Final Video to DEST_FINAL
  if (masterVideoPath && fs.existsSync(masterVideoPath)) {
    const destMasterTimestamped = path.resolve(config.DEST_FINAL, `${safeName}_${timestamp}.mp4`);
    const destMasterPrimary = path.resolve(config.DEST_FINAL, `${safeName}.mp4`);
    if (!config.isPathContained(config.DEST_FINAL, destMasterTimestamped) || !config.isPathContained(config.DEST_FINAL, destMasterPrimary)) {
      throw new Error(`Unsafe master archive destination outside DEST_FINAL`);
    }

    fs.copyFileSync(masterVideoPath, destMasterTimestamped);
    fs.copyFileSync(masterVideoPath, destMasterPrimary);

    console.log(`[✓] Archived final master video to DEST_FINAL:`);
    console.log(`  -> ${destMasterPrimary}`);
  }

  // 5. Clean up repo working directories (keep only .gitkeep)
  console.log(`[-] Cleaning ephemeral workspace directories (renders/, audio/, output/)...`);
  cleanDirectory(config.RENDERS_DIR);
  cleanDirectory(config.AUDIO_DIR);
  cleanDirectory(config.OUTPUT_DIR);

  console.log(`✓ Archive and workspace cleanup complete.`);
  console.log(`============================================================\n`);
  return true;
}

module.exports = {
  archiveProject,
  cleanDirectory
};

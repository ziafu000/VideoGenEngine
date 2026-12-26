'use strict';

/**
 * engine/tts_providers/f5.js: F5-TTS (MIT) Local Zero-Shot Voice Cloning Adapter.
 *
 * Offline CUDA/CPU zero-shot voice cloning adapter with SHA-256 content-hash caching,
 * single-load batch synthesis with per-shot fallback, studio EQ, trailing silence trim,
 * and structured missing-dependency error reporting.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const DEFAULT_F5_REF_AUDIO = path.join(config.ASSETS_DIR, 'voices', 'reference_voice.wav');
const DEFAULT_F5_REF_TEXT = 'The quick brown fox jumps over the lazy dog.';

const METADATA = Object.freeze({
  id: 'f5-tts',
  aliases: ['f5', 'f5tts'],
  name: 'F5-TTS (Zero-Shot Clone)',
  mode: 'local-gpu',
  hardware: 'CUDA >=6 GB VRAM (CPU slower)',
  languages: ['en', 'zh'],
  license: 'MIT',
  recommended: 'secondary_en_clone',
  implemented: true,
  requiresBridge: false,
  import_name: 'f5_tts',
  alt_import_names: [],
  missing_package: 'f5-tts',
  python_env_key: 'F5_PYTHON',
  requirements_file: 'requirements/f5-tts.txt',
  default_model: 'F5TTS_v1_Base',
  default_backend: 'auto',
  capabilities: {
    tts: true,
    voice_cloning: true,
    paralinguistic_tags: false,
    batch: true,
    onnx_cpu: false
  },
  setup_hint: 'Opt-in: pip install -r requirements/f5-tts.txt; set F5_PYTHON, F5_REF_AUDIO, F5_REF_TEXT.',
  fix_command: 'pip install -r requirements/f5-tts.txt',
  fallback_suggestion: '--tts chatterbox, --tts vieneu, or --tts none (silent-cinema, zero Python deps)'
});

async function generateAllVoicesF5(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const shots = (storyboardData && storyboardData.shots) || [];
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'episode_01');

  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};
  const defaultSpeed = parseFloat((env && env.F5_SPEED) || '0.90');
  const speed = voiceConfig.speed || settings.speed || defaultSpeed;
  const rawRef = voiceConfig.ref_audio || settings.ref_audio || (env && env.F5_REF_AUDIO) || DEFAULT_F5_REF_AUDIO;
  const refAudio = helpers.resolveSafeRefAudio(rawRef, (options && options.projectDir) || config.PROJECT_DIR, 'F5-TTS');
  const refText = voiceConfig.ref_text || (env && env.F5_REF_TEXT) || DEFAULT_F5_REF_TEXT;
  const studioEq = voiceConfig.studio_eq !== false;
  const model = String(settings.model || voiceConfig.model || 'F5TTS_v1_Base').trim() || 'F5TTS_v1_Base';
  const backend = String(settings.backend || voiceConfig.backend || 'auto').trim().toLowerCase() || 'auto';
  const refAudioFingerprint = helpers.computeRefAudioFingerprint(refAudio);
  const force = Boolean(options && options.force);
  const hasCustomExec = Boolean(options && typeof options.execFn === 'function');
  const execFn = hasCustomExec ? options.execFn : lifecycle.runExecFileSync;

  console.log(`\n=== BẮT ĐẦU TỔNG HỢP VOICE F5-TTS (LOCAL ZERO-SHOT ENGLISH): ${episodeName.toUpperCase()} ===`);
  console.log(`Speed: ${speed}x | Ref Audio: ${path.basename(refAudio)} | Thư mục đích: ${outDir}`);

  const pythonBin = (options && options.pythonBin) || config.resolveTtsPython('f5-tts', { env });
  const runnerScript = path.join(__dirname, '..', 'f5_engine.py');

  const pendingItems = [];
  let spokenCount = 0;
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) continue;
    if (helpers.isContinuationSubCut(s, i, shots)) continue;

    const voiceoverText = helpers.getShotVoiceoverText(s, i, shots, true);
    if (helpers.isNonSpokenMarker(voiceoverText, storyboardData)) continue;
    spokenCount++;

    const destFile = helpers.resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = helpers.resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const contentHash = helpers.computeTtsShotHash({
      provider: 'f5-tts',
      model,
      backend,
      text: voiceoverText,
      voice: '',
      profile: '',
      speed,
      temperature: null,
      refAudioFingerprint,
      refText,
      studioEq
    });

    if (!force && clauseFile && !fs.existsSync(destFile) && helpers.shouldSkipCachedTts(clauseFile, clauseHashFile, contentHash).skip) {
      lifecycle.writeFileAtomically(destFile, fs.readFileSync(clauseFile));
      lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8');
    }

    const cacheDecision = force ? { skip: false, reason: 'forced' } : helpers.shouldSkipCachedTts(destFile, hashFile, contentHash);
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

  if (pendingItems.length > 0 && (!hasCustomExec || typeof options.checkPythonPkg === 'function')) {
    const probe = helpers.checkPythonModuleAvailable(pythonBin, [METADATA.import_name], options);
    if (!probe.ok) {
      throw helpers.buildMissingTtsDepError({
        provider: METADATA.id,
        missing_package: probe.pythonMissing ? 'python' : METADATA.missing_package,
        install_cmd: METADATA.fix_command,
        env_var: METADATA.python_env_key,
        fallback_suggestion: METADATA.fallback_suggestion,
        python_bin: pythonBin
      });
    }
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
      execFn(pythonBin, cmdArgs, {
        stdio: ['ignore', 'inherit', 'pipe'],
        maxBuffer: 10 * 1024 * 1024,
        timeout: lifecycle.getTtsTimeoutMs()
      });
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
      const structured = helpers.parseStructuredPythonTtsError(err, METADATA, pythonBin);
      if (structured) {
        throw structured;
      }
      helpers.forwardSubprocessStderr(err);
      console.error(`    [!] Batch F5-TTS failed, falling back to per-shot synthesis:`, err.message);
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }

    if (batchSucceeded) {
      const batchMaster = helpers.buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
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

    if (helpers.isContinuationSubCut(s, i, shots)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Sub-cut thị giác (${s.sub_clause || 'shared clause'}) -> Dùng chung voice của mệnh đề gốc.`);
      continue;
    }

    const voiceoverText = helpers.getShotVoiceoverText(s, i, shots, true);
    if (helpers.isNonSpokenMarker(voiceoverText, storyboardData)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Không có lời thoại -> Bỏ qua.`);
      continue;
    }

    const destFile = helpers.resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = helpers.resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const contentHash = helpers.computeTtsShotHash({
      provider: 'f5-tts',
      model,
      backend,
      text: voiceoverText,
      voice: '',
      profile: '',
      speed,
      temperature: null,
      refAudioFingerprint,
      refText,
      studioEq
    });

    if (!force && clauseFile && !fs.existsSync(destFile) && helpers.shouldSkipCachedTts(clauseFile, clauseHashFile, contentHash).skip) {
      lifecycle.writeFileAtomically(destFile, fs.readFileSync(clauseFile));
      lifecycle.writeFileAtomically(hashFile, contentHash, 'utf8');
    }

    const cacheDecision = force ? { skip: false, reason: 'forced' } : helpers.shouldSkipCachedTts(destFile, hashFile, contentHash);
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
      execFn(pythonBin, cmdArgs, {
        stdio: ['ignore', 'inherit', 'pipe'],
        maxBuffer: 10 * 1024 * 1024,
        timeout: lifecycle.getTtsTimeoutMs()
      });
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
      const structured = helpers.parseStructuredPythonTtsError(err, METADATA, pythonBin);
      if (structured) throw structured;
      helpers.forwardSubprocessStderr(err);
      console.error(`    [!] Lỗi khi sinh voice cho ${shotId}:`, err.message);
      throw new Error(`[F5-TTS Error] Sinh voice thất bại cho ${shotId}: ${err.message}`);
    }
  }

  const masterResult = helpers.buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  if (spokenCount > 0 && (!targetShotIds || targetShotIds.length === 0) && !masterResult) {
    throw new Error(`[F5-TTS Error] Không thể tạo master audio hợp lệ cho ${episodeName}`);
  }
  console.log(`\n✓ Hoàn tất tạo voiceover F5-TTS cho ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  DEFAULT_F5_REF_AUDIO,
  DEFAULT_F5_REF_TEXT,
  generateAllVoicesF5,
  synthesizeStoryboard: generateAllVoicesF5
};

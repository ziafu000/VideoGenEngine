'use strict';

/**
 * engine/tts_providers/chatterbox.js: Chatterbox-Turbo (MIT) English GPU TTS Adapter.
 *
 * Headless local Python adapter (~350M params, ~1.5-2.2 GB VRAM FP16, CPU fallback)
 * supporting optional 5s zero-shot voice cloning via ref_audio, native paralinguistic
 * tags ([laugh], [chuckle], [cough]), SHA-256 content-hash caching, exact ffprobe
 * duration probing, anti-doubling MD5 uniqueness guard, and structured missing-dep errors.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const ALLOWED_DEVICES = Object.freeze(['auto', 'cuda', 'cpu']);

const METADATA = Object.freeze({
  id: 'chatterbox',
  aliases: ['chatterbox-turbo', 'chatterbox_turbo'],
  name: 'Chatterbox-Turbo (English Expressive GPU)',
  mode: 'local-gpu',
  hardware: 'CUDA >=2 GB VRAM FP16 (CPU fallback)',
  languages: ['en'],
  license: 'MIT',
  recommended: 'primary_en',
  implemented: true,
  requiresBridge: false,
  import_name: 'chatterbox',
  alt_import_names: [],
  missing_package: 'chatterbox-tts',
  python_env_key: 'CHATTERBOX_PYTHON',
  requirements_file: 'requirements/chatterbox.txt',
  default_model: 'turbo',
  default_backend: 'auto',
  capabilities: {
    tts: true,
    voice_cloning: true,
    paralinguistic_tags: true,
    batch: true,
    onnx_cpu: false
  },
  setup_hint: 'Opt-in: pip install -r requirements/chatterbox.txt; set CHATTERBOX_PYTHON or VIDEOGEN_TTS_PYTHON.',
  fix_command: 'pip install -r requirements/chatterbox.txt',
  fallback_suggestion: '--tts vieneu (ONNX CPU/GPU), --tts f5-tts, or --tts none'
});

function resolveChatterboxDevice(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && (voiceConfig.settings.device || voiceConfig.settings.backend))
    || voiceConfig.device
    || voiceConfig.backend
    || (env && env.CHATTERBOX_DEVICE)
    || 'auto';
  const norm = String(raw || 'auto').trim().toLowerCase();
  if (norm === 'onnx') {
    throw new Error('Unsupported Chatterbox device "onnx". Allowed devices: auto, cuda, cpu.');
  }
  if (!ALLOWED_DEVICES.includes(norm)) {
    throw new Error(`Unsupported Chatterbox device "${raw}". Allowed devices: ${ALLOWED_DEVICES.join(', ')}.`);
  }
  return norm;
}

function resolveOptionalRefAudio(rawRef, projectDir = config.PROJECT_DIR) {
  if (!rawRef || typeof rawRef !== 'string' || !rawRef.trim()) return null;
  const trimmed = rawRef.trim();
  if (trimmed.includes('\0') || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    throw new Error(`Unsafe Chatterbox ref_audio path rejected: "${trimmed}"`);
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(projectDir, trimmed);
}

async function generateAllVoicesChatterbox(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const shots = (storyboardData && storyboardData.shots) || [];
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'episode_01');

  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};

  const model = String(settings.model || voiceConfig.model || env.CHATTERBOX_MODEL || 'turbo').trim() || 'turbo';
  const device = resolveChatterboxDevice(voiceConfig, env);
  const rawRef = voiceConfig.ref_audio || settings.ref_audio || env.CHATTERBOX_REF_AUDIO || null;
  const refAudio = resolveOptionalRefAudio(rawRef, (options && options.projectDir) || config.PROJECT_DIR);
  const refAudioFingerprint = refAudio ? helpers.computeRefAudioFingerprint(refAudio) : '';

  const pickNum = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return null;
  };
  const temperature = pickNum(settings.temperature, voiceConfig.temperature);
  const exaggeration = pickNum(settings.exaggeration, voiceConfig.exaggeration);
  const cfgWeight = pickNum(settings.cfg_weight, voiceConfig.cfg_weight);
  const seed = pickNum(settings.seed, voiceConfig.seed);

  const force = Boolean(options && options.force);
  const hasCustomExec = Boolean(options && typeof options.execFn === 'function');
  const execFn = hasCustomExec ? options.execFn : lifecycle.runExecFileSync;
  const pythonBin = (options && options.pythonBin) || config.resolveTtsPython('chatterbox', { env });
  const runnerScript = path.join(__dirname, 'chatterbox_engine.py');

  console.log(`\n=== STARTING CHATTERBOX-TURBO TTS (${model} · ${device.toUpperCase()}): ${episodeName.toUpperCase()} ===`);
  console.log(`Model: ${model} | Device: ${device} | Ref Audio: ${refAudio ? path.basename(refAudio) : 'default'} | Output: ${outDir}`);

  const pendingItems = [];
  const allShotAudioEntries = [];
  let spokenCount = 0;

  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);

    if (targetShotIds && targetShotIds.length > 0 && !targetShotIds.includes(rawShotId) && !targetShotIds.includes(shotId)) {
      continue;
    }

    if (helpers.isContinuationSubCut(s, i, shots)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Visual sub-cut (${s.sub_clause || 'shared clause'}) -> Sharing parent clause voice.`);
      continue;
    }

    const rawText = helpers.getShotVoiceoverText(s, i, shots, true);
    if (helpers.isNonSpokenMarker(rawText, storyboardData)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: No spoken dialogue -> Skipping.`);
      continue;
    }
    const voiceoverText = helpers.cleanDialogueText(rawText, { preserveParalinguisticTags: true });
    if (!voiceoverText) continue;
    spokenCount++;

    const destFile = helpers.resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = helpers.resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const shotRef = (s.voice && s.voice.ref_audio)
      ? resolveOptionalRefAudio(s.voice.ref_audio, (options && options.projectDir) || config.PROJECT_DIR)
      : refAudio;
    const shotRefFp = shotRef ? helpers.computeRefAudioFingerprint(shotRef) : refAudioFingerprint;
    const shotTemp = pickNum(s.voice && s.voice.temperature, temperature);
    const shotExag = pickNum(s.voice && s.voice.exaggeration, exaggeration);
    const shotCfg = pickNum(s.voice && s.voice.cfg_weight, cfgWeight);
    const shotSeed = pickNum(s.voice && s.voice.seed, seed);

    const contentHash = helpers.computeTtsShotHash({
      provider: 'chatterbox',
      model,
      backend: device,
      text: voiceoverText,
      voice: (s.voice && s.voice.speaker) || '',
      profile: (s.voice && s.voice.profile) || voiceConfig.profile || '',
      speed: null,
      temperature: shotTemp,
      exaggeration: shotExag,
      cfgWeight: shotCfg,
      seed: shotSeed,
      refAudioFingerprint: shotRefFp,
      refText: '',
      studioEq: null,
      preserveTags: true
    });

    allShotAudioEntries.push({ shotId, file: destFile, text: voiceoverText });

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

    pendingItems.push({
      shotId,
      clauseFile,
      clauseHashFile,
      hashFile,
      contentHash,
      text: voiceoverText,
      output: destFile,
      ...(shotRef && shotRef !== refAudio ? { ref_audio: shotRef } : {}),
      ...(shotTemp !== null ? { temperature: shotTemp } : {}),
      ...(shotExag !== null ? { exaggeration: shotExag } : {}),
      ...(shotCfg !== null ? { cfg_weight: shotCfg } : {}),
      ...(shotSeed !== null ? { seed: shotSeed } : {})
    });
  }

  if (pendingItems.length > 0) {
    // Fast fail-closed missing-dependency check before spawning Python (skipped when execFn is mocked without checkPythonPkg)
    if (!hasCustomExec || typeof options.checkPythonPkg === 'function') {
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

    const batchJsonPath = path.join(outDir, `chatterbox_batch_${process.pid}_${Date.now()}.json`);
    const batchPayload = pendingItems.map(item => ({
      shotId: item.shotId,
      text: item.text,
      output: item.output,
      force: true,
      ...(item.ref_audio ? { ref_audio: item.ref_audio } : {}),
      ...(item.temperature !== undefined ? { temperature: item.temperature } : {}),
      ...(item.exaggeration !== undefined ? { exaggeration: item.exaggeration } : {}),
      ...(item.cfg_weight !== undefined ? { cfg_weight: item.cfg_weight } : {}),
      ...(item.seed !== undefined ? { seed: item.seed } : {})
    }));
    lifecycle.writeFileAtomically(batchJsonPath, JSON.stringify(batchPayload, null, 2), 'utf8');

    const pyArgs = [
      runnerScript,
      '--batch-json', batchJsonPath,
      '--model', model,
      '--device', device,
      '--force'
    ];
    if (refAudio) pyArgs.push('--ref-audio', refAudio);
    if (temperature !== null) pyArgs.push('--temperature', String(temperature));
    if (exaggeration !== null) pyArgs.push('--exaggeration', String(exaggeration));
    if (cfgWeight !== null) pyArgs.push('--cfg-weight', String(cfgWeight));
    if (seed !== null) pyArgs.push('--seed', String(seed));

    console.log(`\n>>> [Batch Chatterbox-Turbo] Synthesizing ${pendingItems.length} shot(s) (${model} · ${device})...`);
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
          `[Chatterbox-Turbo Error] Batch synthesis completed without valid audio (>2KB) for shots: ${missingOutputs.join(', ')}`
        );
      }
    } catch (err) {
      const structured = helpers.parseStructuredPythonTtsError(err, METADATA, pythonBin);
      if (structured) throw structured;
      console.error(`    [!] Chatterbox-Turbo batch synthesis error:`, err.message);
      throw err;
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }
  }

  // Anti-voice-doubling MD5 uniqueness guard across all synthesized/cached shots in this storyboard
  if (allShotAudioEntries.length > 1) {
    helpers.assertUniqueAudioHashes(allShotAudioEntries, new Set(), 'Chatterbox-Turbo');
  }

  const masterResult = helpers.buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  if (spokenCount > 0 && (!targetShotIds || targetShotIds.length === 0) && !masterResult) {
    throw new Error(`[Chatterbox-Turbo Error] Could not assemble valid master audio for ${episodeName}`);
  }
  console.log(`\n✓ Completed Chatterbox-Turbo voiceover generation for ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  ALLOWED_DEVICES,
  resolveChatterboxDevice,
  resolveOptionalRefAudio,
  generateAllVoicesChatterbox,
  synthesizeStoryboard: generateAllVoicesChatterbox
};

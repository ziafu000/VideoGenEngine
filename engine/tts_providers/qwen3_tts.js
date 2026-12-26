'use strict';

/**
 * engine/tts_providers/qwen3_tts.js: Qwen3-TTS (Apache-2.0) Voice Design,
 * CustomVoice & Zero-Shot Cloning Headless Local TTS Adapter.
 *
 * Supports configurable checkpoints (default: Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice;
 * Base / VoiceDesign / 1.7B overridable via voice.model or QWEN3_TTS_MODEL),
 * preset speakers, Voice Design / style instruct prompts, zero-shot cloning via
 * ref_audio + ref_text, SHA-256 content-hash caching, exact ffprobe duration probing,
 * anti-doubling MD5 guard, and structured missing-dependency errors.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const DEFAULT_QWEN3_MODEL = 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice';
const ALLOWED_DEVICES = Object.freeze(['auto', 'cuda', 'cpu']);

const METADATA = Object.freeze({
  id: 'qwen3-tts',
  aliases: [],
  name: 'Qwen3-TTS (Voice Design, CustomVoice & Cloning)',
  mode: 'local-gpu',
  hardware: 'CUDA >=3 GB VRAM (0.6B) / >=8 GB (1.7B, CPU fallback)',
  languages: ['multi'],
  license: 'Apache-2.0',
  recommended: 'voice_design',
  implemented: true,
  requiresBridge: false,
  import_name: 'qwen_tts',
  alt_import_names: [],
  missing_package: 'qwen-tts',
  python_env_key: 'QWEN3_TTS_PYTHON',
  requirements_file: 'requirements/qwen3-tts.txt',
  default_model: DEFAULT_QWEN3_MODEL,
  default_backend: 'auto',
  capabilities: {
    tts: true,
    voice_cloning: true,
    voice_design: true,
    paralinguistic_tags: false,
    batch: true,
    onnx_cpu: false
  },
  setup_hint: 'Opt-in: pip install -r requirements/qwen3-tts.txt; set QWEN3_TTS_PYTHON (optional QWEN3_TTS_MODEL).',
  fix_command: 'pip install -r requirements/qwen3-tts.txt',
  fallback_suggestion: '--tts kokoro, --tts chatterbox, or --tts omnivoice'
});

function resolveQwen3Model(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && voiceConfig.settings.model)
    || voiceConfig.model
    || (env && env.QWEN3_TTS_MODEL)
    || DEFAULT_QWEN3_MODEL;
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.includes('\0') || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    throw new Error(`Invalid Qwen3-TTS model "${raw}". Provide a HuggingFace repo ID or safe local checkpoint path.`);
  }
  return trimmed;
}

function resolveQwen3Device(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && voiceConfig.settings.device)
    || voiceConfig.device
    || (env && env.QWEN3_TTS_DEVICE)
    || 'auto';
  const norm = String(raw || 'auto').trim().toLowerCase();
  if (!ALLOWED_DEVICES.includes(norm)) {
    throw new Error(`Unsupported Qwen3-TTS device "${raw}". Allowed devices: ${ALLOWED_DEVICES.join(', ')}.`);
  }
  return norm;
}

function resolveOptionalRefAudio(rawRef, projectDir = config.PROJECT_DIR) {
  return helpers.resolveSafeRefAudio(rawRef, projectDir, 'Qwen3-TTS');
}

function resolveShotSpeaker(shot, defaultSpeaker = '') {
  if (shot && shot.voice && typeof shot.voice === 'object') {
    if (typeof shot.voice.voice === 'string' && shot.voice.voice.trim()) {
      return shot.voice.voice.trim();
    }
    if (typeof shot.voice.speaker === 'string' && shot.voice.speaker.trim()) {
      const sp = shot.voice.speaker.trim();
      if (sp.toLowerCase() !== 'narrator') return sp;
    }
  }
  return defaultSpeaker;
}

async function generateAllVoicesQwen3Tts(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const shots = (storyboardData && storyboardData.shots) || [];
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'episode_01');

  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};

  const model = resolveQwen3Model(voiceConfig, env);
  const device = resolveQwen3Device(voiceConfig, env);
  const language = String(voiceConfig.language || (storyboardData && storyboardData.language) || 'auto').trim() || 'auto';
  const speaker = String(
    voiceConfig.speaker
    || settings.speaker
    || voiceConfig.voice
    || settings.voice
    || (env && env.QWEN3_TTS_SPEAKER)
    || ''
  ).trim();
  const instruct = String(
    voiceConfig.instruct
    || voiceConfig.voice_design
    || settings.instruct
    || settings.voice_design
    || (env && env.QWEN3_TTS_INSTRUCT)
    || ''
  ).trim();
  const rawRef = voiceConfig.ref_audio || settings.ref_audio || (env && env.QWEN3_TTS_REF_AUDIO) || null;
  const refAudio = resolveOptionalRefAudio(rawRef, (options && options.projectDir) || config.PROJECT_DIR);
  const refAudioFingerprint = refAudio ? helpers.computeRefAudioFingerprint(refAudio) : '';
  const refText = String(voiceConfig.ref_text || settings.ref_text || (env && env.QWEN3_TTS_REF_TEXT) || '').trim();

  const pickNum = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return null;
  };
  const seed = pickNum(settings.seed, voiceConfig.seed);

  const force = Boolean(options && options.force);
  const hasCustomExec = Boolean(options && typeof options.execFn === 'function');
  const execFn = hasCustomExec ? options.execFn : lifecycle.runExecFileSync;
  const pythonBin = (options && options.pythonBin) || config.resolveTtsPython('qwen3-tts', { env });
  const runnerScript = path.join(__dirname, 'qwen3_tts_engine.py');

  console.log(`\n=== STARTING QWEN3-TTS (${model} · ${device.toUpperCase()}): ${episodeName.toUpperCase()} ===`);
  console.log(`Model: ${model} | Language: ${language} | Speaker: ${speaker || 'auto'} | Device: ${device} | Output: ${outDir}`);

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
    const voiceoverText = helpers.cleanDialogueText(rawText);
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
    const shotRefText = (s.voice && s.voice.ref_text !== undefined)
      ? String(s.voice.ref_text || '').trim()
      : (shotRef !== refAudio ? '' : refText);
    const shotSpeaker = resolveShotSpeaker(s, speaker);
    const shotInstruct = String((s.voice && (s.voice.instruct || s.voice.voice_design)) || instruct).trim();
    const shotLang = String((s.voice && s.voice.language) || language).trim() || 'auto';
    const shotSeed = pickNum(s.voice && s.voice.seed, seed);

    const contentHash = helpers.computeTtsShotHash({
      provider: 'qwen3-tts',
      model,
      backend: device,
      text: voiceoverText,
      voice: shotSpeaker,
      profile: (s.voice && s.voice.profile) || voiceConfig.profile || '',
      language: shotLang,
      instruct: shotInstruct,
      speed: null,
      temperature: null,
      seed: shotSeed,
      refAudioFingerprint: shotRefFp,
      refText: shotRefText,
      studioEq: null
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
      ...(shotSpeaker && shotSpeaker !== speaker ? { speaker: shotSpeaker } : {}),
      ...(shotInstruct && shotInstruct !== instruct ? { instruct: shotInstruct } : {}),
      ...(shotRef && shotRef !== refAudio ? { ref_audio: shotRef } : {}),
      ...(shotRefText !== refText || shotRef !== refAudio ? { ref_text: shotRefText } : {}),
      ...(shotLang !== language ? { language: shotLang } : {}),
      ...(shotSeed !== null ? { seed: shotSeed } : {})
    });
  }

  const generatedPending = [];
  if (pendingItems.length > 0) {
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

    for (const item of pendingItems) {
      try {
        if (fs.existsSync(item.hashFile)) fs.unlinkSync(item.hashFile);
      } catch {}
    }

    const batchJsonPath = path.join(outDir, `qwen3_tts_batch_${process.pid}_${Date.now()}.json`);
    const batchPayload = pendingItems.map(item => ({
      shotId: item.shotId,
      text: item.text,
      output: item.output,
      force: true,
      ...(item.speaker ? { speaker: item.speaker } : {}),
      ...(item.instruct ? { instruct: item.instruct } : {}),
      ...(item.ref_audio ? { ref_audio: item.ref_audio } : {}),
      ...(item.ref_text !== undefined ? { ref_text: item.ref_text } : {}),
      ...(item.language ? { language: item.language } : {}),
      ...(item.seed !== undefined ? { seed: item.seed } : {})
    }));
    lifecycle.writeFileAtomically(batchJsonPath, JSON.stringify(batchPayload, null, 2), 'utf8');

    const pyArgs = [
      runnerScript,
      '--batch-json', batchJsonPath,
      '--model', model,
      '--language', language,
      '--device', device,
      '--force'
    ];
    if (speaker) pyArgs.push('--speaker', speaker);
    if (instruct) pyArgs.push('--instruct', instruct);
    if (refAudio) pyArgs.push('--ref-audio', refAudio);
    if (refText) pyArgs.push('--ref-text', refText);
    if (seed !== null) pyArgs.push('--seed', String(seed));

    console.log(`\n>>> [Batch Qwen3-TTS] Synthesizing ${pendingItems.length} shot(s) (${model} · ${device})...`);
    try {
      execFn(pythonBin, pyArgs, {
        stdio: ['ignore', 'inherit', 'pipe'],
        maxBuffer: 10 * 1024 * 1024,
        timeout: lifecycle.getTtsTimeoutMs()
      });
      const missingOutputs = [];
      for (const item of pendingItems) {
        if (fs.existsSync(item.output) && fs.statSync(item.output).size > 2000) {
          generatedPending.push(item);
        } else {
          missingOutputs.push(item.shotId);
        }
      }
      if (missingOutputs.length > 0) {
        throw new Error(
          `[Qwen3-TTS Error] Batch synthesis completed without valid audio (>2KB) for shots: ${missingOutputs.join(', ')}`
        );
      }
    } catch (err) {
      const structured = helpers.parseStructuredPythonTtsError(err, METADATA, pythonBin);
      if (structured) throw structured;
      helpers.forwardSubprocessStderr(err);
      console.error(`    [!] Qwen3-TTS batch synthesis error:`, err.message);
      throw err;
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }
  }

  const seenHashes = helpers.collectOtherShotAudioHashes(shots, allShotAudioEntries, outDir);
  if (allShotAudioEntries.length > 1 || (allShotAudioEntries.length > 0 && seenHashes.size > 0)) {
    helpers.assertUniqueAudioHashes(allShotAudioEntries, seenHashes, 'Qwen3-TTS');
  }

  for (const item of generatedPending) {
    try { lifecycle.writeFileAtomically(item.hashFile, item.contentHash, 'utf8'); } catch {}
    if (item.clauseFile) {
      try {
        lifecycle.writeFileAtomically(item.clauseFile, fs.readFileSync(item.output));
        if (item.clauseHashFile) lifecycle.writeFileAtomically(item.clauseHashFile, item.contentHash, 'utf8');
      } catch {}
    }
  }

  const masterResult = helpers.buildMasterClauseAudio(storyboardData, outDir, sbPath, options);
  if (spokenCount > 0 && (!targetShotIds || targetShotIds.length === 0) && !masterResult) {
    throw new Error(`[Qwen3-TTS Error] Could not assemble valid master audio for ${episodeName}`);
  }
  console.log(`\n✓ Completed Qwen3-TTS voiceover generation for ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  DEFAULT_QWEN3_MODEL,
  ALLOWED_DEVICES,
  resolveQwen3Model,
  resolveQwen3Device,
  resolveOptionalRefAudio,
  resolveShotSpeaker,
  generateAllVoicesQwen3Tts,
  synthesizeStoryboard: generateAllVoicesQwen3Tts
};

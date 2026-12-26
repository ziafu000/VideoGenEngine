'use strict';

/**
 * engine/tts_providers/omnivoice.js: OmniVoice (k2-fsa/OmniVoice, Apache-2.0)
 * Headless Multilingual (600+ Languages), Zero-Shot Cloning & Voice Design TTS Adapter.
 *
 * Supports configurable checkpoints (default: k2-fsa/OmniVoice; e.g.
 * splendor1811/omnivoice-vietnamese via voice.model or OMNIVOICE_MODEL),
 * optional zero-shot cloning via ref_audio, Voice Design via voice_design/instruct,
 * SHA-256 content-hash caching, exact ffprobe duration probing, anti-doubling MD5 guard,
 * and structured missing-dependency errors.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const DEFAULT_OMNIVOICE_MODEL = 'k2-fsa/OmniVoice';
const ALLOWED_DEVICES = Object.freeze(['auto', 'cuda', 'cpu']);

const METADATA = Object.freeze({
  id: 'omnivoice',
  aliases: [],
  name: 'OmniVoice (600+ Languages Zero-Shot & Voice Design)',
  mode: 'local-gpu',
  hardware: 'CUDA >=6 GB VRAM (CPU fallback)',
  languages: ['multi'],
  license: 'Apache-2.0',
  recommended: 'primary_multilingual',
  implemented: true,
  requiresBridge: false,
  import_name: 'omnivoice',
  alt_import_names: [],
  missing_package: 'omnivoice',
  python_env_key: 'OMNIVOICE_PYTHON',
  requirements_file: 'requirements/omnivoice.txt',
  default_model: DEFAULT_OMNIVOICE_MODEL,
  default_backend: 'auto',
  capabilities: {
    tts: true,
    voice_cloning: true,
    voice_design: true,
    paralinguistic_tags: false,
    batch: true,
    onnx_cpu: false
  },
  setup_hint: 'Opt-in: pip install -r requirements/omnivoice.txt; set OMNIVOICE_PYTHON (optional OMNIVOICE_MODEL).',
  fix_command: 'pip install -r requirements/omnivoice.txt',
  fallback_suggestion: '--tts kokoro, --tts chatterbox, or --tts vieneu'
});

function resolveOmniVoiceModel(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && voiceConfig.settings.model)
    || voiceConfig.model
    || (env && env.OMNIVOICE_MODEL)
    || DEFAULT_OMNIVOICE_MODEL;
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.includes('\0') || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    throw new Error(`Invalid OmniVoice model "${raw}". Provide a HuggingFace repo ID or safe local checkpoint path.`);
  }
  return trimmed;
}

function resolveOmniVoiceDevice(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && voiceConfig.settings.device)
    || voiceConfig.device
    || (env && env.OMNIVOICE_DEVICE)
    || 'auto';
  const norm = String(raw || 'auto').trim().toLowerCase();
  if (!ALLOWED_DEVICES.includes(norm)) {
    throw new Error(`Unsupported OmniVoice device "${raw}". Allowed devices: ${ALLOWED_DEVICES.join(', ')}.`);
  }
  return norm;
}

function resolveOptionalRefAudio(rawRef, projectDir = config.PROJECT_DIR) {
  return helpers.resolveSafeRefAudio(rawRef, projectDir, 'OmniVoice');
}

async function generateAllVoicesOmniVoice(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const shots = (storyboardData && storyboardData.shots) || [];
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'episode_01');

  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};

  const model = resolveOmniVoiceModel(voiceConfig, env);
  const device = resolveOmniVoiceDevice(voiceConfig, env);
  const language = String(voiceConfig.language || (storyboardData && storyboardData.language) || 'auto').trim() || 'auto';
  const rawRef = voiceConfig.ref_audio || settings.ref_audio || (env && env.OMNIVOICE_REF_AUDIO) || null;
  const refAudio = resolveOptionalRefAudio(rawRef, (options && options.projectDir) || config.PROJECT_DIR);
  const refAudioFingerprint = refAudio ? helpers.computeRefAudioFingerprint(refAudio) : '';
  const refText = String(voiceConfig.ref_text || settings.ref_text || (env && env.OMNIVOICE_REF_TEXT) || '').trim();
  const instruct = String(
    voiceConfig.voice_design
    || voiceConfig.instruct
    || settings.voice_design
    || settings.instruct
    || (env && env.OMNIVOICE_VOICE_DESIGN)
    || ''
  ).trim();

  const pickNum = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return null;
  };
  const speed = pickNum(settings.speed, voiceConfig.speed);
  const seed = pickNum(settings.seed, voiceConfig.seed);

  const force = Boolean(options && options.force);
  const hasCustomExec = Boolean(options && typeof options.execFn === 'function');
  const execFn = hasCustomExec ? options.execFn : lifecycle.runExecFileSync;
  const pythonBin = (options && options.pythonBin) || config.resolveTtsPython('omnivoice', { env });
  const runnerScript = path.join(__dirname, 'omnivoice_engine.py');

  console.log(`\n=== STARTING OMNIVOICE TTS (${model} · ${device.toUpperCase()}): ${episodeName.toUpperCase()} ===`);
  console.log(`Model: ${model} | Language: ${language} | Device: ${device} | Mode: ${refAudio ? 'clone' : (instruct ? 'voice_design' : 'auto')} | Output: ${outDir}`);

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
    const shotInstruct = String(
      (s.voice && (s.voice.voice_design || s.voice.instruct)) || instruct
    ).trim();
    const shotLang = String((s.voice && s.voice.language) || language).trim() || 'auto';
    const shotSpeed = pickNum(s.voice && s.voice.speed, speed);
    const shotSeed = pickNum(s.voice && s.voice.seed, seed);

    const contentHash = helpers.computeTtsShotHash({
      provider: 'omnivoice',
      model,
      backend: device,
      text: voiceoverText,
      voice: (s.voice && s.voice.speaker) || '',
      profile: (s.voice && s.voice.profile) || voiceConfig.profile || '',
      language: shotLang,
      instruct: shotRef ? '' : shotInstruct,
      speed: shotSpeed,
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
      ...(shotRef && shotRef !== refAudio ? { ref_audio: shotRef } : {}),
      ...(shotRefText !== refText || shotRef !== refAudio ? { ref_text: shotRefText } : {}),
      ...(shotInstruct && shotInstruct !== instruct ? { instruct: shotInstruct } : {}),
      ...(shotLang !== language ? { language: shotLang } : {}),
      ...(shotSpeed !== null ? { speed: shotSpeed } : {}),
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

    const batchJsonPath = path.join(outDir, `omnivoice_batch_${process.pid}_${Date.now()}.json`);
    const batchPayload = pendingItems.map(item => ({
      shotId: item.shotId,
      text: item.text,
      output: item.output,
      force: true,
      ...(item.ref_audio ? { ref_audio: item.ref_audio } : {}),
      ...(item.ref_text !== undefined ? { ref_text: item.ref_text } : {}),
      ...(item.instruct ? { instruct: item.instruct } : {}),
      ...(item.language ? { language: item.language } : {}),
      ...(item.speed !== undefined ? { speed: item.speed } : {}),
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
    if (refAudio) pyArgs.push('--ref-audio', refAudio);
    if (refText) pyArgs.push('--ref-text', refText);
    if (instruct) pyArgs.push('--voice-design', instruct);
    if (speed !== null) pyArgs.push('--speed', String(speed));
    if (seed !== null) pyArgs.push('--seed', String(seed));

    console.log(`\n>>> [Batch OmniVoice] Synthesizing ${pendingItems.length} shot(s) (${model} · ${device})...`);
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
          `[OmniVoice Error] Batch synthesis completed without valid audio (>2KB) for shots: ${missingOutputs.join(', ')}`
        );
      }
    } catch (err) {
      const structured = helpers.parseStructuredPythonTtsError(err, METADATA, pythonBin);
      if (structured) throw structured;
      helpers.forwardSubprocessStderr(err);
      console.error(`    [!] OmniVoice batch synthesis error:`, err.message);
      throw err;
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }
  }

  const seenHashes = helpers.collectOtherShotAudioHashes(shots, allShotAudioEntries, outDir);
  if (allShotAudioEntries.length > 1 || (allShotAudioEntries.length > 0 && seenHashes.size > 0)) {
    helpers.assertUniqueAudioHashes(allShotAudioEntries, seenHashes, 'OmniVoice');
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
    throw new Error(`[OmniVoice Error] Could not assemble valid master audio for ${episodeName}`);
  }
  console.log(`\n✓ Completed OmniVoice voiceover generation for ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  DEFAULT_OMNIVOICE_MODEL,
  ALLOWED_DEVICES,
  resolveOmniVoiceModel,
  resolveOmniVoiceDevice,
  resolveOptionalRefAudio,
  generateAllVoicesOmniVoice,
  synthesizeStoryboard: generateAllVoicesOmniVoice
};

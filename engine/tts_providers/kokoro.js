'use strict';

/**
 * engine/tts_providers/kokoro.js: Kokoro-82M (Apache-2.0) Lightweight 0-VRAM CPU/GPU TTS Adapter.
 *
 * Replaces the legacy `kokoro -> f5-tts` alias redirect with a native Kokoro-82M headless
 * Python adapter (82M params, 0 VRAM default CPU execution, fast English/multilingual synthesis),
 * supporting SHA-256 content-hash caching, exact ffprobe duration probing, anti-doubling MD5
 * uniqueness guard, and structured missing-dependency error reporting.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const DEFAULT_KOKORO_MODEL = 'hexgrad/Kokoro-82M';
const DEFAULT_KOKORO_VOICE = 'af_heart';
const ALLOWED_DEVICES = Object.freeze(['cpu', 'cuda', 'auto']);

const KOKORO_LANG_CODE_MAP = Object.freeze({
  a: 'a',
  en: 'a',
  'en-us': 'a',
  english: 'a',
  b: 'b',
  'en-gb': 'b',
  'en-uk': 'b',
  british: 'b',
  e: 'e',
  es: 'e',
  spanish: 'e',
  f: 'f',
  fr: 'f',
  'fr-fr': 'f',
  french: 'f',
  h: 'h',
  hi: 'h',
  hindi: 'h',
  i: 'i',
  it: 'i',
  italian: 'i',
  p: 'p',
  pt: 'p',
  'pt-br': 'p',
  portuguese: 'p',
  j: 'j',
  ja: 'j',
  japanese: 'j',
  z: 'z',
  zh: 'z',
  'zh-cn': 'z',
  chinese: 'z'
});

const METADATA = Object.freeze({
  id: 'kokoro',
  aliases: [],
  name: 'Kokoro-82M (Lightweight 0-VRAM CPU English/Multi)',
  mode: 'local-cpu',
  hardware: 'CPU (0 VRAM, 82M params)',
  languages: ['en', 'multi'],
  license: 'Apache-2.0',
  recommended: 'en_cpu_fallback',
  implemented: true,
  requiresBridge: false,
  import_name: 'kokoro',
  alt_import_names: [],
  missing_package: 'kokoro',
  python_env_key: 'KOKORO_PYTHON',
  requirements_file: 'requirements/kokoro.txt',
  default_model: DEFAULT_KOKORO_MODEL,
  default_backend: 'cpu',
  capabilities: {
    tts: true,
    voice_cloning: false,
    voice_design: false,
    paralinguistic_tags: false,
    batch: true,
    onnx_cpu: true
  },
  setup_hint: 'Opt-in: pip install -r requirements/kokoro.txt (0 VRAM CPU); set KOKORO_PYTHON or VIDEOGEN_TTS_PYTHON.',
  fix_command: 'pip install -r requirements/kokoro.txt',
  fallback_suggestion: '--tts vieneu (ONNX CPU), --tts chatterbox, or --tts none'
});

function resolveKokoroDevice(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && voiceConfig.settings.device)
    || voiceConfig.device
    || (env && env.KOKORO_DEVICE)
    || 'cpu';
  const norm = String(raw || 'cpu').trim().toLowerCase();
  if (!ALLOWED_DEVICES.includes(norm)) {
    throw new Error(`Unsupported Kokoro device "${raw}". Allowed devices: ${ALLOWED_DEVICES.join(', ')}.`);
  }
  return norm;
}

function resolveKokoroLangCode(voiceConfig = {}, storyboardData = {}) {
  const explicit = (voiceConfig.settings && voiceConfig.settings.lang_code)
    || voiceConfig.lang_code;
  const raw = explicit
    || voiceConfig.language
    || (storyboardData && storyboardData.language)
    || 'en';
  const norm = String(raw || 'en').trim().toLowerCase().replace(/_/g, '-');
  if (KOKORO_LANG_CODE_MAP[norm]) return KOKORO_LANG_CODE_MAP[norm];
  const prefix = norm.split('-')[0];
  return KOKORO_LANG_CODE_MAP[prefix] || 'a';
}

function resolveKokoroVoice(voiceConfig = {}, env = process.env) {
  const raw = (voiceConfig.settings && voiceConfig.settings.voice)
    || voiceConfig.voice
    || (env && env.KOKORO_VOICE)
    || DEFAULT_KOKORO_VOICE;
  const trimmed = String(raw || DEFAULT_KOKORO_VOICE).trim();
  return trimmed || DEFAULT_KOKORO_VOICE;
}

function resolveShotVoice(shot, defaultVoice = DEFAULT_KOKORO_VOICE) {
  if (shot && shot.voice && typeof shot.voice === 'object') {
    if (typeof shot.voice.voice === 'string' && shot.voice.voice.trim()) {
      return shot.voice.voice.trim();
    }
    if (typeof shot.voice.speaker === 'string' && /^[a-z]{2}_[a-z0-9_]+$/i.test(shot.voice.speaker.trim())) {
      return shot.voice.speaker.trim();
    }
  }
  return defaultVoice;
}

async function generateAllVoicesKokoro(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const shots = (storyboardData && storyboardData.shots) || [];
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'episode_01');

  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};

  const device = resolveKokoroDevice(voiceConfig, env);
  const langCode = resolveKokoroLangCode(voiceConfig, storyboardData);
  const voiceId = resolveKokoroVoice(voiceConfig, env);

  const pickNum = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return null;
  };
  const envSpeedRaw = env && env.KOKORO_SPEED !== undefined ? String(env.KOKORO_SPEED).trim() : '';
  const envSpeed = envSpeedRaw ? Number(envSpeedRaw) : NaN;
  const validEnvSpeed = (Number.isFinite(envSpeed) && envSpeed > 0 && envSpeed <= 4.0) ? envSpeed : null;
  const speed = pickNum(settings.speed, voiceConfig.speed, validEnvSpeed, 1.0);
  const seed = pickNum(settings.seed, voiceConfig.seed);

  const force = Boolean(options && options.force);
  const hasCustomExec = Boolean(options && typeof options.execFn === 'function');
  const execFn = hasCustomExec ? options.execFn : lifecycle.runExecFileSync;
  const pythonBin = (options && options.pythonBin) || config.resolveTtsPython('kokoro', { env });
  const runnerScript = path.join(__dirname, 'kokoro_engine.py');

  console.log(`\n=== STARTING KOKORO-82M TTS (${voiceId} · lang=${langCode} · ${device.toUpperCase()}): ${episodeName.toUpperCase()} ===`);
  console.log(`Voice: ${voiceId} | Lang Code: ${langCode} | Speed: ${speed}x | Device: ${device} | Output: ${outDir}`);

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

    const shotVoice = resolveShotVoice(s, voiceId);
    const shotLangCode = (s.voice && (s.voice.lang_code || s.voice.language))
      ? resolveKokoroLangCode({ lang_code: s.voice.lang_code, language: s.voice.language }, storyboardData)
      : langCode;
    const shotSpeed = pickNum(s.voice && s.voice.speed, speed);
    const shotSeed = pickNum(s.voice && s.voice.seed, seed);

    const contentHash = helpers.computeTtsShotHash({
      provider: 'kokoro',
      model: DEFAULT_KOKORO_MODEL,
      backend: device,
      text: voiceoverText,
      voice: shotVoice,
      profile: (s.voice && s.voice.profile) || voiceConfig.profile || '',
      langCode: shotLangCode,
      speed: shotSpeed,
      temperature: null,
      seed: shotSeed,
      refAudioFingerprint: '',
      refText: '',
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
      ...(shotVoice !== voiceId ? { voice: shotVoice } : {}),
      ...(shotLangCode !== langCode ? { lang_code: shotLangCode } : {}),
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

    const batchJsonPath = path.join(outDir, `kokoro_batch_${process.pid}_${Date.now()}.json`);
    const batchPayload = pendingItems.map(item => ({
      shotId: item.shotId,
      text: item.text,
      output: item.output,
      force: true,
      ...(item.voice ? { voice: item.voice } : {}),
      ...(item.lang_code ? { lang_code: item.lang_code } : {}),
      ...(item.speed !== undefined ? { speed: item.speed } : {}),
      ...(item.seed !== undefined ? { seed: item.seed } : {})
    }));
    lifecycle.writeFileAtomically(batchJsonPath, JSON.stringify(batchPayload, null, 2), 'utf8');

    const pyArgs = [
      runnerScript,
      '--batch-json', batchJsonPath,
      '--voice', voiceId,
      '--lang-code', langCode,
      '--speed', String(speed),
      '--device', device,
      '--force'
    ];
    if (seed !== null) pyArgs.push('--seed', String(seed));

    console.log(`\n>>> [Batch Kokoro-82M] Synthesizing ${pendingItems.length} shot(s) (${voiceId} · lang=${langCode} · ${device})...`);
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
          `[Kokoro-82M Error] Batch synthesis completed without valid audio (>2KB) for shots: ${missingOutputs.join(', ')}`
        );
      }
    } catch (err) {
      const structured = helpers.parseStructuredPythonTtsError(err, METADATA, pythonBin);
      if (structured) throw structured;
      helpers.forwardSubprocessStderr(err);
      console.error(`    [!] Kokoro-82M batch synthesis error:`, err.message);
      throw err;
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }
  }

  const seenHashes = helpers.collectOtherShotAudioHashes(shots, allShotAudioEntries, outDir);
  if (allShotAudioEntries.length > 1 || (allShotAudioEntries.length > 0 && seenHashes.size > 0)) {
    helpers.assertUniqueAudioHashes(allShotAudioEntries, seenHashes, 'Kokoro-82M');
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
    throw new Error(`[Kokoro-82M Error] Could not assemble valid master audio for ${episodeName}`);
  }
  console.log(`\n✓ Completed Kokoro-82M voiceover generation for ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  DEFAULT_KOKORO_MODEL,
  DEFAULT_KOKORO_VOICE,
  ALLOWED_DEVICES,
  KOKORO_LANG_CODE_MAP,
  resolveKokoroDevice,
  resolveKokoroLangCode,
  resolveKokoroVoice,
  resolveShotVoice,
  generateAllVoicesKokoro,
  synthesizeStoryboard: generateAllVoicesKokoro
};

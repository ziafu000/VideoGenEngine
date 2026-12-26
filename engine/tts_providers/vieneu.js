'use strict';

/**
 * engine/tts_providers/vieneu.js: VieNeu-TTS v3 Turbo (Apache-2.0) Adapter.
 *
 * Local 48 kHz neural TTS (Vietnamese primary + English) supporting explicit
 * CUDA GPU and torch-free CPU ONNX execution (--backend cuda|onnx|auto),
 * SHA-256 content-hash caching incorporating model & backend, anti-doubling MD5 guard,
 * and structured missing-dependency diagnostics.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const lifecycle = require('../lifecycle');
const helpers = require('./helpers');

const ALLOWED_BACKENDS = Object.freeze(['auto', 'cuda', 'onnx']);

const METADATA = Object.freeze({
  id: 'vieneu',
  aliases: [],
  name: 'VieNeu-TTS v3 Turbo (48 kHz CUDA/ONNX)',
  mode: 'local-gpu',
  hardware: 'CUDA GPU or CPU (torch-free ONNX)',
  languages: ['vi', 'en'],
  license: 'Apache-2.0',
  recommended: 'primary_vi',
  implemented: true,
  requiresBridge: false,
  import_name: 'vieneu',
  alt_import_names: ['vieneu_tts'],
  missing_package: 'vieneu',
  python_env_key: 'VIENEU_PYTHON',
  requirements_file: 'requirements/vieneu.txt',
  default_model: 'v3turbo',
  default_backend: 'auto',
  capabilities: {
    tts: true,
    voice_cloning: true,
    paralinguistic_tags: false,
    batch: true,
    onnx_cpu: true
  },
  setup_hint: 'Opt-in: pip install -r requirements/vieneu.txt (CUDA) or requirements/vieneu-onnx.txt (torch-free CPU ONNX); set VIENEU_PYTHON or VIDEOGEN_TTS_PYTHON.',
  fix_command: 'pip install -r requirements/vieneu.txt',
  fallback_suggestion: '--tts none (silent-cinema) or --tts elevenlabs (optional CDP)'
});

function loadVieNeuVoiceProfiles(projectDir = config.PROJECT_DIR) {
  const candidatePaths = [
    path.join(projectDir, 'assets', 'voice_profiles.json'),
    path.join(__dirname, '..', 'voice_profiles.json'),
    path.join(__dirname, '..', 'voice_profiles.example.json')
  ];
  for (const pPath of candidatePaths) {
    if (fs.existsSync(pPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
          return parsed;
        }
      } catch {}
    }
  }
  return {};
}

function resolveVieNeuBackend(storyboardData = {}, env = process.env, options = {}) {
  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};
  let raw = settings.backend || voiceConfig.backend || (env && env.VIENEU_BACKEND) || null;
  if (!raw) {
    const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
    const profiles = loadVieNeuVoiceProfiles(projectDir);
    const explicitProfile = (storyboardData && storyboardData.voice_profile) || voiceConfig.profile || null;
    const profileName = explicitProfile || 'default';
    const prof = Object.prototype.hasOwnProperty.call(profiles, profileName)
      ? profiles[profileName]
      : (!explicitProfile && Object.prototype.hasOwnProperty.call(profiles, 'default') ? profiles.default : null);
    if (prof && typeof prof.backend === 'string' && prof.backend.trim()) {
      const candidate = prof.backend.trim().toLowerCase();
      if (ALLOWED_BACKENDS.includes(candidate)) {
        raw = candidate;
      }
    }
  }
  const norm = String(raw || 'auto').trim().toLowerCase();
  if (!ALLOWED_BACKENDS.includes(norm)) {
    throw new Error(`Unsupported VieNeu backend "${raw}". Allowed backends: ${ALLOWED_BACKENDS.join(', ')}.`);
  }
  return norm;
}

async function generateAllVoicesVieNeu(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  const env = (options && options.env) || process.env;
  const shots = (storyboardData && storyboardData.shots) || [];
  const { episodeName, outDir } = helpers.resolveEpisodeAudioDir(storyboardData, sbPath, options, 'shorts');

  const voiceConfig = (storyboardData && storyboardData.voice) || {};
  const settings = (voiceConfig.settings && typeof voiceConfig.settings === 'object') ? voiceConfig.settings : {};
  const profileName = storyboardData.voice_profile || voiceConfig.profile || 'default';
  const voiceName = voiceConfig.voice || null;
  const voiceTemp = (typeof settings.temperature === 'number')
    ? settings.temperature
    : ((typeof voiceConfig.temperature === 'number') ? voiceConfig.temperature : null);
  const projectDir = (options && options.projectDir) || config.PROJECT_DIR;
  const backend = resolveVieNeuBackend(storyboardData, env, { projectDir });
  const model = String(settings.model || voiceConfig.model || 'v3turbo').trim() || 'v3turbo';
  const rawRef = voiceConfig.ref_audio || settings.ref_audio || null;
  const refAudio = helpers.resolveSafeRefAudio(rawRef, projectDir, 'VieNeu-TTS');
  const refAudioFingerprint = refAudio ? helpers.computeRefAudioFingerprint(refAudio) : '';

  const force = Boolean(options && options.force);
  const hasCustomExec = Boolean(options && typeof options.execFn === 'function');
  const execFn = hasCustomExec ? options.execFn : lifecycle.runExecFileSync;
  const pythonBin = (options && options.pythonBin) || config.resolveTtsPython('vieneu', { env });
  const runnerScript = path.join(__dirname, '..', 'vieneu_engine.py');

  console.log(`\n=== BẮT ĐẦU TỔNG HỢP VOICE VIENEU (48 kHz · ${backend.toUpperCase()}): ${episodeName.toUpperCase()} ===`);
  console.log(`Profile: ${profileName} | Backend: ${backend} | Thư mục đích: ${outDir}`);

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
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Sub-cut thị giác (${s.sub_clause || 'shared clause'}) -> Dùng chung voice của mệnh đề gốc.`);
      continue;
    }

    const voiceoverText = helpers.getShotVoiceoverText(s, i, shots, false);
    if (helpers.isNonSpokenMarker(voiceoverText, storyboardData)) {
      console.log(`[-] [${i + 1}/${shots.length}] ${shotId}: Không có lời thoại -> Bỏ qua.`);
      continue;
    }
    spokenCount++;

    const destFile = helpers.resolveSafeAudioFile(outDir, `voice_${shotId}.mp3`);
    const hashFile = helpers.resolveSafeAudioFile(outDir, `.voice_${shotId}.hash`);
    const safeClauseId = s.clause_id ? config.sanitizeIdentifier(String(s.clause_id), '') : '';
    const clauseFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `voice_${safeClauseId}.mp3`) : null;
    const clauseHashFile = safeClauseId ? helpers.resolveSafeAudioFile(outDir, `.voice_${safeClauseId}.hash`) : null;

    const itemVoice = (s.voice && s.voice.voice) || voiceName || '';
    const itemProfile = (s.voice && s.voice.profile) || profileName;
    const itemTemp = (s.voice && typeof s.voice.temperature === 'number') ? s.voice.temperature : voiceTemp;
    const contentHash = helpers.computeTtsShotHash({
      provider: 'vieneu',
      model,
      backend,
      text: voiceoverText,
      voice: itemVoice,
      profile: itemProfile,
      speed: null,
      temperature: itemTemp,
      refAudioFingerprint,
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
      voice: itemVoice || undefined,
      temperature: itemTemp !== null ? itemTemp : undefined
    });
  }

  const generatedPending = [];
  if (pendingItems.length > 0) {
    const backendInstallCmd = backend === 'onnx'
      ? 'pip install -r requirements/vieneu-onnx.txt'
      : METADATA.fix_command;
    const backendMeta = { ...METADATA, fix_command: backendInstallCmd };

    if (!hasCustomExec || typeof options.checkPythonPkg === 'function') {
      const imports = [METADATA.import_name, ...(METADATA.alt_import_names || [])];
      const probe = helpers.checkPythonModuleAvailable(pythonBin, imports, options);
      if (!probe.ok) {
        throw helpers.buildMissingTtsDepError({
          provider: METADATA.id,
          missing_package: probe.pythonMissing ? 'python' : METADATA.missing_package,
          install_cmd: backendInstallCmd,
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

    const batchJsonPath = path.join(outDir, `vieneu_batch_${process.pid}_${Date.now()}.json`);
    const batchPayload = pendingItems.map(item => ({
      shotId: item.shotId,
      text: item.text,
      output: item.output,
      ...(item.voice !== undefined ? { voice: item.voice } : {}),
      ...(item.temperature !== undefined ? { temperature: item.temperature } : {})
    }));
    lifecycle.writeFileAtomically(batchJsonPath, JSON.stringify(batchPayload, null, 2), 'utf8');
    console.log(`\n>>> Tổng hợp hàng loạt ${pendingItems.length} phân cảnh qua VieNeu-TTS v3 Turbo (backend=${backend})...`);
    const pyArgs = [
      runnerScript,
      '--batch-json', batchJsonPath,
      '--profile', profileName,
      '--backend', backend
    ];
    if (voiceName) pyArgs.push('--voice', voiceName);
    if (refAudio) pyArgs.push('--ref-audio', refAudio);
    if (voiceTemp !== null) pyArgs.push('--temperature', String(voiceTemp));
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
          `[VieNeu-TTS Error] Batch synthesis completed without valid audio (>2KB) for shots: ${missingOutputs.join(', ')}`
        );
      }
    } catch (err) {
      const structured = helpers.parseStructuredPythonTtsError(err, backendMeta, pythonBin);
      if (structured) throw structured;
      helpers.forwardSubprocessStderr(err);
      console.error(`    [!] Lỗi khi sinh voice batch VieNeu:`, err.message);
      throw err;
    } finally {
      try {
        if (fs.existsSync(batchJsonPath)) fs.unlinkSync(batchJsonPath);
      } catch {}
    }
  }

  const seenHashes = helpers.collectOtherShotAudioHashes(shots, allShotAudioEntries, outDir);
  if (allShotAudioEntries.length > 1 || (allShotAudioEntries.length > 0 && seenHashes.size > 0)) {
    helpers.assertUniqueAudioHashes(allShotAudioEntries, seenHashes, 'VieNeu-TTS');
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
    throw new Error(`[VieNeu-TTS Error] Không thể tạo master audio hợp lệ cho ${episodeName}`);
  }
  console.log(`\n✓ Hoàn tất tạo voiceover VieNeu cho ${episodeName}!`);
  return outDir;
}

module.exports = {
  ...METADATA,
  ALLOWED_BACKENDS,
  loadVieNeuVoiceProfiles,
  resolveVieNeuBackend,
  generateAllVoicesVieNeu,
  synthesizeStoryboard: generateAllVoicesVieNeu
};

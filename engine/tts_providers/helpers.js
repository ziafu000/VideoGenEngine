'use strict';

/**
 * engine/tts_providers/helpers.js: Shared Provider-Neutral TTS Utilities.
 *
 * Pure Node.js helpers shared across all local and CDP TTS adapters:
 *   - Dialogue text normalization (with paralinguistic tag preservation for Chatterbox)
 *   - SHA-256 content-hash caching (provider, model, backend, voice, settings, ref_audio)
 *   - Anti-voice-doubling MD5 uniqueness assertions across shot audio files
 *   - Structured, JSON-serializable missing-dependency error contract (TTS_MISSING_DEP)
 *   - Bounded read-only Python module availability checks (never auto-installs)
 *   - Clause audio aliasing, ffprobe duration measurement & master WAV assembly
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const config = require('../config');
const lifecycle = require('../lifecycle');

const PARALINGUISTIC_TAGS = Object.freeze([
  '[laugh]',
  '[chuckle]',
  '[cough]',
  '[sigh]',
  '[gasp]',
  '[groan]',
  '[snort]',
  '[shush]',
  '[clear throat]'
]);

function maskPathValue(rawPath) {
  const str = String(rawPath || '');
  if (!str) return str;
  return str.replace(
    /((?:\/(?:home|Users)\/|\/mnt\/[a-zA-Z]\/Users\/|[a-zA-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)))([^\\/\s"'`]+)/gi,
    '$1<user>'
  );
}

function cleanDialogueText(text, options = {}) {
  if (!text) return '';
  let out = String(text)
    .replace(/\{\\[^}]+\}/g, '') // Remove ASS formatting tags e.g. {\b1}, {\b0}
    .replace(/\\N/g, ' ')        // Replace ASS line breaks with spaces
    .replace(/\[\s+/g, '[')      // Normalize bracket spacing e.g. [ chuckle ] -> [chuckle]
    .replace(/\s+\]/g, ']')
    .replace(/\s+/g, ' ')
    .trim();

  if (options && options.preserveParalinguisticTags) {
    // Normalize known Chatterbox paralinguistic tags to canonical lowercase form while preserving them intact
    out = out.replace(/\[(laugh|chuckle|cough|sigh|gasp|groan|snort|shush|clear\s+throat)\]/gi, (_, tag) => {
      return `[${tag.toLowerCase().replace(/\s+/g, ' ')}]`;
    });
  }
  return out;
}

/**
 * Determine whether a shot is a continuation visual sub-cut from applyMultiImagePacing
 * that shares the voiceover of its parent clause and should NOT trigger duplicate TTS synthesis.
 */
function isContinuationSubCut(shot, index, shots) {
  if (!shot) return true;
  if (shot.is_clause_start === false) return true;
  if (shot.audio && shot.audio.shared_from && !shot.audio.voiceover) return true;
  if (typeof shot.sub_cut_index === 'number' && shot.sub_cut_index > 1) return true;

  if (index > 0 && shot.sub_clause) {
    const prev = shots[index - 1];
    if (prev && shot.clause && prev.clause === shot.clause) {
      const sc = String(shot.sub_clause);
      if (
        /^Hook Cut [2-9]\//.test(sc) ||
        sc === 'Reaction / Punchline' ||
        sc === 'Key Action / Metaphor' ||
        sc === 'Consequence / Meme Reaction'
      ) {
        return true;
      }
    }
  }
  return false;
}

function getShotVoiceoverText(s, index, shots, allowNonAsciiFallback = true) {
  if (isContinuationSubCut(s, index, shots)) return null;
  if (allowNonAsciiFallback) {
    return (s.voice && s.voice.text)
      || s.dialogue
      || (s.audio && s.audio.voiceover)
      || (s.audio && s.audio.sub_text)
      || s.text
      || s.subtitles
      || null;
  }
  return (s.voice && s.voice.text)
    || s.dialogue
    || ((s.audio && s.audio.voiceover && !/[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\uff00-\uffef\u4e00-\u9faf]/.test(s.audio.voiceover)) ? s.audio.voiceover : null)
    || (s.audio && s.audio.sub_text)
    || s.vietnamese_subtitles
    || (s.audio && s.audio.voiceover)
    || s.text
    || s.subtitles
    || null;
}

function isNonSpokenMarker(text, storyboardData = null) {
  if (!text || typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^\[?\s*(?:end of episode|outro|credits)\s*\]?$/i.test(trimmed)) {
    return true;
  }
  const customMarkers = storyboardData && storyboardData.voice && Array.isArray(storyboardData.voice.skip_markers)
    ? storyboardData.voice.skip_markers
    : [];
  for (const marker of customMarkers) {
    if (typeof marker === 'string' && marker.trim() && trimmed.toLowerCase().includes(marker.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

function resolveSafeAudioFile(outDir, filename) {
  const target = path.resolve(outDir, filename);
  if (!config.isPathContained(outDir, target)) {
    throw new Error(`Unsafe audio output path outside audio directory: ${target}`);
  }
  return target;
}

function resolveEpisodeAudioDir(storyboardData, sbPath = null, options = {}, defaultName = 'shorts') {
  const baseName = sbPath ? path.basename(sbPath, '.json') : '';
  const rawEpisodeName = (storyboardData && storyboardData.series_id) ||
    (storyboardData && storyboardData.project && storyboardData.project.id ? storyboardData.project.id : '') ||
    (storyboardData && storyboardData.project_name) ||
    baseName ||
    (storyboardData && storyboardData.series ? `ep${String(storyboardData.episode || 1).padStart(2, '0')}` : '') ||
    defaultName;
  const episodeName = config.sanitizeIdentifier(String(rawEpisodeName), defaultName);

  const audioRoot = (options && options.audioDir) ? path.resolve(options.audioDir) : config.AUDIO_DIR;
  const outDir = path.resolve(audioRoot, episodeName);
  if (!config.isPathContained(audioRoot, outDir)) {
    throw new Error(`Unsafe audio output directory outside AUDIO_DIR: ${outDir}`);
  }
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  return { episodeName, outDir, audioRoot };
}

function probeAudioDuration(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return 0;
    const winPath = config.toWinPath(filePath);
    const out = lifecycle.runExecFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      winPath
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: lifecycle.getFfprobeTimeoutMs() }).trim();
    const val = parseFloat(out);
    return (!isNaN(val) && val > 0) ? Math.round(val * 100) / 100 : 0;
  } catch {
    return 0;
  }
}

/**
 * Compute a deterministic fingerprint for a local reference audio file.
 * @param {string|null} refAudioPath
 * @returns {string}
 */
function computeRefAudioFingerprint(refAudioPath) {
  if (!refAudioPath || typeof refAudioPath !== 'string') return '';
  const resolved = path.resolve(refAudioPath);
  if (!fs.existsSync(resolved)) return `${resolved}:missing`;
  try {
    const stat = fs.statSync(resolved);
    const digest = crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex').slice(0, 16);
    return `${resolved}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${digest}`;
  } catch {
    return `${resolved}:unreadable`;
  }
}

function resolveSafeRefAudio(rawRef, projectDir = config.PROJECT_DIR, providerLabel = 'TTS') {
  if (!rawRef || typeof rawRef !== 'string' || !rawRef.trim()) return null;
  const trimmed = rawRef.trim();
  if (trimmed.includes('\0') || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    throw new Error(`Unsafe ${providerLabel} ref_audio path rejected: "${trimmed}"`);
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(projectDir, trimmed);
}

function forwardSubprocessStderr(err) {
  if (!err || !err.stderr) return;
  const text = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : String(err.stderr);
  if (text.trim()) {
    process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
  }
}

/**
 * Compute deterministic SHA-256 content hash for a TTS shot across provider, model, backend,
 * text, voice/profile, speed/temperature/seed, reference audio/text, and studio EQ.
 */
function computeTtsShotHash({
  provider = '',
  model = '',
  backend = '',
  text = '',
  voice = '',
  profile = '',
  language = '',
  langCode = '',
  instruct = '',
  voiceDesign = '',
  speed = null,
  temperature = null,
  seed = null,
  refAudioFingerprint = '',
  refText = '',
  studioEq = null,
  preserveTags = false
} = {}) {
  const normNum = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const normLang = language ? String(language).trim().toLowerCase() : '';
  const normLangCode = langCode ? String(langCode).trim().toLowerCase() : '';
  const normInstruct = String(instruct || voiceDesign || '').trim();
  const payload = {
    v: 2,
    provider: String(provider || '').trim().toLowerCase(),
    model: String(model || '').trim().toLowerCase(),
    backend: String(backend || '').trim().toLowerCase(),
    text: cleanDialogueText(String(text || ''), { preserveParalinguisticTags: preserveTags }),
    voice: voice ? String(voice).trim() : '',
    profile: profile ? String(profile).trim() : '',
    speed: normNum(speed),
    temperature: normNum(temperature),
    seed: normNum(seed),
    refAudioFingerprint: refAudioFingerprint ? String(refAudioFingerprint) : '',
    refText: refText ? String(refText).trim() : '',
    studioEq: studioEq === null || studioEq === undefined ? null : Boolean(studioEq),
    ...(normLang ? { language: normLang } : {}),
    ...(normLangCode ? { langCode: normLangCode } : {}),
    ...(normInstruct ? { instruct: normInstruct } : {})
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Determine whether a cached TTS audio file can be skipped.
 * Skips ONLY when the output audio exists (> 2000 bytes) AND its sidecar `.voice_<shotId>.hash` matches.
 */
function shouldSkipCachedTts(destFile, hashFile, contentHash) {
  if (!destFile || !fs.existsSync(destFile)) {
    return { skip: false, reason: 'missing' };
  }
  const size = fs.statSync(destFile).size;
  if (size <= 2000) {
    return { skip: false, reason: 'file_too_small', size };
  }
  if (!hashFile || !fs.existsSync(hashFile)) {
    return { skip: false, reason: 'hash_missing', size };
  }
  const storedHash = fs.readFileSync(hashFile, 'utf8').trim();
  if (storedHash !== contentHash) {
    return { skip: false, reason: 'content_hash_changed', size };
  }
  return { skip: true, reason: 'valid_cached', size };
}

function hashFileMd5(filePath) {
  return crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
}

function collectOtherShotAudioHashes(shots = [], includedEntries = [], outDir) {
  const seenHashes = new Set();
  if (!Array.isArray(shots) || !outDir) return seenHashes;
  const includedIds = new Set(includedEntries.map(e => e && e.shotId).filter(Boolean));
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    if (!s || isContinuationSubCut(s, i, shots)) continue;
    const rawSId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const sId = config.sanitizeIdentifier(String(rawSId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (includedIds.has(sId)) continue;
    const existingFile = resolveSafeAudioFile(outDir, `voice_${sId}.mp3`);
    if (fs.existsSync(existingFile) && fs.statSync(existingFile).size > 2000) {
      seenHashes.add(hashFileMd5(existingFile));
    }
  }
  return seenHashes;
}

/**
 * Enforce anti-voice-doubling MD5 uniqueness across synthesized shot audio files.
 * Fails closed if two distinct shots produce byte-identical audio.
 *
 * @param {Array<{ shotId: string, file: string, text?: string }>} entries
 * @param {Set<string>} [seenHashes]
 * @param {string} [providerLabel='TTS']
 * @returns {Map<string, string>} map of shotId -> md5 hex
 */
function assertUniqueAudioHashes(entries = [], seenHashes = new Set(), providerLabel = 'TTS') {
  const hashToShot = new Map();
  const shotToHash = new Map();

  for (const entry of entries) {
    if (!entry || !entry.file || !fs.existsSync(entry.file)) continue;
    const size = fs.statSync(entry.file).size;
    if (size <= 2000) continue;
    const md5 = hashFileMd5(entry.file);
    const prevShot = hashToShot.get(md5);
    if (prevShot && prevShot !== entry.shotId) {
      const err = new Error(
        `[${providerLabel} Anti-Doubling Guard] Duplicate audio MD5 (${md5.slice(0, 10)}) detected between "${prevShot}" and "${entry.shotId}". Halting synthesis.`
      );
      err.code = 'TTS_DUPLICATE_AUDIO';
      err.duplicateHash = md5;
      err.shotIds = [prevShot, entry.shotId];
      throw err;
    }
    if (!prevShot && seenHashes.has(md5)) {
      const err = new Error(
        `[${providerLabel} Anti-Doubling Guard] Duplicate audio MD5 (${md5.slice(0, 10)}) detected on "${entry.shotId}" matching another shot in this storyboard. Halting synthesis.`
      );
      err.code = 'TTS_DUPLICATE_AUDIO';
      err.duplicateHash = md5;
      err.shotIds = [entry.shotId];
      throw err;
    }
    hashToShot.set(md5, entry.shotId);
    shotToHash.set(entry.shotId, md5);
    seenHashes.add(md5);
  }

  return shotToHash;
}

/**
 * Build a structured, agent-actionable, JSON-serializable missing-dependency error for optional TTS engines.
 */
function buildMissingTtsDepError({
  provider = 'unknown',
  missing_package = null,
  install_cmd = null,
  env_var = null,
  fallback_suggestion = null,
  python_bin = null,
  message = null
} = {}) {
  const normProvider = String(provider || 'unknown').trim().toLowerCase();
  const maskedPy = python_bin ? maskPathValue(python_bin) : null;
  const resolvedMsg = message || (
    `TTS provider "${normProvider}" requires missing dependency "${missing_package || normProvider}"` +
    (maskedPy ? ` in ${maskedPy}` : '') +
    (install_cmd ? `. Install opt-in with: ${install_cmd}` : '') +
    (env_var ? ` (or set ${env_var} / VIDEOGEN_TTS_PYTHON in .env)` : '') +
    (fallback_suggestion ? `. Fallback: ${fallback_suggestion}` : '')
  );

  const err = new Error(resolvedMsg);
  err.name = 'TtsMissingDependencyError';
  err.ok = false;
  err.code = 'TTS_MISSING_DEP';
  err.provider = normProvider;
  err.missing_package = missing_package || normProvider;
  err.install_cmd = install_cmd || null;
  err.env_var = env_var || 'VIDEOGEN_TTS_PYTHON';
  err.fallback_suggestion = fallback_suggestion || 'Set "tts": false (silent-cinema) or switch voice.provider to an installed engine.';
  if (maskedPy) {
    err.python_bin = maskedPy;
  }

  err.toJSON = function toJSON() {
    return {
      ok: false,
      code: this.code,
      provider: this.provider,
      missing_package: this.missing_package,
      install_cmd: this.install_cmd,
      env_var: this.env_var,
      fallback_suggestion: this.fallback_suggestion,
      ...(this.python_bin ? { python_bin: this.python_bin } : {}),
      message: this.message
    };
  };

  return err;
}

function isTtsMissingDepError(err) {
  return Boolean(err && err.code === 'TTS_MISSING_DEP');
}

/**
 * Fast, bounded, read-only Python interpreter & module probe. Never installs anything.
 */
function checkPythonModuleAvailable(pythonBin, importNames = [], options = {}) {
  const names = Array.isArray(importNames) ? importNames.filter(Boolean) : [importNames].filter(Boolean);
  if (options && typeof options.checkPythonPkg === 'function') {
    for (const mod of names) {
      if (options.checkPythonPkg(pythonBin, mod)) {
        return { ok: true, pythonMissing: false, matchedModule: mod, missingModule: null };
      }
    }
    return { ok: false, pythonMissing: false, matchedModule: null, missingModule: names[0] || null };
  }

  const spawnFn = (options && typeof options.spawnSyncFn === 'function') ? options.spawnSyncFn : spawnSync;
  const timeout = (options && options.timeout) || 2500;

  if (names.length === 0) {
    return { ok: true, pythonMissing: false, matchedModule: null, missingModule: null };
  }

  const script = `import importlib.util, sys; mods = ${JSON.stringify(names)}; sys.exit(0 if any(importlib.util.find_spec(m) for m in mods) else 1)`;
  try {
    const res = spawnFn(pythonBin, ['-c', script], {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'ignore', 'ignore']
    });
    if (res && res.error && res.error.code === 'ENOENT') {
      return { ok: false, pythonMissing: true, matchedModule: null, missingModule: 'python' };
    }
    if (res && res.status === 0) {
      return { ok: true, pythonMissing: false, matchedModule: names[0], missingModule: null };
    }
    return { ok: false, pythonMissing: false, matchedModule: null, missingModule: names[0] };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, pythonMissing: true, matchedModule: null, missingModule: 'python' };
    }
    return { ok: false, pythonMissing: false, matchedModule: null, missingModule: names[0] };
  }
}

/**
 * Inspect an error thrown by a Python TTS subprocess for structured `VIDEOGEN_TTS_ERROR_JSON:`
 * payloads, ENOENT missing Python binary, or ModuleNotFoundError.
 */
function parseStructuredPythonTtsError(err, providerMeta = {}, pythonBin = null) {
  if (!err) return null;
  if (isTtsMissingDepError(err)) return err;

  const stderrStr = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : String(err.stderr || '');
  const stdoutStr = Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : String(err.stdout || '');
  const combined = `${stderrStr}\n${stdoutStr}\n${err.message || ''}`;

  const markerMatch = combined.match(/VIDEOGEN_TTS_ERROR_JSON:(\{[^\r\n]+\})/);
  if (markerMatch) {
    try {
      const payload = JSON.parse(markerMatch[1]);
      if (payload && payload.code === 'TTS_MISSING_DEP') {
        return buildMissingTtsDepError({
          provider: payload.provider || providerMeta.id,
          missing_package: payload.missing_package || providerMeta.missing_package,
          install_cmd: payload.install_cmd || providerMeta.fix_command,
          env_var: payload.env_var || providerMeta.python_env_key || 'VIDEOGEN_TTS_PYTHON',
          fallback_suggestion: payload.fallback_suggestion || providerMeta.fallback_suggestion,
          python_bin: pythonBin,
          message: payload.message || null
        });
      }
      if (payload && payload.message) {
        const structuredErr = new Error(payload.message);
        structuredErr.ok = false;
        structuredErr.code = payload.code || 'TTS_ENGINE_ERROR';
        structuredErr.provider = payload.provider || providerMeta.id || 'unknown';
        if (payload.fallback_suggestion) structuredErr.fallback_suggestion = payload.fallback_suggestion;
        structuredErr.toJSON = () => ({ ...payload, ok: false });
        return structuredErr;
      }
    } catch {}
  }

  if (err.code === 'ENOENT' || /spawn\s+\S+\s+ENOENT/i.test(combined)) {
    return buildMissingTtsDepError({
      provider: providerMeta.id || 'unknown',
      missing_package: 'python',
      install_cmd: providerMeta.fix_command || (providerMeta.requirements_file ? `pip install -r ${providerMeta.requirements_file}` : null),
      env_var: providerMeta.python_env_key || 'VIDEOGEN_TTS_PYTHON',
      fallback_suggestion: providerMeta.fallback_suggestion || 'Install Python 3.10+ or set "tts": false (silent-cinema).',
      python_bin: pythonBin,
      message: `Python executable not found (${maskPathValue(pythonBin || 'python3')}) for TTS provider "${providerMeta.id || 'unknown'}".`
    });
  }

  const modMatch = combined.match(/ModuleNotFoundError:\s+No module named ['"]([^'"]+)['"]/i);
  if (modMatch) {
    return buildMissingTtsDepError({
      provider: providerMeta.id || 'unknown',
      missing_package: modMatch[1],
      install_cmd: providerMeta.fix_command || (providerMeta.requirements_file ? `pip install -r ${providerMeta.requirements_file}` : null),
      env_var: providerMeta.python_env_key || 'VIDEOGEN_TTS_PYTHON',
      fallback_suggestion: providerMeta.fallback_suggestion,
      python_bin: pythonBin
    });
  }

  return null;
}

/**
 * Sync clause-indexed audio alias (voice_clause_XXX.mp3 <-> voice_shot_YYY.mp3)
 * and assemble master_voice_clauses.wav / master_voice_tight.wav for static cut composition.
 */
function buildMasterClauseAudio(storyboardData, outDir, sbPath = null, options = {}) {
  if (!storyboardData || !outDir || !fs.existsSync(outDir)) return null;
  const shots = storyboardData.shots || [];
  if (shots.length === 0) return null;

  const clauseGroups = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    const rawShotId = s.id || `shot_${String(i + 1).padStart(2, '0')}`;
    const shotId = config.sanitizeIdentifier(String(rawShotId), `shot_${String(i + 1).padStart(2, '0')}`);
    if (!isContinuationSubCut(s, i, shots) || clauseGroups.length === 0) {
      const clauseNum = clauseGroups.length + 1;
      const rawClauseId = s.clause_id || (s.audio && s.audio.clause_id) || `clause_${String(clauseNum).padStart(3, '0')}`;
      const clauseId = config.sanitizeIdentifier(String(rawClauseId), `clause_${String(clauseNum).padStart(3, '0')}`);
      clauseGroups.push({
        clauseId,
        primaryShot: s,
        primaryShotId: shotId,
        subShots: [{ shot: s, shotId }]
      });
    } else {
      clauseGroups[clauseGroups.length - 1].subShots.push({ shot: s, shotId });
    }
  }

  const clauseAudioFiles = [];
  const clauseTimings = [];
  const shotDurations = {};
  let durationsUpdated = false;

  let requiredGroupsCount = 0;
  for (const group of clauseGroups) {
    const text = getShotVoiceoverText(group.primaryShot, 0, [group.primaryShot], false);
    if (!isNonSpokenMarker(text, storyboardData)) {
      requiredGroupsCount++;
    }
  }

  for (const group of clauseGroups) {
    const text = getShotVoiceoverText(group.primaryShot, 0, [group.primaryShot], false);
    const hasSpoken = !isNonSpokenMarker(text, storyboardData);
    if (!hasSpoken) continue;

    const shotFile = resolveSafeAudioFile(outDir, `voice_${group.primaryShotId}.mp3`);
    const clauseFile = resolveSafeAudioFile(outDir, `voice_${group.clauseId}.mp3`);

    let activeAudio = null;
    if (fs.existsSync(shotFile) && fs.statSync(shotFile).size > 0) {
      activeAudio = shotFile;
      try { fs.copyFileSync(shotFile, clauseFile); } catch {}
    } else if (fs.existsSync(clauseFile) && fs.statSync(clauseFile).size > 0) {
      activeAudio = clauseFile;
      try { fs.copyFileSync(clauseFile, shotFile); } catch {}
    }

    if (activeAudio && fs.statSync(activeAudio).size > 0) {
      clauseAudioFiles.push(activeAudio);

      const isFixedVideoTimeline = Boolean(
        (storyboardData.timeline && storyboardData.timeline.duration_per_shot_sec >= 8) ||
        (group.subShots.length === 1 && group.primaryShot.flow_prompt && group.primaryShot.duration_sec >= 8)
      );
      const measuredDur = probeAudioDuration(activeAudio);
      const groupShotsTiming = [];
      if (measuredDur > 0 && group.subShots.length > 0) {
        if (!isFixedVideoTimeline) {
          const currentTotal = group.subShots.reduce((sum, entry) => sum + (Number(entry.shot.duration) || 1.0), 0);
          if (currentTotal > 0 && Math.abs(currentTotal - measuredDur) > 0.05) {
            let allocated = 0;
            for (let k = 0; k < group.subShots.length; k++) {
              const { shot: sub, shotId: subId } = group.subShots[k];
              if (k === group.subShots.length - 1) {
                sub.duration = Math.max(0.2, Math.round((measuredDur - allocated) * 100) / 100);
              } else {
                const ratio = (Number(sub.duration) || 1.0) / currentTotal;
                const scaled = Math.max(0.2, Math.round(measuredDur * ratio * 100) / 100);
                sub.duration = scaled;
                allocated += scaled;
              }
              shotDurations[subId] = sub.duration;
              groupShotsTiming.push({ id: subId, duration: sub.duration });
            }
            durationsUpdated = true;
          } else {
            for (const { shot: sub, shotId: subId } of group.subShots) {
              const durVal = Number(sub.duration) || measuredDur;
              shotDurations[subId] = durVal;
              groupShotsTiming.push({ id: subId, duration: durVal });
            }
          }
        }
        for (let k = 0; k < group.subShots.length; k++) {
          const { shot: sub } = group.subShots[k];
          if (sub.audio) {
            sub.audio.file = activeAudio;
            sub.audio.voice_duration = measuredDur;
          }
        }
      }
      clauseTimings.push({
        clause_id: group.clauseId,
        primary_shot_id: group.primaryShotId,
        audio_file: activeAudio,
        measured_duration_sec: measuredDur,
        shots: groupShotsTiming
      });
    }
  }

  if (clauseAudioFiles.length !== requiredGroupsCount || clauseAudioFiles.length === 0) {
    console.warn(`    [!] Master audio build halted: Cần ${requiredGroupsCount} clause audio nhưng chỉ tìm thấy ${clauseAudioFiles.length}. Thiếu audio thoại cho một số phân cảnh!`);
    return null;
  }

  const concatListPath = path.join(outDir, 'concat_clauses.txt');
  const concatLines = clauseAudioFiles.map(f => {
    const winF = config.toWinPath(f).replace(/\\/g, '/').replace(/'/g, "'\\''");
    return `file '${winF}'`;
  });
  lifecycle.writeFileAtomically(concatListPath, concatLines.join('\n') + '\n', 'utf8');

  const masterClausesPath = path.join(outDir, 'master_voice_clauses.wav');
  const masterTightPath = path.join(outDir, 'master_voice_tight.wav');
  const masterVoicePath = path.join(outDir, 'master_voice.wav');
  const timingsPath = path.join(outDir, 'clause_timings.json');

  try {
    lifecycle.runExecFileSync('ffmpeg', [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', config.toWinPath(concatListPath),
      '-c:a', 'pcm_s16le',
      config.toWinPath(masterClausesPath)
    ], { stdio: 'ignore', timeout: lifecycle.getFfmpegTimeoutMs() });

    if (fs.existsSync(masterClausesPath)) {
      fs.copyFileSync(masterClausesPath, masterTightPath);
      fs.copyFileSync(masterClausesPath, masterVoicePath);
      storyboardData.audio_master = masterClausesPath;
      console.log(`[✓] Đã ghép nối master clause audio (${clauseAudioFiles.length} clauses): ${masterClausesPath}`);
    }
  } catch (err) {
    console.warn(`    [!] Không thể ghép master_voice_clauses.wav qua ffmpeg: ${err.message}`);
  }

  try {
    const timingsPayload = {
      generated_at: new Date().toISOString(),
      audio_master: fs.existsSync(masterClausesPath) ? masterClausesPath : null,
      clauses: clauseTimings,
      shot_durations: shotDurations
    };
    lifecycle.writeFileAtomically(timingsPath, JSON.stringify(timingsPayload, null, 2), 'utf8');
  } catch (err) {
    console.warn(`    [!] Could not write clause_timings.json sidecar: ${err.message}`);
  }

  const writeBackDurations = Boolean(options && options.writeBackDurations === true);
  if (writeBackDurations && durationsUpdated && sbPath && typeof sbPath === 'string' && fs.existsSync(sbPath)) {
    try {
      lifecycle.writeFileAtomically(sbPath, JSON.stringify(storyboardData, null, 2), 'utf8');
    } catch {}
  }

  return fs.existsSync(masterClausesPath) ? masterClausesPath : null;
}

module.exports = {
  PARALINGUISTIC_TAGS,
  maskPathValue,
  cleanDialogueText,
  isContinuationSubCut,
  getShotVoiceoverText,
  isNonSpokenMarker,
  resolveSafeAudioFile,
  resolveSafeRefAudio,
  forwardSubprocessStderr,
  resolveEpisodeAudioDir,
  probeAudioDuration,
  computeRefAudioFingerprint,
  computeTtsShotHash,
  shouldSkipCachedTts,
  hashFileMd5,
  collectOtherShotAudioHashes,
  assertUniqueAudioHashes,
  buildMissingTtsDepError,
  isTtsMissingDepError,
  checkPythonModuleAvailable,
  parseStructuredPythonTtsError,
  buildMasterClauseAudio
};

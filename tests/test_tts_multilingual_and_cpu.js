'use strict';

/**
 * PR-3 Verification Suite: OmniVoice (600+ langs zero-shot & Voice Design),
 * Qwen3-TTS (VoiceDesign / CustomVoice / Base), and Kokoro-82M (0-VRAM CPU fallback
 * replacing legacy kokoro -> f5-tts alias redirect).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const tts = require('../engine/tts');
const ttsProviders = require('../engine/tts_providers');
const ttsHelpers = require('../engine/tts_providers/helpers');
const omnivoiceProvider = require('../engine/tts_providers/omnivoice');
const qwen3Provider = require('../engine/tts_providers/qwen3_tts');
const kokoroProvider = require('../engine/tts_providers/kokoro');
const plannedMod = require('../engine/tts_providers/planned');
const initMod = require('../engine/init');
const planMod = require('../engine/plan');
const validator = require('../engine/storyboard_validator');
const doctor = require('../engine/doctor');

const PROJECT_DIR = config.PROJECT_DIR;
const VIDEOGEN_BIN = path.join(PROJECT_DIR, 'videogen');
const PY_CMD = process.platform === 'win32' ? 'python' : 'python3';

console.log('=== RUNNING PR-3 OMNIVOICE, QWEN3-TTS & KOKORO-82M TEST SUITE ===\n');

function createSyntheticMp3(outPath, durationSec = 1.2, freq = 440) {
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${durationSec}`,
    '-ar', '24000', '-ac', '1', '-b:a', '96k',
    outPath
  ], { stdio: 'ignore', timeout: 30000 });
}

function createSyntheticWav(outPath, durationSec = 0.6, freq = 440) {
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${durationSec}`,
    '-ar', '24000', '-ac', '1',
    outPath
  ], { stdio: 'ignore', timeout: 30000 });
}

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd: PROJECT_DIR,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...envOverrides }
  });
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pr3-tts-'));

  try {
    // =========================================================================
    // Test 1: Registration, Metadata, Legacy Alias Replacement & Zero Planned Backlog
    // =========================================================================
    console.log('Test 1: Registration, metadata, legacy kokoro alias replacement & providers --json...');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must stay at 0 npm runtime dependencies');
    assert.deepStrictEqual(plannedMod.PLANNED_TTS_PROVIDERS, [], 'PLANNED_TTS_PROVIDERS must be empty after PR-3 promotion');
    assert.deepStrictEqual(ttsProviders.getPlannedTtsProviderIds(), [], 'No built-in TTS provider should remain unimplemented');

    const omniSpec = ttsProviders.getTtsProvider('omnivoice');
    const qwenSpec = ttsProviders.getTtsProvider('qwen3-tts');
    const kokoroSpec = ttsProviders.getTtsProvider('kokoro');

    assert.strictEqual(omniSpec.implemented, true);
    assert.strictEqual(omniSpec.license, 'Apache-2.0');
    assert.strictEqual(omniSpec.default_model, 'k2-fsa/OmniVoice');
    assert.strictEqual(omniSpec.capabilities.voice_cloning, true);
    assert.strictEqual(omniSpec.capabilities.voice_design, true);

    assert.strictEqual(qwenSpec.implemented, true);
    assert.strictEqual(qwenSpec.license, 'Apache-2.0');
    assert.strictEqual(qwenSpec.default_model, 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice');
    assert.strictEqual(qwenSpec.capabilities.voice_cloning, true);
    assert.strictEqual(qwenSpec.capabilities.voice_design, true);

    assert.strictEqual(kokoroSpec.implemented, true);
    assert.strictEqual(kokoroSpec.license, 'Apache-2.0');
    assert.strictEqual(kokoroSpec.mode, 'local-cpu');
    assert.strictEqual(kokoroSpec.recommended, 'en_cpu_fallback');
    assert.strictEqual(kokoroSpec.default_backend, 'cpu');
    assert.strictEqual(kokoroSpec.capabilities.onnx_cpu, true);

    // Real kokoro resolves directly (not redirected to f5-tts), while f5/f5tts remain aliases to f5-tts
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'kokoro' } }, {}), 'kokoro');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'omnivoice' } }, {}), 'omnivoice');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'qwen3-tts' } }, {}), 'qwen3-tts');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'f5' } }, {}), 'f5-tts');
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'f5tts' } }, {}), 'f5-tts');
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'omnivoice' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'qwen3-tts' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'kokoro' } }, {}), false);

    // Verify CLI ./videogen providers --json reports all 7 implemented TTS engines
    const provCli = runCli(['providers', '--json']);
    assert.strictEqual(provCli.status, 0, `./videogen providers --json failed: ${provCli.stderr}`);
    const provJson = JSON.parse(provCli.stdout);
    for (const id of ['vieneu', 'chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'f5-tts', 'elevenlabs', 'none']) {
      const entry = provJson.domains.tts.find(t => t.id === id);
      assert.ok(entry && entry.implemented === true, `providers --json must list "${id}" as implemented: true`);
    }
    console.log('  [PASS] Registration, metadata & providers --json verified.\n');

    // =========================================================================
    // Test 2: provider: "auto" Routing (CPU English -> Kokoro, Multi -> OmniVoice)
    // =========================================================================
    console.log('Test 2: provider: "auto" routing for EN CPU (kokoro), EN GPU (chatterbox), VI (vieneu), multi (omnivoice)...');

    // Unset provider preserves legacy 'vieneu' default
    assert.strictEqual(
      tts.resolveTtsProvider({ voice: { language: 'multi' } }, {}, { gpuAvailable: true, checkPythonPkg: () => true }),
      'vieneu'
    );

    // EN CPU + kokoro installed -> kokoro
    const autoEnCpuKokoro = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: false, checkPythonPkg: (_, mod) => mod === 'kokoro' }
    );
    assert.strictEqual(autoEnCpuKokoro.provider, 'kokoro');
    assert.strictEqual(autoEnCpuKokoro.ready, true);

    // EN CPU + nothing installed -> recommends kokoro (0-VRAM CPU fallback)
    const autoEnCpuRec = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: false, checkPythonPkg: () => false, renderCdpOnline: false }
    );
    assert.strictEqual(autoEnCpuRec.provider, 'kokoro');
    assert.strictEqual(autoEnCpuRec.ready, false);

    // EN GPU + chatterbox installed -> chatterbox
    const autoEnGpuCb = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: true, checkPythonPkg: (_, mod) => mod === 'chatterbox' }
    );
    assert.strictEqual(autoEnGpuCb.provider, 'chatterbox');
    assert.strictEqual(autoEnGpuCb.ready, true);

    // Multilingual + omnivoice installed -> omnivoice
    const autoMultiOmni = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'multi' } },
      {},
      { gpuAvailable: true, checkPythonPkg: (_, mod) => mod === 'omnivoice' }
    );
    assert.strictEqual(autoMultiOmni.provider, 'omnivoice');
    assert.strictEqual(autoMultiOmni.ready, true);

    // Multilingual + GPU + nothing installed -> recommends omnivoice
    const autoMultiGpuRec = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'ja' } },
      {},
      { gpuAvailable: true, checkPythonPkg: () => false, renderCdpOnline: false }
    );
    assert.strictEqual(autoMultiGpuRec.provider, 'omnivoice');
    assert.strictEqual(autoMultiGpuRec.ready, false);

    // Multilingual + CPU + nothing installed -> recommends kokoro
    const autoMultiCpuRec = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'fr' } },
      {},
      { gpuAvailable: false, checkPythonPkg: () => false, renderCdpOnline: false }
    );
    assert.strictEqual(autoMultiCpuRec.provider, 'kokoro');
    assert.strictEqual(autoMultiCpuRec.ready, false);

    // Chinese + qwen3-tts installed -> qwen3-tts
    const autoZhQwen = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'zh' } },
      {},
      { gpuAvailable: true, checkPythonPkg: (_, mod) => mod === 'qwen_tts' }
    );
    assert.strictEqual(autoZhQwen.provider, 'qwen3-tts');
    assert.strictEqual(autoZhQwen.ready, true);

    // Vietnamese + vieneu absent + omnivoice ready -> omnivoice fallback
    const autoViOmni = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'vi' } },
      {},
      { gpuAvailable: true, checkPythonPkg: (_, mod) => mod === 'omnivoice' }
    );
    assert.strictEqual(autoViOmni.provider, 'omnivoice');
    assert.strictEqual(autoViOmni.ready, true);
    console.log('  [PASS] provider: "auto" routing verified.\n');

    // =========================================================================
    // Test 3: ./videogen init --tts <engine>, validate --json & plan --json
    // =========================================================================
    console.log('Test 3: init, validate & plan for omnivoice, qwen3-tts, and kokoro...');
    for (const cfg of [
      { tts: 'omnivoice', lang: 'multi', expectedPkg: 'omnivoice', expectedEnv: 'OMNIVOICE_PYTHON' },
      { tts: 'qwen3-tts', lang: 'en', expectedPkg: 'qwen-tts', expectedEnv: 'QWEN3_TTS_PYTHON' },
      { tts: 'kokoro', lang: 'en', expectedPkg: 'kokoro', expectedEnv: 'KOKORO_PYTHON' }
    ]) {
      const outPath = path.join(tmpDir, `init_${cfg.tts.replace(/[^a-z0-9]/g, '_')}.json`);
      const initRes = initMod.initProject({
        slug: `starter_${cfg.tts.replace(/[^a-z0-9]/g, '_')}`,
        lang: cfg.lang,
        visual: 'gemini',
        tts: cfg.tts,
        aspect: '9:16',
        platforms: 'stage_only',
        out: outPath,
        projectDir: PROJECT_DIR,
        manageEnv: false
      });
      assert.strictEqual(initRes.ok, true);

      const valCli = runCli(['validate', outPath, '--json']);
      assert.strictEqual(valCli.status, 0, `validate failed for ${cfg.tts}: ${valCli.stdout}\n${valCli.stderr}`);
      const valJson = JSON.parse(valCli.stdout);
      assert.strictEqual(valJson.ok, true);
      assert.strictEqual(valJson.errors.length, 0);
      assert.strictEqual(valJson.warnings.length, 0, `Expected 0 warnings for init --tts ${cfg.tts}, got: ${JSON.stringify(valJson.warnings)}`);

      const planMissing = await planMod.planStoryboard(outPath, {
        projectDir: PROJECT_DIR,
        env: { GEMINI_API_KEY: 'sample_key_placeholder' },
        checkPythonPkg: () => false
      });
      assert.strictEqual(planMissing.readiness, 'needs_setup');
      const req = planMissing.requirements.find(r => r.id === `tts:${cfg.tts}`);
      assert.ok(req && req.status === 'missing_dep');
      assert.strictEqual(req.missing_package, cfg.expectedPkg);
      assert.strictEqual(req.env_var, cfg.expectedEnv);
      assert.strictEqual(req.install_cmd, `pip install -r requirements/${cfg.tts}.txt`);

      const planReady = await planMod.planStoryboard(outPath, {
        projectDir: PROJECT_DIR,
        env: { GEMINI_API_KEY: 'sample_key_placeholder' },
        checkPythonPkg: () => true
      });
      assert.strictEqual(planReady.readiness, 'ready');
    }

    // Channel preset TTS override must not leak provider-specific fields across different TTS engines
    const cbPreset = {
      voice: {
        provider: 'chatterbox',
        model: 'turbo',
        voice_design: 'wrong_design',
        speaker: 'WrongSpeaker',
        instruct: 'wrong_instruct',
        voice: 'WrongVoice',
        profile: 'wrong_profile'
      },
      voice_profiles: { narrator: { voice: 'ForeignVoice', speed: 1.2 } }
    };
    const omniFromCb = initMod.buildStarterStoryboard({ slug: 'omni_over_cb', lang: 'multi', visual: 'gemini', tts: 'omnivoice', preset: cbPreset });
    assert.strictEqual(omniFromCb.storyboard.voice.model, 'k2-fsa/OmniVoice');
    assert.notStrictEqual(omniFromCb.storyboard.voice.voice_design, 'wrong_design');

    const qwenFromCb = initMod.buildStarterStoryboard({ slug: 'qwen_over_cb', lang: 'en', visual: 'gemini', tts: 'qwen3-tts', preset: cbPreset });
    assert.strictEqual(qwenFromCb.storyboard.voice.model, 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice');
    assert.strictEqual(qwenFromCb.storyboard.voice.speaker, 'Vivian');
    assert.notStrictEqual(qwenFromCb.storyboard.voice.instruct, 'wrong_instruct');

    const kokoroFromVn = initMod.buildStarterStoryboard({
      slug: 'kokoro_over_vn',
      lang: 'en',
      visual: 'gemini',
      tts: 'kokoro',
      preset: { voice: { provider: 'vieneu', voice: 'ForeignPresetVoice', profile: 'vn_custom' } }
    });
    assert.strictEqual(kokoroFromVn.storyboard.voice.voice, 'af_heart');

    const vnFromCb = initMod.buildStarterStoryboard({ slug: 'vn_over_cb', lang: 'vi', visual: 'gemini', tts: 'vieneu', preset: cbPreset });
    assert.strictEqual(vnFromCb.storyboard.voice.profile, 'default');

    const elFromCb = initMod.buildStarterStoryboard({ slug: 'el_over_cb', lang: 'en', visual: 'gemini', tts: 'elevenlabs', preset: cbPreset });
    assert.strictEqual(elFromCb.storyboard.voice_profiles.narrator.voice, 'Brian');

    // Same-provider presets still inherit provider-specific fields
    const omniSamePreset = initMod.buildStarterStoryboard({
      slug: 'omni_same',
      lang: 'vi',
      visual: 'gemini',
      tts: 'omnivoice',
      preset: { voice: { provider: 'omnivoice', model: 'splendor1811/omnivoice-vietnamese', voice_design: 'calm narrator' } }
    });
    assert.strictEqual(omniSamePreset.storyboard.voice.model, 'splendor1811/omnivoice-vietnamese');
    assert.strictEqual(omniSamePreset.storyboard.voice.voice_design, 'calm narrator');

    const qwenSamePreset = initMod.buildStarterStoryboard({
      slug: 'qwen_same',
      lang: 'en',
      visual: 'gemini',
      tts: 'qwen3-tts',
      preset: { voice: { provider: 'qwen3-tts', model: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', speaker: 'Ryan', instruct: 'crisp' } }
    });
    assert.strictEqual(qwenSamePreset.storyboard.voice.model, 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign');
    assert.strictEqual(qwenSamePreset.storyboard.voice.speaker, 'Ryan');
    assert.strictEqual(qwenSamePreset.storyboard.voice.instruct, 'crisp');

    const kokoroSamePreset = initMod.buildStarterStoryboard({
      slug: 'kokoro_same',
      lang: 'en',
      visual: 'gemini',
      tts: 'kokoro',
      preset: { voice: { provider: 'kokoro', voice: 'bf_emma' } }
    });
    assert.strictEqual(kokoroSamePreset.storyboard.voice.voice, 'bf_emma');
    console.log('  [PASS] init, validate & plan verified for all 3 engines.\n');

    // =========================================================================
    // Test 4: Structured TTS_MISSING_DEP Errors & Cache Key Differentiation
    // =========================================================================
    console.log('Test 4: Structured TTS_MISSING_DEP errors & SHA-256 cache-key differentiation...');
    for (const c of [
      { id: 'omnivoice', pkg: 'omnivoice', envKey: 'OMNIVOICE_PYTHON' },
      { id: 'qwen3-tts', pkg: 'qwen-tts', envKey: 'QWEN3_TTS_PYTHON' },
      { id: 'kokoro', pkg: 'kokoro', envKey: 'KOKORO_PYTHON' }
    ]) {
      await assert.rejects(
        () => tts.generateAllVoices({
          project_name: `miss_${c.id.replace(/[^a-z0-9]/g, '_')}`,
          voice: { provider: c.id, language: 'en' },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Missing dep check.' } }]
        }, null, null, {
          audioDir: tmpDir,
          checkPythonPkg: () => false
        }),
        (err) => tts.isTtsMissingDepError(err)
          && err.provider === c.id
          && err.missing_package === c.pkg
          && err.install_cmd === `pip install -r requirements/${c.id}.txt`
          && err.env_var === c.envKey
          && typeof err.toJSON === 'function'
          && err.toJSON().code === 'TTS_MISSING_DEP',
        `Expected structured TTS_MISSING_DEP for ${c.id}`
      );
    }

    // Cache key differentiation across model, voice_design/instruct, speaker/voice, device, language/lang_code
    const baseHash = ttsHelpers.computeTtsShotHash({
      provider: 'omnivoice',
      model: 'k2-fsa/OmniVoice',
      backend: 'cuda',
      text: 'Hello world.',
      language: 'en',
      instruct: 'female, warm narrator'
    });
    const diffModelHash = ttsHelpers.computeTtsShotHash({
      provider: 'omnivoice',
      model: 'splendor1811/omnivoice-vietnamese',
      backend: 'cuda',
      text: 'Hello world.',
      language: 'en',
      instruct: 'female, warm narrator'
    });
    const diffDesignHash = ttsHelpers.computeTtsShotHash({
      provider: 'omnivoice',
      model: 'k2-fsa/OmniVoice',
      backend: 'cuda',
      text: 'Hello world.',
      language: 'en',
      instruct: 'male, deep narrator'
    });
    const diffDeviceHash = ttsHelpers.computeTtsShotHash({
      provider: 'omnivoice',
      model: 'k2-fsa/OmniVoice',
      backend: 'cpu',
      text: 'Hello world.',
      language: 'en',
      instruct: 'female, warm narrator'
    });
    const diffLangHash = ttsHelpers.computeTtsShotHash({
      provider: 'omnivoice',
      model: 'k2-fsa/OmniVoice',
      backend: 'cuda',
      text: 'Hello world.',
      language: 'vi',
      instruct: 'female, warm narrator'
    });
    assert.strictEqual(new Set([baseHash, diffModelHash, diffDesignHash, diffDeviceHash, diffLangHash]).size, 5);

    const kokoroUs = ttsHelpers.computeTtsShotHash({ provider: 'kokoro', model: 'hexgrad/Kokoro-82M', backend: 'cpu', text: 'Hi.', voice: 'af_heart', langCode: 'a', speed: 1.0 });
    const kokoroUk = ttsHelpers.computeTtsShotHash({ provider: 'kokoro', model: 'hexgrad/Kokoro-82M', backend: 'cpu', text: 'Hi.', voice: 'af_heart', langCode: 'b', speed: 1.0 });
    const kokoroSpk = ttsHelpers.computeTtsShotHash({ provider: 'kokoro', model: 'hexgrad/Kokoro-82M', backend: 'cpu', text: 'Hi.', voice: 'am_adam', langCode: 'a', speed: 1.0 });
    assert.strictEqual(new Set([kokoroUs, kokoroUk, kokoroSpk]).size, 3);

    // Kokoro lang_code derivation helper
    assert.strictEqual(kokoroProvider.resolveKokoroLangCode({ language: 'en' }), 'a');
    assert.strictEqual(kokoroProvider.resolveKokoroLangCode({ language: 'en-US' }), 'a');
    assert.strictEqual(kokoroProvider.resolveKokoroLangCode({ language: 'en-GB' }), 'b');
    assert.strictEqual(kokoroProvider.resolveKokoroLangCode({ language: 'fr' }), 'f');
    assert.strictEqual(kokoroProvider.resolveKokoroLangCode({ language: 'ja' }), 'j');
    assert.strictEqual(kokoroProvider.resolveKokoroLangCode({ lang_code: 'b', language: 'en-US' }), 'b');

    // Invalid model / device fail closed
    assert.throws(() => omnivoiceProvider.resolveOmniVoiceModel({ model: '../escape' }), /Invalid OmniVoice model/i);
    assert.throws(() => omnivoiceProvider.resolveOmniVoiceDevice({ device: 'tpu' }), /Unsupported OmniVoice device/i);
    assert.throws(() => qwen3Provider.resolveQwen3Model({ model: '../escape' }), /Invalid Qwen3-TTS model/i);
    assert.throws(() => qwen3Provider.resolveQwen3Device({ device: 'tpu' }), /Unsupported Qwen3-TTS device/i);
    assert.throws(() => kokoroProvider.resolveKokoroDevice({ device: 'tpu' }), /Unsupported Kokoro device/i);
    console.log('  [PASS] Structured missing-dep errors & cache keys verified.\n');

    // =========================================================================
    // Test 5: Python py_compile, CLI --help, Argument Validation & Mock Synthesis
    // =========================================================================
    console.log('Test 5: Python py_compile, CLI --help, arg validation & mock synthesis execution...');
    const omniPy = path.join(PROJECT_DIR, 'engine', 'tts_providers', 'omnivoice_engine.py');
    const qwenPy = path.join(PROJECT_DIR, 'engine', 'tts_providers', 'qwen3_tts_engine.py');
    const kokoroPy = path.join(PROJECT_DIR, 'engine', 'tts_providers', 'kokoro_engine.py');

    for (const pyScript of [omniPy, qwenPy, kokoroPy]) {
      const comp = spawnSync(PY_CMD, ['-m', 'py_compile', pyScript], { encoding: 'utf8' });
      assert.strictEqual(comp.status, 0, `py_compile failed for ${path.basename(pyScript)}: ${comp.stderr}`);
      const helpRes = spawnSync(PY_CMD, [pyScript, '--help'], { encoding: 'utf8' });
      assert.strictEqual(helpRes.status, 0, `--help failed for ${path.basename(pyScript)}: ${helpRes.stderr}`);
      const noArgRes = spawnSync(PY_CMD, [pyScript], { encoding: 'utf8' });
      assert.strictEqual(noArgRes.status, 1, `Missing args must exit 1 for ${path.basename(pyScript)}`);
    }

    // Create shared lightweight Python stub directory (torch, soundfile, numpy-lite or real numpy, omnivoice, qwen_tts, kokoro)
    const stubDir = path.join(tmpDir, 'py_stubs');
    fs.mkdirSync(path.join(stubDir, 'omnivoice'), { recursive: true });
    fs.mkdirSync(path.join(stubDir, 'qwen_tts'), { recursive: true });
    fs.mkdirSync(path.join(stubDir, 'kokoro'), { recursive: true });

    const callLogFile = path.join(tmpDir, 'py_calls.jsonl');
    const fakeRefWav = path.join(tmpDir, 'ref_sample.wav');
    const fakeRefWavB = path.join(tmpDir, 'ref_sample_b.wav');
    createSyntheticWav(fakeRefWav, 0.5, 330);
    createSyntheticWav(fakeRefWavB, 0.5, 495);

    // Pure-stdlib soundfile stub writing valid PCM WAV (works even if numpy/soundfile are absent from system python)
    fs.writeFileSync(path.join(stubDir, 'soundfile.py'), [
      'import math, struct, wave',
      'def write(path, data, sr):',
      '    vals = data.tolist() if hasattr(data, "tolist") else list(data)',
      '    with wave.open(str(path), "wb") as wf:',
      '        wf.setnchannels(1)',
      '        wf.setsampwidth(2)',
      '        wf.setframerate(int(sr))',
      '        frames = bytearray()',
      '        for v in vals:',
      '            clamped = max(-1.0, min(1.0, float(v)))',
      '            frames.extend(struct.pack("<h", int(clamped * 32767)))',
      '        wf.writeframes(bytes(frames))'
    ].join('\n') + '\n', 'utf8');

    // Pure-stdlib numpy fallback only if host python lacks numpy; check first
    const hasHostNumpy = spawnSync(PY_CMD, ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0;
    if (!hasHostNumpy) {
      fs.writeFileSync(path.join(stubDir, 'numpy.py'), [
        'float32 = float',
        'class _Arr(list):',
        '    @property',
        '    def size(self): return len(self)',
        '    @property',
        '    def shape(self): return (len(self),)',
        '    def reshape(self, *_): return self',
        '    def tolist(self): return list(self)',
        'def asarray(x, dtype=None): return _Arr(list(x))',
        'def zeros(n, dtype=None): return _Arr([0.0] * int(n))',
        'def concatenate(seq):',
        '    out = _Arr()',
        '    for s in seq: out.extend(list(s))',
        '    return out'
      ].join('\n') + '\n', 'utf8');
    }

    fs.writeFileSync(path.join(stubDir, 'torch.py'), [
      'float16 = "float16"',
      'bfloat16 = "bfloat16"',
      'float32 = "float32"',
      'class _Cuda:',
      '    @staticmethod',
      '    def is_available(): return False',
      '    @staticmethod',
      '    def manual_seed_all(s): pass',
      'cuda = _Cuda()',
      'def manual_seed(s): pass'
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(path.join(stubDir, 'omnivoice', '__init__.py'), [
      'import json, math, os',
      'class OmniVoice:',
      '    sr = 24000',
      '    def __init__(self, model_id, **kwargs):',
      '        self.model_id = model_id',
      '        self.load_kwargs = kwargs',
      '    @classmethod',
      '    def from_pretrained(cls, model_id, device_map=None, dtype=None):',
      '        return cls(model_id, device_map=device_map, dtype=dtype)',
      '    def generate(self, text, language=None, ref_audio=None, ref_text=None, instruct=None, speed=None):',
      '        log_path = os.environ.get("VG_STUB_LOG")',
      '        if log_path:',
      '            with open(log_path, "a", encoding="utf-8") as f:',
      '                f.write(json.dumps({"engine": "omnivoice", "model": self.model_id, "text": text, "language": language, "ref_audio": ref_audio, "ref_text": ref_text, "instruct": instruct, "speed": speed}) + "\\n")',
      '        freq = 320.0 + (sum(ord(c) for c in text) % 240)',
      '        samples = [0.25 * math.sin(2.0 * math.pi * freq * i / 24000.0) for i in range(12000)]',
      '        return [samples]'
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(path.join(stubDir, 'qwen_tts', '__init__.py'), [
      'import json, math, os',
      'class Qwen3TTSModel:',
      '    sr = 24000',
      '    def __init__(self, model_id, **kwargs):',
      '        self.model_id = model_id',
      '    @classmethod',
      '    def from_pretrained(cls, model_id, device_map=None, dtype=None):',
      '        return cls(model_id, device_map=device_map, dtype=dtype)',
      '    def _log_and_wave(self, method, **kw):',
      '        log_path = os.environ.get("VG_STUB_LOG")',
      '        if log_path:',
      '            with open(log_path, "a", encoding="utf-8") as f:',
      '                f.write(json.dumps({"engine": "qwen3-tts", "model": self.model_id, "method": method, **kw}) + "\\n")',
      '        txt = str(kw.get("text", ""))',
      '        freq = 360.0 + (sum(ord(c) for c in txt) % 240)',
      '        samples = [0.25 * math.sin(2.0 * math.pi * freq * i / 24000.0) for i in range(12000)]',
      '        return [samples], 24000',
      '    def generate_custom_voice(self, text, language="Auto", speaker="Vivian", instruct=None):',
      '        return self._log_and_wave("custom_voice", text=text, language=language, speaker=speaker, instruct=instruct)',
      '    def generate_voice_design(self, text, language="Auto", instruct=None):',
      '        return self._log_and_wave("voice_design", text=text, language=language, instruct=instruct)',
      '    def generate_voice_clone(self, text, language="Auto", ref_audio=None, ref_text=None, x_vector_only_mode=None):',
      '        return self._log_and_wave("voice_clone", text=text, language=language, ref_audio=ref_audio, ref_text=ref_text, x_vector_only_mode=x_vector_only_mode)'
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(path.join(stubDir, 'kokoro', '__init__.py'), [
      'import json, math, os',
      'class _KokoroResult:',
      '    def __init__(self, graphemes, phonemes, audio):',
      '        self.graphemes = graphemes',
      '        self.phonemes = phonemes',
      '        self.audio = audio',
      '    def __iter__(self):',
      '        return iter((self.graphemes, self.phonemes, self.audio))',
      '    def __len__(self):',
      '        return 3',
      '    def __getitem__(self, idx):',
      '        return (self.graphemes, self.phonemes, self.audio)[idx]',
      'class KPipeline:',
      '    Result = _KokoroResult',
      '    def __init__(self, lang_code="a", device="cpu"):',
      '        self.lang_code = lang_code',
      '        self.device = device',
      '    def __call__(self, text, voice="af_heart", speed=1.0):',
      '        log_path = os.environ.get("VG_STUB_LOG")',
      '        if log_path:',
      '            with open(log_path, "a", encoding="utf-8") as f:',
      '                f.write(json.dumps({"engine": "kokoro", "lang_code": self.lang_code, "device": self.device, "voice": voice, "speed": speed, "text": text}) + "\\n")',
      '        freq = 400.0 + (sum(ord(c) for c in text) % 240)',
      '        c1 = [0.25 * math.sin(2.0 * math.pi * freq * i / 24000.0) for i in range(6000)]',
      '        c2 = [0.25 * math.sin(2.0 * math.pi * (freq + 30.0) * i / 24000.0) for i in range(6000)]',
      '        yield _KokoroResult("chunk1", "ph1", c1)',
      '        yield _KokoroResult("chunk2", "ph2", c2)'
    ].join('\n') + '\n', 'utf8');

    const prevPyPath = process.env.PYTHONPATH;
    const prevStubLog = process.env.VG_STUB_LOG;
    process.env.PYTHONPATH = stubDir + (prevPyPath ? path.delimiter + prevPyPath : '');
    process.env.VG_STUB_LOG = callLogFile;

    try {
      // 5a. OmniVoice end-to-end via Node provider with custom Vietnamese checkpoint & Voice Design + cache skip
      const omniAudioDir = path.join(tmpDir, 'audio_omni');
      const omniSb = {
        version: '2.0',
        project_name: 'omni_e2e',
        voice: {
          provider: 'omnivoice',
          model: 'splendor1811/omnivoice-vietnamese',
          language: 'vi',
          voice_design: 'female, young adult, calm warm narrator',
          settings: { device: 'cpu', speed: 1.05 }
        },
        shots: [
          { id: 'shot_01', duration_sec: 4, voice: { text: 'Xin chào từ OmniVoice đa ngôn ngữ.' } },
          { id: 'shot_02', duration_sec: 4, voice: { text: 'Mọi giọng đọc đều được kiểm tra bằng mã băm.' } }
        ]
      };
      await tts.generateAllVoices(omniSb, null, null, {
        audioDir: omniAudioDir,
        pythonBin: PY_CMD,
        checkPythonPkg: () => true
      });
      assert.ok(fs.existsSync(path.join(omniAudioDir, 'omni_e2e', 'voice_shot_01.mp3')));
      assert.ok(fs.existsSync(path.join(omniAudioDir, 'omni_e2e', 'voice_shot_02.mp3')));
      assert.ok(fs.existsSync(path.join(omniAudioDir, 'omni_e2e', 'master_voice_clauses.wav')));

      // Re-run with same config -> 0 new Python calls (cache hit)
      const beforeCacheLines = fs.readFileSync(callLogFile, 'utf8').trim().split('\n').length;
      await tts.generateAllVoices(omniSb, null, null, {
        audioDir: omniAudioDir,
        pythonBin: PY_CMD,
        checkPythonPkg: () => true
      });
      const afterCacheLines = fs.readFileSync(callLogFile, 'utf8').trim().split('\n').length;
      assert.strictEqual(afterCacheLines, beforeCacheLines, 'OmniVoice identical re-run must hit content-hash cache');

      // 5b. Qwen3-TTS CustomVoice, VoiceDesign, and Base clone dispatch
      const qwenAudioDir = path.join(tmpDir, 'audio_qwen');
      await tts.generateAllVoices({
        version: '2.0',
        project_name: 'qwen_custom',
        voice: {
          provider: 'qwen3-tts',
          model: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
          speaker: 'Vivian',
          instruct: 'Speak clearly and calmly.',
          language: 'en',
          settings: { device: 'cpu' }
        },
        shots: [{ id: 'shot_01', duration_sec: 4, voice: { speaker: 'narrator', text: 'Custom voice test line.' } }]
      }, null, null, { audioDir: qwenAudioDir, pythonBin: PY_CMD, checkPythonPkg: () => true });

      await tts.generateAllVoices({
        version: '2.0',
        project_name: 'qwen_design',
        voice: {
          provider: 'qwen3-tts',
          model: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign',
          voice_design: 'Warm baritone documentary narrator in his 30s.',
          language: 'en',
          settings: { device: 'cpu' }
        },
        shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Voice design test line.' } }]
      }, null, null, { audioDir: qwenAudioDir, pythonBin: PY_CMD, checkPythonPkg: () => true });

      await tts.generateAllVoices({
        version: '2.0',
        project_name: 'qwen_clone',
        voice: {
          provider: 'qwen3-tts',
          model: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
          ref_audio: fakeRefWav,
          ref_text: 'Reference transcript line.',
          language: 'en',
          settings: { device: 'cpu' }
        },
        shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Base zero shot clone test line.' } }]
      }, null, null, { audioDir: qwenAudioDir, pythonBin: PY_CMD, checkPythonPkg: () => true });

      // 5c. Kokoro-82M CPU multi-chunk synthesis + UK English lang_code='b'
      const kokoroAudioDir = path.join(tmpDir, 'audio_kokoro');
      await tts.generateAllVoices({
        version: '2.0',
        project_name: 'kokoro_cpu',
        voice: {
          provider: 'kokoro',
          language: 'en-GB',
          voice: 'bf_emma',
          settings: { device: 'cpu', speed: 1.1 }
        },
        shots: [
          { id: 'shot_01', duration_sec: 4, voice: { speaker: 'narrator', text: 'Zero VRAM CPU synthesis works smoothly.' } },
          { id: 'shot_02', duration_sec: 4, voice: { text: 'Second unique sentence for MD5 verification.' } }
        ]
      }, null, null, { audioDir: kokoroAudioDir, pythonBin: PY_CMD, checkPythonPkg: () => true });
      assert.ok(fs.existsSync(path.join(kokoroAudioDir, 'kokoro_cpu', 'voice_shot_01.mp3')));
      assert.ok(fs.existsSync(path.join(kokoroAudioDir, 'kokoro_cpu', 'voice_shot_02.mp3')));

      // 5d. Per-shot ref_text clearing and ref_audio override must never inherit mismatched storyboard ref_text
      await tts.generateAllVoices({
        version: '2.0',
        project_name: 'omni_ref_override',
        voice: {
          provider: 'omnivoice',
          ref_audio: fakeRefWav,
          ref_text: 'Storyboard reference transcript A.',
          language: 'en',
          settings: { device: 'cpu' }
        },
        shots: [
          { id: 'shot_01', duration_sec: 4, voice: { text: 'Default storyboard clone shot.' } },
          { id: 'shot_02', duration_sec: 4, voice: { text: 'Explicitly cleared ref text shot.', ref_text: '' } },
          { id: 'shot_03', duration_sec: 4, voice: { text: 'Overridden ref audio without ref text shot.', ref_audio: fakeRefWavB } }
        ]
      }, null, null, { audioDir: omniAudioDir, pythonBin: PY_CMD, checkPythonPkg: () => true });

      await tts.generateAllVoices({
        version: '2.0',
        project_name: 'qwen_ref_override',
        voice: {
          provider: 'qwen3-tts',
          model: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
          ref_audio: fakeRefWav,
          ref_text: 'Storyboard reference transcript A.',
          language: 'en',
          settings: { device: 'cpu' }
        },
        shots: [
          { id: 'shot_01', duration_sec: 4, voice: { text: 'Qwen default clone shot.' } },
          { id: 'shot_02', duration_sec: 4, voice: { text: 'Qwen cleared ref text shot.', ref_text: null } },
          { id: 'shot_03', duration_sec: 4, voice: { text: 'Qwen overridden ref audio shot.', ref_audio: fakeRefWavB } }
        ]
      }, null, null, { audioDir: qwenAudioDir, pythonBin: PY_CMD, checkPythonPkg: () => true });

      // Verify recorded Python stub calls
      const calls = fs.readFileSync(callLogFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const omniCall = calls.find(c => c.engine === 'omnivoice');
      assert.strictEqual(omniCall.model, 'splendor1811/omnivoice-vietnamese');
      assert.strictEqual(omniCall.language, 'vi');
      assert.strictEqual(omniCall.instruct, 'female, young adult, calm warm narrator');
      assert.strictEqual(omniCall.speed, 1.05);

      const omniDefShot = calls.find(c => c.engine === 'omnivoice' && c.text === 'Default storyboard clone shot.');
      const omniClearedShot = calls.find(c => c.engine === 'omnivoice' && c.text === 'Explicitly cleared ref text shot.');
      const omniSwappedShot = calls.find(c => c.engine === 'omnivoice' && c.text === 'Overridden ref audio without ref text shot.');
      assert.strictEqual(omniDefShot.ref_audio, path.resolve(fakeRefWav));
      assert.strictEqual(omniDefShot.ref_text, 'Storyboard reference transcript A.');
      assert.strictEqual(omniClearedShot.ref_audio, path.resolve(fakeRefWav));
      assert.strictEqual(omniClearedShot.ref_text, null);
      assert.strictEqual(omniSwappedShot.ref_audio, path.resolve(fakeRefWavB));
      assert.strictEqual(omniSwappedShot.ref_text, null);

      const qwenCustomCall = calls.find(c => c.engine === 'qwen3-tts' && c.method === 'custom_voice');
      assert.strictEqual(qwenCustomCall.speaker, 'Vivian', 'Generic shot speaker "narrator" must not override voice.speaker "Vivian"');
      assert.strictEqual(qwenCustomCall.language, 'English');

      const qwenDesignCall = calls.find(c => c.engine === 'qwen3-tts' && c.method === 'voice_design');
      assert.strictEqual(qwenDesignCall.model, 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign');
      assert.strictEqual(qwenDesignCall.instruct, 'Warm baritone documentary narrator in his 30s.');

      const qwenCloneCall = calls.find(c => c.engine === 'qwen3-tts' && c.method === 'voice_clone');
      assert.strictEqual(qwenCloneCall.ref_audio, path.resolve(fakeRefWav));
      assert.strictEqual(qwenCloneCall.ref_text, 'Reference transcript line.');

      const qwenDefShot = calls.find(c => c.engine === 'qwen3-tts' && c.text === 'Qwen default clone shot.');
      const qwenClearedShot = calls.find(c => c.engine === 'qwen3-tts' && c.text === 'Qwen cleared ref text shot.');
      const qwenSwappedShot = calls.find(c => c.engine === 'qwen3-tts' && c.text === 'Qwen overridden ref audio shot.');
      assert.strictEqual(qwenDefShot.ref_text, 'Storyboard reference transcript A.');
      assert.strictEqual(qwenDefShot.x_vector_only_mode, null);
      assert.strictEqual(qwenClearedShot.ref_text, null);
      assert.strictEqual(qwenClearedShot.x_vector_only_mode, true);
      assert.strictEqual(qwenSwappedShot.ref_audio, path.resolve(fakeRefWavB));
      assert.strictEqual(qwenSwappedShot.ref_text, null);
      assert.strictEqual(qwenSwappedShot.x_vector_only_mode, true);

      const kokoroCall = calls.find(c => c.engine === 'kokoro');
      assert.strictEqual(kokoroCall.lang_code, 'b');
      assert.strictEqual(kokoroCall.voice, 'bf_emma');
      assert.strictEqual(kokoroCall.device, 'cpu');
      assert.strictEqual(kokoroCall.speed, 1.1);

      // Non-numeric KOKORO_SPEED env must not crash --help or explicit --speed
      const badEnvHelp = spawnSync(PY_CMD, [kokoroPy, '--help'], {
        encoding: 'utf8',
        env: { ...process.env, KOKORO_SPEED: 'fast' }
      });
      assert.strictEqual(badEnvHelp.status, 0, `kokoro_engine.py --help must tolerate invalid KOKORO_SPEED: ${badEnvHelp.stderr}`);

      const badEnvExplicitSpeedOut = path.join(tmpDir, 'kokoro_bad_env_speed.wav');
      const badEnvExplicitSpeed = spawnSync(PY_CMD, [
        kokoroPy, '--text', 'Explicit speed overrides bad env.', '--output', badEnvExplicitSpeedOut, '--speed', '1.2', '--device', 'cpu'
      ], { encoding: 'utf8', env: { ...process.env, KOKORO_SPEED: '1.0x' } });
      assert.strictEqual(badEnvExplicitSpeed.status, 0, `kokoro_engine.py must allow --speed when KOKORO_SPEED is invalid: ${badEnvExplicitSpeed.stderr}`);
      assert.ok(fs.existsSync(badEnvExplicitSpeedOut));

      // NaN CLI speed and invalid per-item batch speed must fail closed with TTS_INVALID_ARGUMENT
      for (const pyScript of [kokoroPy, omniPy]) {
        const nanCli = spawnSync(PY_CMD, [
          pyScript, '--text', 'NaN speed test.', '--output', path.join(tmpDir, 'nan_speed.wav'), '--speed', 'nan', '--device', 'cpu'
        ], { encoding: 'utf8', env: { ...process.env } });
        assert.strictEqual(nanCli.status, 1, `${path.basename(pyScript)} --speed nan must exit 1`);
        assert.ok(nanCli.stderr.includes('TTS_INVALID_ARGUMENT'), `${path.basename(pyScript)} --speed nan must emit TTS_INVALID_ARGUMENT`);

        for (const badSpeed of [0, -1, 5.0, 'fast', true]) {
          const badBatchPath = path.join(tmpDir, `bad_speed_${path.basename(pyScript, '.py')}_${String(badSpeed)}.json`);
          fs.writeFileSync(badBatchPath, JSON.stringify([
            { text: 'Bad batch speed.', output: path.join(tmpDir, 'bad_batch.wav'), speed: badSpeed }
          ]), 'utf8');
          const batchFail = spawnSync(PY_CMD, [pyScript, '--batch-json', badBatchPath, '--device', 'cpu'], {
            encoding: 'utf8',
            env: { ...process.env }
          });
          assert.strictEqual(batchFail.status, 1, `${path.basename(pyScript)} batch speed=${JSON.stringify(badSpeed)} must exit 1`);
          assert.ok(batchFail.stderr.includes('TTS_INVALID_ARGUMENT'), `${path.basename(pyScript)} batch speed=${JSON.stringify(badSpeed)} must emit TTS_INVALID_ARGUMENT`);
        }
      }

      // Planned-TTS hints in plan.js and storyboard_validator.js must include omnivoice, qwen3-tts, and kokoro
      ttsProviders.registerTtsProvider({
        id: 'tmp-planned-tts',
        implemented: false,
        requirements_file: 'requirements/tmp-planned.txt'
      });
      try {
        const plannedSb = {
          version: '2.0',
          project_name: 'planned_hint_check',
          visuals: { provider: 'offline' },
          voice: { provider: 'tmp-planned-tts', language: 'en' },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Check planned hint.' } }]
        };
        const plannedSbPath = path.join(tmpDir, 'planned_hint_check.json');
        fs.writeFileSync(plannedSbPath, JSON.stringify(plannedSb), 'utf8');
        const valPlanned = validator.lintStoryboard(plannedSb);
        const plannedWarn = valPlanned.warnings.find(w => w.code === 'PLANNED_TTS_PROVIDER');
        assert.ok(plannedWarn, 'Expected PLANNED_TTS_PROVIDER warning');
        for (const id of ['omnivoice', 'qwen3-tts', 'kokoro']) {
          assert.ok(plannedWarn.fix_hint.includes(id), `validator planned TTS hint must include ${id}`);
        }
        const planPlanned = await planMod.planStoryboard(plannedSbPath, { projectDir: PROJECT_DIR, env: {} });
        const plannedReq = planPlanned.requirements.find(r => r.id === 'tts:tmp-planned-tts');
        assert.ok(plannedReq, 'Expected planned TTS requirement');
        for (const id of ['omnivoice', 'qwen3-tts', 'kokoro']) {
          assert.ok(plannedReq.fix_command.includes(id), `plan.js planned TTS fix_command must include ${id}`);
          assert.ok(plannedReq.fallback_suggestion.includes(id), `plan.js planned TTS fallback_suggestion must include ${id}`);
        }
      } finally {
        ttsProviders.unregisterTtsProvider('tmp-planned-tts');
      }

      // Explicit --device cuda without CUDA must fail closed with TTS_DEVICE_UNAVAILABLE on all 3 scripts
      for (const pyScript of [omniPy, qwenPy, kokoroPy]) {
        const cudaFail = spawnSync(PY_CMD, [
          pyScript, '--text', 'CUDA fail test.', '--output', path.join(tmpDir, 'cuda_fail.wav'), '--device', 'cuda'
        ], { encoding: 'utf8', env: { ...process.env } });
        assert.strictEqual(cudaFail.status, 1, `${path.basename(pyScript)} --device cuda without CUDA must exit 1`);
        assert.ok(cudaFail.stderr.includes('TTS_DEVICE_UNAVAILABLE'), `${path.basename(pyScript)} must emit TTS_DEVICE_UNAVAILABLE`);
      }
    } finally {
      if (prevPyPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPyPath;
      if (prevStubLog === undefined) delete process.env.VG_STUB_LOG; else process.env.VG_STUB_LOG = prevStubLog;
    }

    // Anti-doubling MD5 guard rejects byte-identical audio produced by mock exec
    await assert.rejects(
      () => tts.generateAllVoices({
        project_name: 'kokoro_dup_guard',
        voice: { provider: 'kokoro', language: 'en' },
        shots: [
          { id: 'shot_01', duration_sec: 4, voice: { text: 'First line.' } },
          { id: 'shot_02', duration_sec: 4, voice: { text: 'Second line.' } }
        ]
      }, null, null, {
        audioDir: tmpDir,
        execFn: (pyBin, args) => {
          const batchIdx = args.indexOf('--batch-json');
          const items = JSON.parse(fs.readFileSync(args[batchIdx + 1], 'utf8'));
          const masterDup = path.join(tmpDir, 'dup_clip.mp3');
          createSyntheticMp3(masterDup, 1.0, 440);
          for (const item of items) fs.copyFileSync(masterDup, item.output);
        }
      }),
      (err) => err && err.code === 'TTS_DUPLICATE_AUDIO',
      'Anti-doubling MD5 guard must abort on duplicate audio'
    );
    console.log('  [PASS] Python syntax, CLI flags, mock synthesis & anti-doubling guard verified.\n');

    // =========================================================================
    // Test 6: Multilingual Template, Unified Voice Profiles & Zero-Leak Scan
    // =========================================================================
    console.log('Test 6: template_multilingual_omnivoice.json, voice_profiles & Zero-Leak audit...');
    const omniTplRel = 'examples/storyboards/template_multilingual_omnivoice.json';
    const omniTplPath = path.join(PROJECT_DIR, omniTplRel);
    const omniTpl = JSON.parse(fs.readFileSync(omniTplPath, 'utf8'));
    assert.strictEqual(omniTpl.voice.provider, 'omnivoice');
    assert.strictEqual(omniTpl.audio_mix.bgm_volume, 0);
    assert.strictEqual(omniTpl.audio_mix.bgm_path, undefined);
    assert.ok(typeof omniTpl.voice.voice_design === 'string' && omniTpl.voice.voice_design.length > 0);

    const omniValCli = runCli(['validate', omniTplRel, '--json']);
    assert.strictEqual(omniValCli.status, 0, `./videogen validate ${omniTplRel} --json failed: ${omniValCli.stdout}`);
    const omniValJson = JSON.parse(omniValCli.stdout);
    assert.strictEqual(omniValJson.ok, true);
    assert.strictEqual(omniValJson.errors.length, 0);
    assert.strictEqual(omniValJson.warnings.length, 0, `Expected 0 warnings on ${omniTplRel}, got: ${JSON.stringify(omniValJson.warnings)}`);

    // Validate ALL examples/storyboards/*.json pass schema validation
    const sbFiles = fs.readdirSync(path.join(PROJECT_DIR, 'examples', 'storyboards'))
      .filter(f => f.endsWith('.json') && f !== 'schema_v2.json' && f !== 'podcast_short_template.json');
    for (const f of sbFiles) {
      const fullPath = path.join(PROJECT_DIR, 'examples', 'storyboards', f);
      const sbObj = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const res = validator.validateStoryboard(sbObj, { allowPlaceholders: true });
      assert.strictEqual(res.valid, true, `examples/storyboards/${f} failed validateStoryboard: ${res.errors.join('; ')}`);
    }

    // Unified voice_profiles templates cover all 7 first-class TTS providers
    const exProfiles = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'voice_profiles.example.json'), 'utf8'));
    const engProfiles = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'engine', 'voice_profiles.example.json'), 'utf8'));
    const exProviders = new Set(Object.values(exProfiles).map(p => p.provider));
    const engProviders = new Set(Object.values(engProfiles).map(p => p.provider));
    for (const p of ['vieneu', 'chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'f5-tts', 'elevenlabs']) {
      assert.ok(exProviders.has(p), `examples/voice_profiles.example.json must include "${p}"`);
      assert.ok(engProviders.has(p), `engine/voice_profiles.example.json must include "${p}"`);
    }

    // Zero-Leak scan on all new PR-3 files
    const leakPatterns = doctor.buildLeakPatterns(PROJECT_DIR);
    for (const relFile of [
      'engine/tts_providers/omnivoice.js',
      'engine/tts_providers/omnivoice_engine.py',
      'engine/tts_providers/qwen3_tts.js',
      'engine/tts_providers/qwen3_tts_engine.py',
      'engine/tts_providers/kokoro.js',
      'engine/tts_providers/kokoro_engine.py',
      'examples/storyboards/template_multilingual_omnivoice.json',
      'examples/voice_profiles.example.json',
      'engine/voice_profiles.example.json',
      'skills/agent-onboarding.md',
      'skills/faceless-script-writer.md'
    ]) {
      const text = fs.readFileSync(path.join(PROJECT_DIR, relFile), 'utf8');
      for (const lp of leakPatterns) {
        assert.strictEqual(lp.regex.test(text), false, `${relFile} must not trigger Zero-Leak pattern "${lp.name}"`);
      }
    }
    console.log('  [PASS] Multilingual template, unified voice profiles & Zero-Leak audit verified.\n');

    console.log('=== ALL PR-3 OMNIVOICE, QWEN3-TTS & KOKORO-82M TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] PR-3 TTS test suite failed:', err);
  process.exit(1);
});

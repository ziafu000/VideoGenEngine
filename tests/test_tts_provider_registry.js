'use strict';

/**
 * PR-2 Verification Suite: Modular TTS Provider Registry, Chatterbox-Turbo,
 * VieNeu-TTS v3 Turbo CUDA/ONNX Backend, provider: "auto" Routing & Clean Templates.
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
const capabilities = require('../engine/capabilities');
const planMod = require('../engine/plan');
const validator = require('../engine/storyboard_validator');
const compositor = require('../engine/compositor');
const initMod = require('../engine/init');
const chatterboxProvider = require('../engine/tts_providers/chatterbox');
const pipelineLoop = require('../engine/pipeline_loop');
const doctor = require('../engine/doctor');

const PROJECT_DIR = config.PROJECT_DIR;
const VIDEOGEN_BIN = path.join(PROJECT_DIR, 'videogen');
const PY_CMD = process.platform === 'win32' ? 'python' : 'python3';

console.log('=== RUNNING PR-2 TTS PROVIDER REGISTRY, CHATTERBOX & VIENEU ONNX TEST SUITE ===\n');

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pr2-tts-'));

  try {
    // =========================================================================
    // Test 1: Modular TTS Provider Registry & Single Source of Truth
    // =========================================================================
    console.log('Test 1: Modular TTS Provider Registry & single-source integration with capabilities/plan...');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must remain 0 npm runtime dependencies');

    const listed = ttsProviders.listTtsProviders();
    const listedIds = listed.map(p => p.id);
    for (const expectedId of ['vieneu', 'chatterbox', 'f5-tts', 'omnivoice', 'qwen3-tts', 'kokoro', 'elevenlabs', 'none']) {
      assert.ok(listedIds.includes(expectedId), `listTtsProviders() must include "${expectedId}"`);
    }

    assert.strictEqual(ttsProviders.getTtsProvider('chatterbox').implemented, true);
    assert.strictEqual(ttsProviders.getTtsProvider('f5').id, 'f5-tts');
    assert.strictEqual(ttsProviders.getTtsProvider('f5tts').id, 'f5-tts');
    for (const removedAlias of [
      'chatterbox-turbo', 'chatterbox_turbo', 'vieneu-tts', 'vieneu_tts',
      'eleven', 'eleven-labs', 'qwen3_tts', 'silent'
    ]) {
      assert.strictEqual(ttsProviders.getTtsProvider(removedAlias), null, `Unrequested alias "${removedAlias}" must not be registered`);
    }
    assert.strictEqual(ttsProviders.getTtsProvider('omnivoice').implemented, true);
    assert.strictEqual(ttsProviders.getTtsProvider('qwen3-tts').implemented, true);
    assert.strictEqual(ttsProviders.getTtsProvider('kokoro').implemented, true);

    assert.throws(
      () => ttsProviders.registerTtsProvider({ id: 'auto', name: 'Bad' }),
      /reserved routing keyword/i,
      'registerTtsProvider must reject reserved "auto" id'
    );

    // Register a custom TTS provider and verify it surfaces automatically in capabilities & plan
    const customId = `custom-tts-${process.pid}`;
    let customSynthCalled = 0;
    ttsProviders.registerTtsProvider({
      id: customId,
      aliases: [`${customId}-alias`],
      name: 'Custom Synthetic TTS',
      mode: 'offline',
      hardware: 'CPU only',
      languages: ['en'],
      license: 'MIT',
      recommended: 'custom',
      implemented: true,
      requiresBridge: false,
      async synthesizeStoryboard(sb, targets, sbPath, opts) {
        customSynthCalled++;
        return opts.audioDir || tmpDir;
      }
    });

    try {
      assert.strictEqual(ttsProviders.getTtsProvider(`${customId}-alias`).id, customId);
      assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: customId } }, {}), customId);

      // Custom registered TTS provider validates, lints, plans, and reports status=ready in capabilities
      const customSb = {
        version: '2.0',
        project_name: 'custom_tts_ep',
        visuals: { provider: 'offline' },
        voice: { provider: customId, language: 'en' },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello custom TTS.' } }]
      };
      const customVal = validator.validateStoryboard(customSb);
      assert.strictEqual(customVal.valid, true, `Custom registered TTS provider must pass validateStoryboard: ${customVal.errors.join('; ')}`);
      const customPlan = await planMod.planStoryboard(customSb, { projectDir: PROJECT_DIR, env: {} });
      assert.strictEqual(customPlan.readiness, 'ready', 'Custom registered TTS provider must plan as ready');

      const provReport = await capabilities.buildProvidersReport({
        env: {},
        skipGpuProbe: true,
        skipPythonProbe: true,
        probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
      });
      const customInProviders = provReport.domains.tts.find(t => t.id === customId);
      assert.ok(customInProviders && customInProviders.name === 'Custom Synthetic TTS', 'capabilities.buildProvidersReport must consume custom registered TTS provider');
      assert.strictEqual(customInProviders.status, 'ready', 'Custom TTS provider with import_name: null must report status=ready, not missing_dep');

      const out = await tts.generateAllVoices({ voice: { provider: customId }, shots: [] }, null, null, { audioDir: tmpDir });
      assert.strictEqual(customSynthCalled, 1);
      assert.strictEqual(out, tmpDir);
    } finally {
      assert.strictEqual(ttsProviders.unregisterTtsProvider(customId), true);
      assert.strictEqual(ttsProviders.getTtsProvider(customId), null);
    }

    // Custom bridge-backed TTS provider reports cdp_offline / ready accurately via capabilities
    const customBridgeId = `custom-bridge-tts-${process.pid}`;
    ttsProviders.registerTtsProvider({
      id: customBridgeId,
      name: 'Custom Bridge TTS',
      requiresBridge: true,
      implemented: true,
      async synthesizeStoryboard() { return null; }
    });
    try {
      const bridgeProbeOff = capabilities.probeTtsEngineStatus(ttsProviders.getTtsProvider(customBridgeId), { renderCdpOnline: false });
      const bridgeProbeOn = capabilities.probeTtsEngineStatus(ttsProviders.getTtsProvider(customBridgeId), { renderCdpOnline: true });
      assert.strictEqual(bridgeProbeOff.status, 'cdp_offline');
      assert.strictEqual(bridgeProbeOn.status, 'ready');
    } finally {
      ttsProviders.unregisterTtsProvider(customBridgeId);
    }

    // Typo in env.TTS_PROVIDER must emit invalid_config in plan (never PLAN_READY)
    const typoEnvTtsPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'typo_env_tts',
      visuals: { provider: 'offline' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Spoken line.' } }]
    }, { projectDir: PROJECT_DIR, env: { TTS_PROVIDER: 'nonexistent_tts_typo' } });
    assert.strictEqual(typoEnvTtsPlan.readiness, 'needs_setup');
    assert.strictEqual(typoEnvTtsPlan.code, 'PLAN_NEEDS_SETUP');
    assert.ok(typoEnvTtsPlan.requirements.some(r => r.id === 'tts:nonexistent_tts_typo' && r.status === 'invalid_config' && r.ok === false));

    // TTS_PROVIDER=none and voice.provider="none" execute cleanly as a no-op and report silent state in plan/lint
    const noneEnvOut = await tts.generateAllVoices(
      { project_name: 'none_tts_ep', shots: [{ id: 'shot_01', voice: { text: 'Silent.' } }] },
      null, null,
      { env: { TTS_PROVIDER: 'none' }, audioDir: tmpDir }
    );
    assert.strictEqual(noneEnvOut, null);
    const noneSbOut = await tts.generateAllVoices(
      { project_name: 'none_tts_ep', voice: { provider: 'none' }, shots: [{ id: 'shot_01', voice: { text: 'Silent.' } }] },
      null, null,
      { audioDir: tmpDir }
    );
    assert.strictEqual(noneSbOut, null);

    const denseText = 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen words.';
    const noneProviderSb = {
      version: '2.0',
      project_name: 'none_silent_plan',
      visuals: { provider: 'offline' },
      voice: { provider: 'none' },
      shots: [{ id: 'shot_01', duration_sec: 2, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: denseText } }]
    };
    const noneLint = validator.lintStoryboard(noneProviderSb, { projectDir: PROJECT_DIR, checkAssets: false });
    assert.strictEqual(noneLint.ok, true);
    assert.ok(!noneLint.warnings.some(w => w.code === 'WPS_DENSITY_OVERFLOW'), 'voice.provider="none" must not emit WPS_DENSITY_OVERFLOW');

    const nonePlanSbPath = path.join(PROJECT_DIR, 'storyboards', 'none_silent_plan.json');
    const noneProviderPlan = await planMod.planStoryboard(noneProviderSb, {
      storyboardPath: nonePlanSbPath,
      projectDir: PROJECT_DIR,
      env: {}
    });
    assert.strictEqual(noneProviderPlan.readiness, 'ready');
    assert.strictEqual(noneProviderPlan.summary.tts_enabled, false);
    assert.strictEqual(noneProviderPlan.summary.tts_provider, 'none');
    assert.strictEqual(noneProviderPlan.next_step, './videogen assemble storyboards/none_silent_plan.json');
    assert.ok(!noneProviderPlan.validation.warnings.some(w => w.code === 'WPS_DENSITY_OVERFLOW'));

    const noneEnvPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'none_env_plan',
      visuals: { provider: 'offline' },
      shots: [{ id: 'shot_01', duration_sec: 2, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: denseText } }]
    }, {
      storyboardPath: nonePlanSbPath,
      projectDir: PROJECT_DIR,
      env: { TTS_PROVIDER: 'none' }
    });
    assert.strictEqual(noneEnvPlan.readiness, 'ready');
    assert.strictEqual(noneEnvPlan.summary.tts_enabled, false);
    assert.strictEqual(noneEnvPlan.summary.tts_provider, 'none');
    assert.strictEqual(noneEnvPlan.next_step, './videogen assemble storyboards/none_silent_plan.json');
    assert.ok(!noneEnvPlan.validation.warnings.some(w => w.code === 'WPS_DENSITY_OVERFLOW'));

    // compositor.isSilentCinemaStoryboard agrees with plan/lint/tts_providers for provider="none" & env.TTS_PROVIDER="none"
    assert.strictEqual(compositor.isSilentCinemaStoryboard({ voice: { provider: 'none' } }, {}), true);
    assert.strictEqual(compositor.isSilentCinemaStoryboard({ voice: { provider: ' NONE ' } }, {}), true);
    assert.strictEqual(compositor.isSilentCinemaStoryboard({ tts_provider: 'none' }, {}), true);
    assert.strictEqual(compositor.isSilentCinemaStoryboard({ shots: [] }, { TTS_PROVIDER: 'none' }), true);
    assert.strictEqual(compositor.isSilentCinemaStoryboard({ voice: { provider: 'vieneu' } }, { TTS_PROVIDER: 'none' }), false);
    assert.strictEqual(compositor.isSilentCinemaStoryboard({ voice: { provider: 'chatterbox' } }, {}), false);

    // pipeline_loop.runPipelineForStoryboard forwards options.env to tts.generateAllVoices
    const loopCustomTtsId = `loop-env-tts-${process.pid}`;
    let loopCapturedEnv = null;
    ttsProviders.registerTtsProvider({
      id: loopCustomTtsId,
      name: 'Loop Env Capture TTS',
      implemented: true,
      requiresBridge: false,
      async synthesizeStoryboard(sbArg, targets, sbPathArg, opts) {
        loopCapturedEnv = opts && opts.env ? opts.env : null;
        return opts && opts.audioDir ? opts.audioDir : tmpDir;
      }
    });
    const origAssemble = compositor.assembleStoryboard;
    const origProcessTtsEnv = process.env.TTS_PROVIDER;
    const loopSbPath = path.join(tmpDir, 'loop_env_forward.json');
    const loopRenderDir = path.join(config.RENDERS_DIR, 'loop_env_forward');
    const loopAudioDir = path.join(config.AUDIO_DIR, 'loop_env_forward');
    const loopLockDir = path.join(tmpDir, 'loop_locks');
    fs.writeFileSync(loopSbPath, JSON.stringify({
      version: '2.0',
      project_name: 'loop_env_forward',
      visuals: { provider: 'offline' },
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello.' } }]
    }, null, 2), 'utf8');
    try {
      process.env.TTS_PROVIDER = 'none';
      const customLoopEnv = { TTS_PROVIDER: loopCustomTtsId, VIENEU_BACKEND: 'onnx' };
      let assembleCapturedEnv = null;
      compositor.assembleStoryboard = async (sbArg, opts) => {
        assembleCapturedEnv = opts && opts.env ? opts.env : null;
        const fakeMaster = path.join(tmpDir, 'loop_env_master.mp4');
        fs.writeFileSync(fakeMaster, Buffer.alloc(64));
        return { outputVideoPath: fakeMaster, duration: 4.0 };
      };
      await pipelineLoop.runPipelineForStoryboard(loopSbPath, {
        skipRender: true,
        noUpload: true,
        skipBridge: true,
        lockDir: loopLockDir,
        env: customLoopEnv
      });
      assert.strictEqual(loopCapturedEnv, customLoopEnv, 'pipeline_loop must forward options.env to tts.generateAllVoices');
      assert.strictEqual(assembleCapturedEnv, customLoopEnv, 'pipeline_loop must forward options.env to compositor.assembleStoryboard');

      // pipeline_loop preserves structured TTS_MISSING_DEP error on runPipelineForStoryboard and attaches errorDetails in runLoop
      const missingDepTtsId = `loop-miss-tts-${process.pid}`;
      ttsProviders.registerTtsProvider({
        id: missingDepTtsId,
        name: 'Loop Missing Dep TTS',
        implemented: true,
        requiresBridge: false,
        async synthesizeStoryboard() {
          throw tts.buildMissingTtsDepError({
            provider: missingDepTtsId,
            missing_package: 'sample-tts-pkg',
            install_cmd: 'pip install -r requirements/chatterbox.txt',
            env_var: 'CHATTERBOX_PYTHON',
            fallback_suggestion: '--tts none'
          });
        }
      });
      try {
        await assert.rejects(
          () => pipelineLoop.runPipelineForStoryboard(loopSbPath, {
            skipRender: true,
            noUpload: true,
            skipBridge: true,
            lockDir: loopLockDir,
            env: { TTS_PROVIDER: missingDepTtsId }
          }),
          (err) => tts.isTtsMissingDepError(err)
            && typeof err.toJSON === 'function'
            && err.toJSON().missing_package === 'sample-tts-pkg'
            && err.toJSON().install_cmd === 'pip install -r requirements/chatterbox.txt',
          'runPipelineForStoryboard must rethrow TTS_MISSING_DEP directly without stripping structured fields'
        );

        const loopRes = await pipelineLoop.runLoop([loopSbPath], {
          skipRender: true,
          noUpload: true,
          skipBridge: true,
          delayMs: 0,
          lockDir: loopLockDir,
          env: { TTS_PROVIDER: missingDepTtsId }
        });
        assert.strictEqual(loopRes.success, false);
        assert.strictEqual(loopRes.failed.length, 1);
        assert.ok(loopRes.failed[0].errorDetails && loopRes.failed[0].errorDetails.code === 'TTS_MISSING_DEP', 'runLoop must attach errorDetails: err.toJSON() on TTS_MISSING_DEP');
        assert.strictEqual(loopRes.failed[0].errorDetails.missing_package, 'sample-tts-pkg');
      } finally {
        ttsProviders.unregisterTtsProvider(missingDepTtsId);
      }
    } finally {
      compositor.assembleStoryboard = origAssemble;
      if (origProcessTtsEnv === undefined) delete process.env.TTS_PROVIDER; else process.env.TTS_PROVIDER = origProcessTtsEnv;
      ttsProviders.unregisterTtsProvider(loopCustomTtsId);
      for (const p of [loopRenderDir, loopAudioDir]) {
        try { if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); } catch {}
      }
    }

    // init --tts chatterbox emits device: "auto" (no backend alias), resolveChatterboxDevice ignores backend,
    // and resolveChatterboxModel fails closed on unsupported non-Turbo models like "standard"
    const cbInit = initMod.buildStarterStoryboard({ slug: 'cb_init_check', lang: 'en', visual: 'gemini', tts: 'chatterbox', aspect: '9:16' });
    assert.strictEqual(cbInit.storyboard.voice.settings.device, 'auto');
    assert.strictEqual(cbInit.storyboard.voice.settings.backend, undefined);
    assert.strictEqual(chatterboxProvider.resolveChatterboxDevice({ settings: { device: 'cpu' } }, {}), 'cpu');
    assert.strictEqual(chatterboxProvider.resolveChatterboxDevice({ settings: { backend: 'cpu' } }, {}), 'auto');
    assert.strictEqual(chatterboxProvider.resolveChatterboxModel({ settings: { model: 'turbo' } }, {}), 'turbo');
    assert.throws(
      () => chatterboxProvider.resolveChatterboxModel({ settings: { model: 'standard' } }, {}),
      /Unsupported Chatterbox model/i
    );
    assert.throws(
      () => chatterboxProvider.resolveChatterboxModel({}, { CHATTERBOX_MODEL: 'standard' }),
      /Unsupported Chatterbox model/i
    );
    await assert.rejects(
      () => tts.generateAllVoices({
        project_name: 'cb_bad_model',
        voice: { provider: 'chatterbox', settings: { model: 'standard' } },
        shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Hello.' } }]
      }, null, null, { audioDir: tmpDir, execFn: () => { throw new Error('must not exec'); } }),
      /Unsupported Chatterbox model/i
    );
    console.log('  [PASS] TTS provider registry & single-source integration verified.\n');

    // =========================================================================
    // Test 2: provider: "auto" Routing & Unchanged Legacy Defaults
    // =========================================================================
    console.log('Test 2: provider: "auto" language/hardware routing & legacy unset default...');

    // Legacy unset provider ALWAYS defaults to 'vieneu' deterministically (even when language='en')
    assert.strictEqual(
      tts.resolveTtsProvider({ voice: { language: 'en' } }, {}, { gpuAvailable: true, checkPythonPkg: () => true }),
      'vieneu',
      'Omitted voice.provider must keep legacy default "vieneu"'
    );
    assert.strictEqual(
      tts.resolveTtsProvider({ voice: { provider: 'kokoro' } }, {}),
      'kokoro',
      'Native Kokoro-82M provider replaces legacy kokoro -> f5-tts redirect'
    );
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'chatterbox' } }, {}), false);
    assert.strictEqual(tts.ttsProviderRequiresBridge({ voice: { provider: 'elevenlabs' } }, {}), true);

    // Auto routing: Vietnamese -> vieneu when ready or recommended; elevenlabs only if CDP online and vieneu absent
    const autoViReady = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'vi' } },
      {},
      { gpuAvailable: false, checkPythonPkg: (_, mod) => mod === 'vieneu' }
    );
    assert.strictEqual(autoViReady.provider, 'vieneu');
    assert.strictEqual(autoViReady.ready, true);
    assert.strictEqual(autoViReady.auto, true);

    const autoViRecommended = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'vi-VN' } },
      {},
      { gpuAvailable: false, checkPythonPkg: () => false, renderCdpOnline: false }
    );
    assert.strictEqual(autoViRecommended.provider, 'vieneu');
    assert.strictEqual(autoViRecommended.ready, false);

    // Auto routing: English + GPU + chatterbox ready -> chatterbox
    const autoEnGpuReady = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: true, checkPythonPkg: (_, mod) => mod === 'chatterbox' }
    );
    assert.strictEqual(autoEnGpuReady.provider, 'chatterbox');
    assert.strictEqual(autoEnGpuReady.ready, true);

    // Auto routing: English + GPU + nothing installed -> recommends chatterbox
    const autoEnGpuRec = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: true, checkPythonPkg: () => false, renderCdpOnline: false }
    );
    assert.strictEqual(autoEnGpuRec.provider, 'chatterbox');
    assert.strictEqual(autoEnGpuRec.ready, false);

    // Auto routing: English + CPU + f5-tts ready -> f5-tts
    const autoEnCpuF5 = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: false, checkPythonPkg: (_, mod) => mod === 'f5_tts' }
    );
    assert.strictEqual(autoEnCpuF5.provider, 'f5-tts');
    assert.strictEqual(autoEnCpuF5.ready, true);

    // Auto routing: English + CPU + only vieneu ready -> vieneu
    const autoEnCpuVieNeu = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: false, checkPythonPkg: (_, mod) => mod === 'vieneu' }
    );
    assert.strictEqual(autoEnCpuVieNeu.provider, 'vieneu');
    assert.strictEqual(autoEnCpuVieNeu.ready, true);

    // Auto routing: English + nothing local installed + ElevenLabs CDP online -> elevenlabs
    const autoEnCdp = ttsProviders.resolveTtsProviderDetail(
      { voice: { provider: 'auto', language: 'en' } },
      {},
      { gpuAvailable: false, checkPythonPkg: () => false, renderCdpOnline: true }
    );
    assert.strictEqual(autoEnCdp.provider, 'elevenlabs');
    assert.strictEqual(autoEnCdp.ready, true);

    // Plan integration with provider: "auto"
    const autoPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'auto_plan_en',
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      voice: { provider: 'auto', language: 'en' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello world.' } }]
    }, {
      projectDir: PROJECT_DIR,
      env: { GEMINI_API_KEY: 'sample_key_placeholder' },
      gpuAvailable: true,
      checkPythonPkg: () => false
    });
    assert.strictEqual(autoPlan.summary.tts_provider, 'chatterbox');
    assert.ok(autoPlan.summary.tts_resolution && autoPlan.summary.tts_resolution.auto === true);
    const cbPlanReq = autoPlan.requirements.find(r => r.id === 'tts:chatterbox');
    assert.ok(cbPlanReq && cbPlanReq.status === 'missing_dep');
    assert.strictEqual(cbPlanReq.missing_package, 'chatterbox-tts');
    assert.strictEqual(cbPlanReq.install_cmd, 'pip install -r requirements/chatterbox.txt');
    assert.strictEqual(cbPlanReq.env_var, 'CHATTERBOX_PYTHON');
    console.log('  [PASS] provider: "auto" routing, legacy defaults & plan integration verified.\n');

    // =========================================================================
    // Test 3: Structured Missing-Dependency Errors (JSON-serializable, fail-closed)
    // =========================================================================
    console.log('Test 3: Structured TTS_MISSING_DEP error payloads across local TTS engines...');
    const sampleErr = tts.buildMissingTtsDepError({
      provider: 'chatterbox',
      missing_package: 'chatterbox-tts',
      install_cmd: 'pip install -r requirements/chatterbox.txt',
      env_var: 'CHATTERBOX_PYTHON',
      fallback_suggestion: '--tts vieneu or --tts none'
    });
    assert.strictEqual(tts.isTtsMissingDepError(sampleErr), true);
    const serialized = JSON.parse(JSON.stringify(sampleErr.toJSON()));
    assert.strictEqual(serialized.ok, false);
    assert.strictEqual(serialized.code, 'TTS_MISSING_DEP');
    assert.strictEqual(serialized.provider, 'chatterbox');
    assert.strictEqual(serialized.missing_package, 'chatterbox-tts');
    assert.strictEqual(serialized.install_cmd, 'pip install -r requirements/chatterbox.txt');
    assert.strictEqual(serialized.env_var, 'CHATTERBOX_PYTHON');
    assert.ok(serialized.fallback_suggestion.includes('vieneu'));

    // Chatterbox, VieNeu, and F5-TTS all throw structured TTS_MISSING_DEP immediately when package is missing
    const depCases = [
      { provider: 'chatterbox', expectedPkg: 'chatterbox-tts', expectedEnv: 'CHATTERBOX_PYTHON', expectedReq: 'requirements/chatterbox.txt' },
      { provider: 'vieneu', expectedPkg: 'vieneu', expectedEnv: 'VIENEU_PYTHON', expectedReq: 'requirements/vieneu.txt' },
      { provider: 'f5-tts', expectedPkg: 'f5-tts', expectedEnv: 'F5_PYTHON', expectedReq: 'requirements/f5-tts.txt' }
    ];
    for (const tc of depCases) {
      let caught = null;
      try {
        await tts.generateAllVoices({
          project_name: `missing_dep_${tc.provider.replace(/[^a-z0-9]/g, '_')}`,
          voice: { provider: tc.provider, language: 'en' },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Testing missing dep handling.' } }]
        }, null, null, {
          audioDir: tmpDir,
          checkPythonPkg: () => false,
          execFn: () => { throw new Error('Should never spawn Python when pre-check fails'); }
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught && tts.isTtsMissingDepError(caught), `${tc.provider} must throw TTS_MISSING_DEP`);
      const jsonObj = JSON.parse(JSON.stringify(caught.toJSON()));
      assert.strictEqual(jsonObj.missing_package, tc.expectedPkg);
      assert.strictEqual(jsonObj.env_var, tc.expectedEnv);
      assert.ok(jsonObj.install_cmd.includes(tc.expectedReq));
      assert.ok(typeof jsonObj.fallback_suggestion === 'string' && jsonObj.fallback_suggestion.length > 0);
    }

    // VieNeu ONNX missing dependency points to torch-free requirements/vieneu-onnx.txt (runtime + plan)
    let vnOnnxMiss = null;
    try {
      await tts.generateAllVoices({
        project_name: 'missing_dep_vieneu_onnx',
        voice: { provider: 'vieneu', language: 'vi', settings: { backend: 'onnx' } },
        shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Xin chào ONNX.' } }]
      }, null, null, {
        audioDir: tmpDir,
        checkPythonPkg: () => false,
        execFn: () => { throw new Error('Should never spawn Python when pre-check fails'); }
      });
    } catch (err) {
      vnOnnxMiss = err;
    }
    assert.ok(vnOnnxMiss && tts.isTtsMissingDepError(vnOnnxMiss));
    assert.strictEqual(vnOnnxMiss.install_cmd, 'pip install -r requirements/vieneu-onnx.txt');

    const vnOnnxPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'plan_vn_onnx',
      visuals: { provider: 'offline' },
      voice: { provider: 'vieneu', language: 'vi', settings: { backend: 'onnx' } },
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Xin chào ONNX.' } }]
    }, { projectDir: PROJECT_DIR, env: {}, checkPythonPkg: () => false });
    const vnOnnxReq = vnOnnxPlan.requirements.find(r => r.id === 'tts:vieneu');
    assert.strictEqual(vnOnnxReq && vnOnnxReq.install_cmd, 'pip install -r requirements/vieneu-onnx.txt');

    // Validation & linter cover voice.settings.ref_audio and per-shot voice fields
    const badVoiceFieldsSb = {
      version: '2.0',
      project_name: 'bad_voice_fields',
      visuals: { provider: 'offline' },
      voice: {
        provider: 'chatterbox',
        settings: { ref_audio: '../../evil_settings.wav' }
      },
      shots: [{
        id: 'shot_01',
        duration_sec: 4,
        prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.',
        voice: {
          text: 'Hello.',
          ref_audio: '../evil_shot.wav',
          voice: 123,
          profile: 456,
          temperature: 9.5,
          seed: 1.5
        }
      }]
    };
    const badVoiceRes = validator.validateStoryboard(badVoiceFieldsSb);
    assert.strictEqual(badVoiceRes.valid, false);
    for (const expectedPtr of [
      '$.voice.settings.ref_audio',
      '$.shots[0].voice.ref_audio',
      '$.shots[0].voice.voice',
      '$.shots[0].voice.profile',
      '$.shots[0].voice.temperature',
      '$.shots[0].voice.seed'
    ]) {
      assert.ok(badVoiceRes.errors.some(e => e.includes(expectedPtr)), `validateStoryboard must flag ${expectedPtr}: ${badVoiceRes.errors.join('; ')}`);
    }

    const missingRefLint = validator.lintStoryboard({
      version: '2.0',
      project_name: 'missing_ref_lint',
      visuals: { provider: 'offline' },
      voice: {
        provider: 'chatterbox',
        settings: { ref_audio: 'assets/voices/missing_settings_ref.wav' }
      },
      shots: [{
        id: 'shot_01',
        duration_sec: 4,
        prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.',
        voice: { text: 'Hello.', ref_audio: 'assets/voices/missing_shot_ref.wav' }
      }]
    }, { projectDir: PROJECT_DIR });
    assert.strictEqual(missingRefLint.ok, false);
    const missingRefPaths = missingRefLint.errors.map(e => `${e.code}@${e.path}`);
    assert.ok(missingRefPaths.includes('MISSING_ASSET_FILE@/voice/settings/ref_audio'));
    assert.ok(missingRefPaths.includes('MISSING_ASSET_FILE@/shots/0/voice/ref_audio'));

    // Runtime adapters (vieneu, f5-tts, chatterbox) all reject path traversal & null bytes in ref_audio
    for (const badRef of ['../../etc/passwd', 'voice\0.wav']) {
      for (const prov of ['chatterbox', 'vieneu', 'f5-tts']) {
        await assert.rejects(
          () => tts.generateAllVoices({
            project_name: `unsafe_ref_${prov.replace(/[^a-z0-9]/g, '_')}`,
            voice: { provider: prov, ref_audio: badRef },
            shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Hello.' } }]
          }, null, null, { audioDir: tmpDir, execFn: () => { throw new Error('must not exec'); } }),
          /Unsafe .*ref_audio path rejected/i,
          `${prov} must reject unsafe ref_audio "${badRef}"`
        );
      }
    }
    console.log('  [PASS] Structured JSON-serializable TTS_MISSING_DEP errors verified.\n');

    // =========================================================================
    // Test 4: Cache Key Differentiation (provider/model/backend) & Anti-Doubling Guard
    // =========================================================================
    console.log('Test 4: Cache key hardening (model/backend) & anti-doubling MD5 guard...');
    const baseHash = tts.computeTtsShotHash({
      provider: 'vieneu',
      model: 'v3turbo',
      backend: 'cuda',
      text: 'Xin chào thế giới.',
      profile: 'default',
      temperature: 0.4
    });
    const onnxHash = tts.computeTtsShotHash({
      provider: 'vieneu',
      model: 'v3turbo',
      backend: 'onnx',
      text: 'Xin chào thế giới.',
      profile: 'default',
      temperature: 0.4
    });
    const chatterboxHash = tts.computeTtsShotHash({
      provider: 'chatterbox',
      model: 'turbo',
      backend: 'cuda',
      text: 'Hello [chuckle] world.',
      temperature: 0.8,
      preserveTags: true
    });
    const chatterboxCpuHash = tts.computeTtsShotHash({
      provider: 'chatterbox',
      model: 'turbo',
      backend: 'cpu',
      text: 'Hello [chuckle] world.',
      temperature: 0.8,
      preserveTags: true
    });
    assert.notStrictEqual(baseHash, onnxHash, 'Switching VieNeu backend cuda <-> onnx must invalidate cache hash');
    assert.notStrictEqual(chatterboxHash, chatterboxCpuHash, 'Switching Chatterbox device cuda <-> cpu must invalidate cache hash');

    // VieNeu adapter passes --backend and invalidates cache when backend switches cuda <-> onnx
    const vnAudioRoot = path.join(tmpDir, 'vn_cache_audio');
    const vnCalls = [];
    const vnSb = {
      project_name: 'vn_backend_cache',
      voice: { provider: 'vieneu', language: 'vi', settings: { backend: 'onnx', temperature: 0.4 } },
      shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Xin chào Việt Nam.' } }]
    };
    const mockVnExec = (pyBin, args) => {
      vnCalls.push([...args]);
      const batchIdx = args.indexOf('--batch-json');
      const items = JSON.parse(fs.readFileSync(args[batchIdx + 1], 'utf8'));
      for (const item of items) createSyntheticMp3(item.output, 1.1, 480 + vnCalls.length * 40);
    };
    await tts.generateAllVoices(vnSb, null, null, { audioDir: vnAudioRoot, execFn: mockVnExec });
    assert.strictEqual(vnCalls.length, 1);
    assert.strictEqual(vnCalls[0][vnCalls[0].indexOf('--backend') + 1], 'onnx');

    // Repeat identical -> cache hit (0 calls)
    await tts.generateAllVoices(vnSb, null, null, { audioDir: vnAudioRoot, execFn: mockVnExec });
    assert.strictEqual(vnCalls.length, 1, 'Identical VieNeu backend must hit cache');

    // Switch backend to cuda -> cache miss (1 new call with --backend cuda)
    const vnSbCuda = { ...vnSb, voice: { ...vnSb.voice, settings: { backend: 'cuda', temperature: 0.4 } } };
    await tts.generateAllVoices(vnSbCuda, null, null, { audioDir: vnAudioRoot, execFn: mockVnExec });
    assert.strictEqual(vnCalls.length, 2, 'Switching VieNeu backend onnx -> cuda must invalidate cache');
    assert.strictEqual(vnCalls[1][vnCalls[1].indexOf('--backend') + 1], 'cuda');

    // Chatterbox adapter: preserves paralinguistic tags, caches, invalidates on model switch, & blocks duplicate audio MD5
    const cbAudioRoot = path.join(tmpDir, 'cb_audio');
    const cbSeenTexts = [];
    let cbCallCount = 0;
    const cbSb = {
      project_name: 'cb_test_ep',
      voice: { provider: 'chatterbox', language: 'en', settings: { model: 'turbo', device: 'cpu', temperature: 0.8 } },
      shots: [
        { id: 'shot_01', duration_sec: 5, voice: { text: '{\\b1}Hello there [chuckle] welcome back!' } },
        { id: 'shot_02', duration_sec: 5, voice: { text: 'That worked on the first try [laugh] [cough].' } }
      ]
    };
    const mockCbExec = (pyBin, args) => {
      cbCallCount++;
      const batchIdx = args.indexOf('--batch-json');
      const items = JSON.parse(fs.readFileSync(args[batchIdx + 1], 'utf8'));
      items.forEach((item, idx) => {
        cbSeenTexts.push(item.text);
        createSyntheticMp3(item.output, 1.2 + idx * 0.2, 420 + cbCallCount * 50 + idx * 100);
      });
    };
    await tts.generateAllVoices(cbSb, null, null, { audioDir: cbAudioRoot, execFn: mockCbExec });
    assert.strictEqual(cbCallCount, 1);
    assert.strictEqual(cbSeenTexts[0], 'Hello there [chuckle] welcome back!', 'Chatterbox must preserve [chuckle] while stripping ASS tags');
    assert.strictEqual(cbSeenTexts[1], 'That worked on the first try [laugh] [cough].', 'Chatterbox must preserve [laugh] and [cough]');

    // Cache hit on unchanged Chatterbox storyboard
    await tts.generateAllVoices(cbSb, null, null, { audioDir: cbAudioRoot, execFn: mockCbExec });
    assert.strictEqual(cbCallCount, 1, 'Unchanged Chatterbox storyboard must hit cache');

    // Anti-doubling MD5 guard catches byte-identical audio BEFORE writing .hash sidecars (no cache poisoning)
    const dupSample = path.join(tmpDir, 'identical.mp3');
    createSyntheticMp3(dupSample, 1.1, 440);
    for (const [prov, slug, lang] of [
      ['chatterbox', 'cb_dup_guard', 'en'],
      ['vieneu', 'vn_dup_guard', 'vi']
    ]) {
      const dupSb = {
        project_name: slug,
        voice: { provider: prov, language: lang },
        shots: [
          { id: 'shot_01', clause_id: 'clause_001', duration_sec: 4, voice: { text: 'Line one [chuckle].' } },
          { id: 'shot_02', clause_id: 'clause_002', duration_sec: 4, voice: { text: 'Line two [laugh].' } }
        ]
      };
      await assert.rejects(
        () => tts.generateAllVoices(dupSb, null, null, {
          audioDir: cbAudioRoot,
          execFn: (pyBin, args) => {
            const items = JSON.parse(fs.readFileSync(args[args.indexOf('--batch-json') + 1], 'utf8'));
            for (const item of items) fs.copyFileSync(dupSample, item.output);
          }
        }),
        (err) => err && err.code === 'TTS_DUPLICATE_AUDIO',
        `${prov} adapter must fail closed on duplicate audio MD5 across distinct shots`
      );
      const dupOutDir = path.join(cbAudioRoot, slug);
      assert.strictEqual(fs.existsSync(path.join(dupOutDir, '.voice_shot_01.hash')), false, `${prov} must not persist .hash sidecar on duplicate audio`);
      assert.strictEqual(fs.existsSync(path.join(dupOutDir, '.voice_shot_02.hash')), false, `${prov} must not persist .hash sidecar on duplicate audio`);
      assert.strictEqual(fs.existsSync(path.join(dupOutDir, 'voice_clause_001.mp3')), false, `${prov} must not persist clause copy on duplicate audio`);

      // Single-shot targetShotIds retry must still catch duplicate against existing non-target shot audio
      const singleDupSlug = `${slug}_single`;
      const singleOutDir = path.join(cbAudioRoot, singleDupSlug);
      fs.mkdirSync(singleOutDir, { recursive: true });
      fs.copyFileSync(dupSample, path.join(singleOutDir, 'voice_shot_01.mp3'));
      await assert.rejects(
        () => tts.generateAllVoices({ ...dupSb, project_name: singleDupSlug }, ['shot_02'], null, {
          audioDir: cbAudioRoot,
          execFn: (pyBin, args) => {
            const items = JSON.parse(fs.readFileSync(args[args.indexOf('--batch-json') + 1], 'utf8'));
            for (const item of items) fs.copyFileSync(dupSample, item.output);
          }
        }),
        (err) => err && err.code === 'TTS_DUPLICATE_AUDIO',
        `${prov} single-shot targetShotIds retry must fail closed when audio duplicates existing non-target shot`
      );
      assert.strictEqual(fs.existsSync(path.join(singleOutDir, '.voice_shot_02.hash')), false, `${prov} single-shot retry must not poison .hash on duplicate`);
    }
    console.log('  [PASS] Cache key hardening, tag preservation & anti-doubling MD5 guard verified.\n');

    // =========================================================================
    // Test 5: Python Syntax, CLI --help, Missing-Dep Exit & Mock Execution
    //         for chatterbox_engine.py and vieneu_engine.py
    // =========================================================================
    console.log('Test 5: Python syntax, CLI guards, Chatterbox mock run & VieNeu CUDA/ONNX routing...');
    const chatterboxPy = path.join(PROJECT_DIR, 'engine', 'tts_providers', 'chatterbox_engine.py');
    const vieneuPy = path.join(PROJECT_DIR, 'engine', 'vieneu_engine.py');

    // 5a. py_compile & Python 3.10 AST grammar compatibility check (rejects Py3.12-only f-string backslashes)
    execFileSync(PY_CMD, ['-m', 'py_compile', chatterboxPy, vieneuPy], { stdio: 'pipe' });
    execFileSync(PY_CMD, [
      '-c',
      'import ast, pathlib, sys\nfor p in sys.argv[1:]:\n    ast.parse(pathlib.Path(p).read_text(encoding="utf-8"), filename=p, feature_version=(3, 10))\n',
      chatterboxPy,
      vieneuPy
    ], { stdio: 'pipe' });

    // 5b. --help works with zero heavy packages installed (and omits removed standard-mode flags)
    const cbHelp = spawnSync(PY_CMD, [chatterboxPy, '--help'], { encoding: 'utf8' });
    assert.strictEqual(cbHelp.status, 0, `chatterbox_engine.py --help failed: ${cbHelp.stderr}`);
    assert.ok(cbHelp.stdout.includes('--batch-json') && cbHelp.stdout.includes('--ref-audio') && cbHelp.stdout.includes('--device'));
    assert.ok(!cbHelp.stdout.includes('--exaggeration') && !cbHelp.stdout.includes('--cfg-weight') && !cbHelp.stdout.includes('--model'));

    const vnHelp = spawnSync(PY_CMD, [vieneuPy, '--help'], { encoding: 'utf8' });
    assert.strictEqual(vnHelp.status, 0, `vieneu_engine.py --help failed: ${vnHelp.stderr}`);
    assert.ok(vnHelp.stdout.includes('--backend') && vnHelp.stdout.includes('onnx') && vnHelp.stdout.includes('cuda'));

    // 5c. chatterbox_engine.py rejects path traversal in --ref-audio
    const cbTrav = spawnSync(PY_CMD, [
      chatterboxPy, '--text', 'Hello', '--output', path.join(tmpDir, 'never.wav'), '--ref-audio', '../../etc/passwd'
    ], { encoding: 'utf8' });
    assert.notStrictEqual(cbTrav.status, 0);
    assert.ok(cbTrav.stderr.includes('TTS_INVALID_ARGUMENT'));

    // 5d. chatterbox_engine.py emits structured VIDEOGEN_TTS_ERROR_JSON on missing chatterbox/torch
    const emptyPyPathDir = path.join(tmpDir, 'empty_pypath');
    fs.mkdirSync(emptyPyPathDir, { recursive: true });
    // Shadow chatterbox with an ImportError-raising stub so test is deterministic even if host has chatterbox installed
    const missingCbStubDir = path.join(tmpDir, 'missing_cb_stub');
    fs.mkdirSync(missingCbStubDir, { recursive: true });
    fs.writeFileSync(path.join(missingCbStubDir, 'torch.py'), 'class cuda:\n    @staticmethod\n    def is_available(): return False\n', 'utf8');
    fs.writeFileSync(path.join(missingCbStubDir, 'chatterbox.py'), 'raise ModuleNotFoundError("No module named \'chatterbox\'", name="chatterbox")\n', 'utf8');

    const cbMissRes = spawnSync(PY_CMD, [
      chatterboxPy, '--text', 'Hello [laugh]', '--output', path.join(tmpDir, 'miss.wav')
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: missingCbStubDir }
    });
    assert.strictEqual(cbMissRes.status, 2, `Expected exit 2 on missing chatterbox, got ${cbMissRes.status}\nstderr=${cbMissRes.stderr}`);
    const parsedCbErr = ttsHelpers.parseStructuredPythonTtsError(
      { stderr: cbMissRes.stderr, message: 'exited 2' },
      ttsProviders.getTtsProvider('chatterbox'),
      PY_CMD
    );
    assert.ok(parsedCbErr && tts.isTtsMissingDepError(parsedCbErr), 'parseStructuredPythonTtsError must decode chatterbox structured JSON');
    assert.strictEqual(parsedCbErr.missing_package, 'chatterbox-tts');

    // 5e. chatterbox_engine.py fails closed on --device cuda when CUDA is unavailable,
    //     and JS adapters capture real subprocess stderr so structured errors propagate end-to-end
    const cbNoCudaRes = spawnSync(PY_CMD, [
      chatterboxPy, '--text', 'Hello', '--output', path.join(tmpDir, 'nocuda.wav'), '--device', 'cuda'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: missingCbStubDir }
    });
    assert.strictEqual(cbNoCudaRes.status, 1);
    assert.ok(cbNoCudaRes.stderr.includes('TTS_DEVICE_UNAVAILABLE'));

    const prevPyPath = process.env.PYTHONPATH;
    process.env.PYTHONPATH = missingCbStubDir;
    try {
      await assert.rejects(
        () => tts.generateAllVoices({
          project_name: 'cb_stderr_capture',
          voice: { provider: 'chatterbox', language: 'en', settings: { device: 'cpu' } },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Test stderr capture.' } }]
        }, null, null, { audioDir: tmpDir, pythonBin: PY_CMD, checkPythonPkg: () => true }),
        (err) => err && err.code === 'TTS_MISSING_DEP' && err.missing_package === 'chatterbox-tts',
        'chatterbox.js must capture real Python stderr and propagate TTS_MISSING_DEP'
      );

      await assert.rejects(
        () => tts.generateAllVoices({
          project_name: 'cb_nocuda_capture',
          voice: { provider: 'chatterbox', language: 'en', settings: { device: 'cuda' } },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Test cuda error capture.' } }]
        }, null, null, { audioDir: tmpDir, pythonBin: PY_CMD, checkPythonPkg: () => true }),
        (err) => err && err.code === 'TTS_DEVICE_UNAVAILABLE',
        'chatterbox.js must capture real Python stderr and propagate TTS_DEVICE_UNAVAILABLE'
      );
    } finally {
      if (prevPyPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPyPath;
    }

    // f5.js batch captures real subprocess stderr (ModuleNotFoundError -> TTS_MISSING_DEP without N per-shot retries)
    const missingF5StubDir = path.join(tmpDir, 'missing_f5_stub');
    fs.mkdirSync(missingF5StubDir, { recursive: true });
    fs.writeFileSync(path.join(missingF5StubDir, 'torch.py'), 'raise ModuleNotFoundError("No module named \'torch\'", name="torch")\n', 'utf8');
    const prevPyPathF5 = process.env.PYTHONPATH;
    process.env.PYTHONPATH = missingF5StubDir;
    try {
      await assert.rejects(
        () => tts.generateAllVoices({
          project_name: 'f5_stderr_capture',
          voice: { provider: 'f5-tts', language: 'en' },
          shots: [
            { id: 'shot_01', duration_sec: 4, voice: { text: 'First shot line.' } },
            { id: 'shot_02', duration_sec: 4, voice: { text: 'Second shot line.' } }
          ]
        }, null, null, { audioDir: tmpDir, pythonBin: PY_CMD, checkPythonPkg: () => true }),
        (err) => err && err.code === 'TTS_MISSING_DEP' && err.missing_package === 'torch',
        'f5.js batch must capture real Python stderr and rethrow TTS_MISSING_DEP immediately'
      );
    } finally {
      if (prevPyPathF5 === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPyPathF5;
    }

    // 5f. chatterbox_engine.py full mock execution (WAV + MP3 + ref_audio + paralinguistic tag preservation)
    const cbStubDir = path.join(tmpDir, 'cb_stubs');
    fs.mkdirSync(path.join(cbStubDir, 'chatterbox'), { recursive: true });
    const cbCallLog = path.join(tmpDir, 'cb_calls.jsonl');
    fs.writeFileSync(path.join(cbStubDir, 'torch.py'), [
      'class cuda:',
      '    @staticmethod',
      '    def is_available(): return False',
      '    @staticmethod',
      '    def manual_seed_all(s): pass',
      'def manual_seed(s): pass'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(cbStubDir, 'torchaudio.py'), [
      'import struct, wave',
      'def save(filepath, wav, sr):',
      '    with wave.open(filepath, "wb") as wf:',
      '        wf.setnchannels(1)',
      '        wf.setsampwidth(2)',
      '        wf.setframerate(int(sr))',
      '        frames = b"".join(struct.pack("<h", max(-32767, min(32767, int(v * 32767)))) for v in wav)',
      '        wf.writeframes(frames)'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(cbStubDir, 'chatterbox', '__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(cbStubDir, 'chatterbox', 'tts_turbo.py'), [
      'import json, math',
      `CALL_LOG = ${JSON.stringify(cbCallLog)}`,
      'class ChatterboxTurboTTS:',
      '    def __init__(self, device="cpu"):',
      '        self.device = device',
      '        self.sr = 24000',
      '    @classmethod',
      '    def from_pretrained(cls, device="cpu"):',
      '        return cls(device=device)',
      '    def generate(self, text, audio_prompt_path=None, temperature=None):',
      '        with open(CALL_LOG, "a", encoding="utf-8") as f:',
      '            f.write(json.dumps({"text": text, "audio_prompt_path": audio_prompt_path, "temperature": temperature, "device": self.device}) + "\\n")',
      '        return [0.25 * math.sin(2 * math.pi * 440 * i / self.sr) for i in range(int(self.sr * 0.35))]'
    ].join('\n') + '\n', 'utf8');

    const cbOutDir = path.join(tmpDir, 'cb_py_out');
    fs.mkdirSync(cbOutDir, { recursive: true });
    const refWav = path.join(cbOutDir, 'ref_5s.wav');
    createSyntheticWav(refWav, 0.5, 330);
    const cbWavOut = path.join(cbOutDir, 'cb_shot_01.wav');
    const cbMp3Out = path.join(cbOutDir, 'cb_shot_02.mp3');
    const cbBatchFile = path.join(cbOutDir, 'batch.json');
    fs.writeFileSync(cbBatchFile, JSON.stringify([
      { text: '{\\b1}Hi there [ chuckle ], testing [laugh] tags!', output: cbWavOut },
      { text: 'Second shot [cough] and [  Clear   Throat  ] to mp3.', output: cbMp3Out }
    ]), 'utf8');

    const cbRunRes = spawnSync(PY_CMD, [
      chatterboxPy, '--batch-json', cbBatchFile, '--ref-audio', refWav, '--device', 'auto', '--temperature', '0.75', '--seed', '42', '--force'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: cbStubDir }
    });
    assert.strictEqual(cbRunRes.status, 0, `chatterbox_engine.py mock run failed: ${cbRunRes.stderr}\n${cbRunRes.stdout}`);
    assert.ok(fs.existsSync(cbWavOut) && compositor.getDuration(cbWavOut) > 0.25, 'chatterbox_engine.py must write valid ffprobe-verified WAV');
    assert.ok(fs.existsSync(cbMp3Out) && compositor.getDuration(cbMp3Out) > 0.25, 'chatterbox_engine.py must write valid ffprobe-verified MP3');
    assert.strictEqual(fs.readdirSync(cbOutDir).filter(f => f.includes('.tmp.')).length, 0, 'chatterbox_engine.py must leave zero stray .tmp files');

    const loggedCalls = fs.readFileSync(cbCallLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(loggedCalls.length, 2);
    assert.strictEqual(loggedCalls[0].text, 'Hi there [chuckle], testing [laugh] tags!');
    assert.strictEqual(loggedCalls[1].text, 'Second shot [cough] and [clear throat] to mp3.');
    assert.strictEqual(loggedCalls[0].audio_prompt_path, refWav);
    assert.strictEqual(loggedCalls[0].temperature, 0.75);

    // 5g. vieneu_engine.py --backend cuda|onnx|auto (torch-free ONNX, --ref-audio preserved over default profile,
    //     missing onnxruntime points to requirements/vieneu-onnx.txt, and fail-closed CUDA without GPU)
    const vnOnnxStubDir = path.join(tmpDir, 'vn_onnx_stubs');
    fs.mkdirSync(path.join(vnOnnxStubDir, 'vieneu'), { recursive: true });
    const vnLogPath = path.join(tmpDir, 'vn_calls.jsonl');
    const vnInferLogPath = path.join(tmpDir, 'vn_infer.jsonl');
    // Deliberately make `import torch` fail with ModuleNotFoundError to prove torch-free ONNX CPU synthesis!
    fs.writeFileSync(path.join(vnOnnxStubDir, 'torch.py'), 'raise ModuleNotFoundError("No module named \'torch\'", name="torch")\n', 'utf8');
    fs.writeFileSync(path.join(vnOnnxStubDir, 'vieneu', '__init__.py'), [
      'import json, math, struct, wave',
      `VN_LOG = ${JSON.stringify(vnLogPath)}`,
      `VN_INFER_LOG = ${JSON.stringify(vnInferLogPath)}`,
      'class Vieneu:',
      '    def __init__(self, mode="v3turbo", device="cpu", backend="auto"):',
      '        with open(VN_LOG, "a", encoding="utf-8") as f:',
      '            f.write(json.dumps({"mode": mode, "device": device, "backend": backend}) + "\\n")',
      '    def infer(self, **kwargs):',
      '        with open(VN_INFER_LOG, "a", encoding="utf-8") as f:',
      '            f.write(json.dumps({"ref_audio": kwargs.get("ref_audio"), "voice": kwargs.get("voice")}) + "\\n")',
      '        return [0.2 * math.sin(2 * math.pi * 440 * i / 48000) for i in range(12000)]',
      '    def save(self, audio, filepath):',
      '        with wave.open(filepath, "wb") as wf:',
      '            wf.setnchannels(1)',
      '            wf.setsampwidth(2)',
      '            wf.setframerate(48000)',
      '            wf.writeframes(b"".join(struct.pack("<h", max(-32767, min(32767, int(v * 32767)))) for v in audio))'
    ].join('\n') + '\n', 'utf8');

    const vnOnnxOut = path.join(tmpDir, 'vn_onnx.wav');
    const vnOnnxRes = spawnSync(PY_CMD, [
      vieneuPy, '--text', 'Xin chào từ ONNX CPU.', '--output', vnOnnxOut, '--backend', 'onnx'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: vnOnnxStubDir }
    });
    assert.strictEqual(vnOnnxRes.status, 0, `vieneu_engine.py --backend onnx (torch-free) failed: ${vnOnnxRes.stderr}`);
    assert.ok(fs.existsSync(vnOnnxOut) && compositor.getDuration(vnOnnxOut) > 0.2);

    const vnAutoOut = path.join(tmpDir, 'vn_auto.wav');
    const vnAutoRes = spawnSync(PY_CMD, [
      vieneuPy, '--text', 'Auto backend trên CPU.', '--output', vnAutoOut, '--backend', 'auto'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: vnOnnxStubDir }
    });
    assert.strictEqual(vnAutoRes.status, 0, `vieneu_engine.py --backend auto (torch-free) failed: ${vnAutoRes.stderr}`);

    // Explicit --ref-audio alongside --profile default must NOT be clobbered to None by default preset profile
    const vnRefOut = path.join(tmpDir, 'vn_ref_clone.wav');
    const vnRefRes = spawnSync(PY_CMD, [
      vieneuPy, '--text', 'Clone test.', '--output', vnRefOut, '--profile', 'default', '--ref-audio', refWav, '--backend', 'onnx'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: vnOnnxStubDir }
    });
    assert.strictEqual(vnRefRes.status, 0, `vieneu_engine.py --profile default --ref-audio failed: ${vnRefRes.stderr}`);
    const vnInfers = fs.readFileSync(vnInferLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(vnInfers[2].ref_audio, refWav, 'vieneu_engine.py must preserve explicit --ref-audio over default preset profile');
    assert.strictEqual(vnInfers[2].voice, null, 'vieneu_engine.py must invoke clone ref_audio instead of preset voice when --ref-audio is passed');

    const vnLogged = fs.readFileSync(vnLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepStrictEqual(vnLogged[0], { mode: 'v3turbo', device: 'cpu', backend: 'onnx' });
    assert.deepStrictEqual(vnLogged[1], { mode: 'v3turbo', device: 'cpu', backend: 'onnx' });

    // Nonexistent --ref-audio must fail closed with TTS_REF_AUDIO_NOT_FOUND (no silent fallback to preset voice)
    const missingVnRef = path.join(tmpDir, 'does_not_exist_ref.wav');
    const vnMissingRefCli = spawnSync(PY_CMD, [
      vieneuPy, '--text', 'Missing ref.', '--output', path.join(tmpDir, 'vn_missing_ref.wav'), '--ref-audio', missingVnRef, '--backend', 'onnx'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: vnOnnxStubDir }
    });
    assert.strictEqual(vnMissingRefCli.status, 1, 'vieneu_engine.py must exit 1 when --ref-audio does not exist');
    assert.ok(vnMissingRefCli.stderr.includes('TTS_REF_AUDIO_NOT_FOUND'), `Expected TTS_REF_AUDIO_NOT_FOUND in stderr: ${vnMissingRefCli.stderr}`);

    const prevPyPathVnRef = process.env.PYTHONPATH;
    process.env.PYTHONPATH = vnOnnxStubDir;
    try {
      await assert.rejects(
        () => tts.generateAllVoices({
          project_name: 'vn_missing_ref_adapter',
          voice: { provider: 'vieneu', language: 'vi', ref_audio: missingVnRef, settings: { backend: 'onnx' } },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Xin chào.' } }]
        }, null, null, { audioDir: tmpDir, pythonBin: PY_CMD, checkPythonPkg: () => true }),
        (err) => err && err.code === 'TTS_REF_AUDIO_NOT_FOUND',
        'vieneu.js must propagate TTS_REF_AUDIO_NOT_FOUND when ref_audio is missing on disk'
      );
    } finally {
      if (prevPyPathVnRef === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPyPathVnRef;
    }

    // Profile-level backend in assets/voice_profiles.json is honored by vieneu.js (both --backend arg and cache key) and plan.js
    const vnProfProjDir = path.join(tmpDir, 'vn_profile_backend_proj');
    fs.mkdirSync(path.join(vnProfProjDir, 'assets'), { recursive: true });
    const vnProfFile = path.join(vnProfProjDir, 'assets', 'voice_profiles.json');
    fs.writeFileSync(vnProfFile, JSON.stringify({
      onnx_narrator: { provider: 'vieneu', mode: 'preset', voice: 'Hải Đăng', backend: 'onnx', temperature: 0.4 }
    }, null, 2), 'utf8');

    const vnProfAudioRoot = path.join(tmpDir, 'vn_prof_audio');
    const vnProfCalls = [];
    const vnProfSb = {
      version: '2.0',
      project_name: 'vn_prof_backend_ep',
      visuals: { provider: 'offline' },
      voice: { provider: 'vieneu', language: 'vi', profile: 'onnx_narrator' },
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Kiểm tra backend theo profile.' } }]
    };
    const mockVnProfExec = (pyBin, args) => {
      vnProfCalls.push([...args]);
      const batchIdx = args.indexOf('--batch-json');
      const items = JSON.parse(fs.readFileSync(args[batchIdx + 1], 'utf8'));
      for (const item of items) createSyntheticMp3(item.output, 1.1, 520 + vnProfCalls.length * 40);
    };
    await tts.generateAllVoices(vnProfSb, null, null, {
      projectDir: vnProfProjDir,
      audioDir: vnProfAudioRoot,
      env: {},
      execFn: mockVnProfExec
    });
    assert.strictEqual(vnProfCalls.length, 1);
    assert.strictEqual(vnProfCalls[0][vnProfCalls[0].indexOf('--backend') + 1], 'onnx', 'vieneu.js must pass profile-level --backend onnx');

    const vnProfPlan = await planMod.planStoryboard(vnProfSb, {
      projectDir: vnProfProjDir,
      env: {},
      checkPythonPkg: () => false
    });
    const vnProfReq = vnProfPlan.requirements.find(r => r.id === 'tts:vieneu');
    assert.strictEqual(vnProfReq && vnProfReq.install_cmd, 'pip install -r requirements/vieneu-onnx.txt');

    // Changing profile backend onnx -> cuda must invalidate cache and pass --backend cuda
    fs.writeFileSync(vnProfFile, JSON.stringify({
      onnx_narrator: { provider: 'vieneu', mode: 'preset', voice: 'Hải Đăng', backend: 'cuda', temperature: 0.4 }
    }, null, 2), 'utf8');
    await tts.generateAllVoices(vnProfSb, null, null, {
      projectDir: vnProfProjDir,
      audioDir: vnProfAudioRoot,
      env: {},
      execFn: mockVnProfExec
    });
    assert.strictEqual(vnProfCalls.length, 2, 'Changing profile backend in assets/voice_profiles.json must invalidate cache');
    assert.strictEqual(vnProfCalls[1][vnProfCalls[1].indexOf('--backend') + 1], 'cuda');

    // Missing onnxruntime under --backend onnx emits install_cmd: pip install -r requirements/vieneu-onnx.txt
    // and vieneu.js captures real subprocess stderr to propagate it as TTS_MISSING_DEP
    const vnMissingOrtDir = path.join(tmpDir, 'vn_missing_ort');
    fs.mkdirSync(path.join(vnMissingOrtDir, 'vieneu'), { recursive: true });
    fs.writeFileSync(path.join(vnMissingOrtDir, 'torch.py'), 'raise ModuleNotFoundError("No module named \'torch\'", name="torch")\n', 'utf8');
    fs.writeFileSync(path.join(vnMissingOrtDir, 'vieneu', '__init__.py'), [
      'class Vieneu:',
      '    def __init__(self, **kwargs):',
      '        raise ModuleNotFoundError("No module named \'onnxruntime\'", name="onnxruntime")'
    ].join('\n') + '\n', 'utf8');

    const prevPyPathVn = process.env.PYTHONPATH;
    process.env.PYTHONPATH = vnMissingOrtDir;
    try {
      await assert.rejects(
        () => tts.generateAllVoices({
          project_name: 'vn_ort_stderr_capture',
          voice: { provider: 'vieneu', language: 'vi', settings: { backend: 'onnx' } },
          shots: [{ id: 'shot_01', duration_sec: 4, voice: { text: 'Xin chào.' } }]
        }, null, null, { audioDir: tmpDir, pythonBin: PY_CMD, checkPythonPkg: () => true }),
        (err) => err && err.code === 'TTS_MISSING_DEP' && err.missing_package === 'onnxruntime' && err.install_cmd === 'pip install -r requirements/vieneu-onnx.txt',
        'vieneu.js must capture real Python stderr and report requirements/vieneu-onnx.txt when onnxruntime is missing'
      );
    } finally {
      if (prevPyPathVn === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = prevPyPathVn;
    }

    // --backend cuda without CUDA must fail closed with TTS_BACKEND_UNAVAILABLE
    const vnCudaFail = spawnSync(PY_CMD, [
      vieneuPy, '--text', 'Test CUDA fail-closed.', '--output', path.join(tmpDir, 'vn_cuda_fail.wav'), '--backend', 'cuda'
    ], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: vnOnnxStubDir }
    });
    assert.strictEqual(vnCudaFail.status, 1, 'vieneu_engine.py --backend cuda without CUDA must exit 1');
    assert.ok(vnCudaFail.stderr.includes('TTS_BACKEND_UNAVAILABLE'));

    // _materialize_flat_onnx_dir flattens HF cross-blob .onnx/.data symlinks into real non-symlink entries
    const flatTestScript = [
      'import importlib.util, os, sys, tempfile',
      'from pathlib import Path',
      'spec = importlib.util.spec_from_file_location("vieneu_engine", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'with tempfile.TemporaryDirectory() as tmp:',
      '    root = Path(tmp)',
      '    mod.CACHE_DIR = str(root / "cache")',
      '    b1 = root / "blobs" / "8b"; b1.mkdir(parents=True)',
      '    b2 = root / "blobs" / "5c"; b2.mkdir(parents=True)',
      '    (b1 / "m").write_bytes(b"ONNX_GRAPH")',
      '    (b2 / "d").write_bytes(b"WEIGHTS_DATA")',
      '    snap = root / "snap"; snap.mkdir()',
      '    os.symlink(b1 / "m", snap / "model.onnx")',
      '    os.symlink(b2 / "d", snap / "weights.data")',
      '    flat = mod._materialize_flat_onnx_dir(snap, "repo/test", "onnx_update")',
      '    assert flat != snap',
      '    assert not (flat / "model.onnx").is_symlink() and (flat / "model.onnx").read_bytes() == b"ONNX_GRAPH"',
      '    assert not (flat / "weights.data").is_symlink() and (flat / "weights.data").read_bytes() == b"WEIGHTS_DATA"',
      '    print("FLAT_OK")'
    ].join('\n');
    const flatRes = spawnSync(PY_CMD, ['-c', flatTestScript, vieneuPy], { encoding: 'utf8' });
    assert.strictEqual(flatRes.status, 0, `_materialize_flat_onnx_dir test failed: ${flatRes.stderr}`);
    assert.ok(flatRes.stdout.includes('FLAT_OK'));
    console.log('  [PASS] chatterbox_engine.py & vieneu_engine.py CLI/backend behavior verified.\n');

    // =========================================================================
    // Test 6: Unified voice_profiles.example.json & Clean Starter Templates
    // =========================================================================
    console.log('Test 6: Unified voice_profiles.example.json & ALL examples/storyboards/*.json templates...');
    const exProfiles = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'voice_profiles.example.json'), 'utf8'));
    const engProfiles = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'engine', 'voice_profiles.example.json'), 'utf8'));
    const exProviders = new Set(Object.values(exProfiles).map(p => p.provider));
    const engProviders = new Set(Object.values(engProfiles).map(p => p.provider));
    for (const p of ['vieneu', 'chatterbox', 'f5-tts', 'elevenlabs']) {
      assert.ok(exProviders.has(p), `examples/voice_profiles.example.json must include a "${p}" template`);
      assert.ok(engProviders.has(p), `engine/voice_profiles.example.json must include a "${p}" template`);
    }

    // Check universal_template.json & template_short_9x16.json trap cleanup
    for (const tplName of ['universal_template.json', 'template_short_9x16.json']) {
      const tplPath = path.join(PROJECT_DIR, 'examples', 'storyboards', tplName);
      const tpl = JSON.parse(fs.readFileSync(tplPath, 'utf8'));
      assert.strictEqual(typeof tpl.timeline.shots_count, 'number', `${tplName} timeline.shots_count must be numeric`);
      assert.strictEqual(typeof tpl.timeline.duration_per_shot_sec, 'number', `${tplName} timeline.duration_per_shot_sec must be numeric`);
      assert.strictEqual(typeof tpl.timeline.total_duration_sec, 'number', `${tplName} timeline.total_duration_sec must be numeric`);
      assert.strictEqual(typeof tpl.voice.target_density_wps, 'number', `${tplName} voice.target_density_wps must be numeric`);
      assert.strictEqual(tpl.audio_mix.bgm_volume, 0, `${tplName} audio_mix.bgm_volume must default to 0`);
      assert.strictEqual(tpl.audio_mix.bgm_path, undefined, `${tplName} must not force nonexistent bgm_path`);
      assert.ok(tpl.visuals && typeof tpl.visuals.provider === 'string' && tpl.visuals.provider.trim().length > 0, `${tplName} must declare explicit visuals.provider`);
      for (const sh of tpl.shots) {
        assert.strictEqual(typeof sh.duration_sec, 'number', `${tplName} shot.duration_sec must be numeric`);
        assert.strictEqual(sh.duration, undefined, `${tplName} shot must not duplicate duration`);
        assert.strictEqual(sh.text, undefined, `${tplName} shot must not duplicate text`);
        assert.strictEqual(sh.audio, undefined, `${tplName} shot must not duplicate audio.voiceover`);
        assert.strictEqual(sh.flow_prompt, undefined, `${tplName} shot must use canonical prompt`);
      }
      const tplLint = validator.lintStoryboard(tpl, { allowPlaceholders: true, projectDir: PROJECT_DIR, storyboardPath: tplPath });
      assert.strictEqual(tplLint.ok, true, `${tplName} must pass lintStoryboard with --allow-placeholders: ${JSON.stringify(tplLint.errors)}`);
    }

    // Check new concrete starter templates (0 errors, 0 warnings under CLI ./videogen validate --json)
    const cbStarterPath = path.join(PROJECT_DIR, 'examples', 'storyboards', 'template_en_chatterbox.json');
    const vnStarterPath = path.join(PROJECT_DIR, 'examples', 'storyboards', 'template_vi_vieneu.json');
    const cbStarter = JSON.parse(fs.readFileSync(cbStarterPath, 'utf8'));
    const vnStarter = JSON.parse(fs.readFileSync(vnStarterPath, 'utf8'));

    assert.strictEqual(cbStarter.voice.provider, 'chatterbox');
    assert.ok(cbStarter.shots.some(s => /\[(?:chuckle|laugh|cough)\]/.test(s.voice.text)), 'template_en_chatterbox.json must showcase Chatterbox paralinguistic tags');
    assert.strictEqual(vnStarter.voice.provider, 'vieneu');
    assert.strictEqual(vnStarter.voice.settings.backend, 'auto');

    for (const relTpl of [
      'examples/storyboards/template_en_chatterbox.json',
      'examples/storyboards/template_vi_vieneu.json',
      'examples/storyboards/hello_world_offline.json'
    ]) {
      const valRes = runCli(['validate', relTpl, '--json']);
      assert.strictEqual(valRes.status, 0, `./videogen validate ${relTpl} --json failed: ${valRes.stdout}\n${valRes.stderr}`);
      const valJson = JSON.parse(valRes.stdout);
      assert.strictEqual(valJson.ok, true);
      assert.strictEqual(valJson.errors.length, 0);
      assert.strictEqual(valJson.warnings.length, 0, `${relTpl} must have 0 warnings: ${JSON.stringify(valJson.warnings)}`);
    }

    // Zero-Leak scan on all new/updated template files
    const leakPatterns = doctor.buildLeakPatterns(PROJECT_DIR);
    for (const relFile of [
      'examples/voice_profiles.example.json',
      'engine/voice_profiles.example.json',
      'examples/storyboards/universal_template.json',
      'examples/storyboards/template_short_9x16.json',
      'examples/storyboards/template_en_chatterbox.json',
      'examples/storyboards/template_vi_vieneu.json'
    ]) {
      const text = fs.readFileSync(path.join(PROJECT_DIR, relFile), 'utf8');
      for (const lp of leakPatterns) {
        assert.strictEqual(lp.regex.test(text), false, `${relFile} must not trigger Zero-Leak pattern "${lp.name}"`);
      }
    }
    console.log('  [PASS] Unified voice_profiles & all starter/placeholder templates verified.\n');

    console.log('=== ALL PR-2 TTS PROVIDER REGISTRY TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] PR-2 TTS provider registry test suite failed:', err);
  process.exit(1);
});

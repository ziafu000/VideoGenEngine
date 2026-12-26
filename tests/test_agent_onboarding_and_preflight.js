'use strict';

/**
 * PR-1 Verification Suite: Agent-Native Onboarding, 6-Domain Discovery & Zero-Side-Effect Preflight
 * - ./videogen doctor --json (valid single-doc JSON, Zero-Leak masking, hardware/checks/next_step)
 * - ./videogen providers --json (all 6 domains, headless-first ordering, metadata fields, zero key leak)
 * - ./videogen init (flags, --channel-preset, .env non-overwrite, overwrite/traversal guards, canonical v2)
 * - ./videogen validate --json (JSON Pointer findings: placeholders, missing assets, WPS, guardrails, channel alias)
 * - ./videogen plan --json (5-level overrides, env/Python checks, requirements/<engine>.txt fix & CPU fallback)
 * - requirements/ split, .env.example cleanup, config.resolveTtsPython precedence, AGENTS.md Section 0 & skills/agent-onboarding.md
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../engine/config');
const doctor = require('../engine/doctor');
const capabilities = require('../engine/capabilities');
const initMod = require('../engine/init');
const planMod = require('../engine/plan');
const validator = require('../engine/storyboard_validator');

const PROJECT_DIR = config.PROJECT_DIR;
const VIDEOGEN_BIN = path.join(PROJECT_DIR, 'videogen');

console.log('=== RUNNING AGENT ONBOARDING, DISCOVERY & PREFLIGHT TEST SUITE ===\n');

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd: PROJECT_DIR,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...envOverrides }
  });
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pr1-test-'));

  try {
    // =========================================================================
    // Test 1: Zero npm deps, requirements/ split, .env.example & resolveTtsPython
    // =========================================================================
    console.log('Test 1: package.json zero-deps, requirements/ split, .env.example & resolveTtsPython...');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must have zero runtime dependencies');

    const reqEngines = ['vieneu', 'chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'f5-tts'];
    for (const eng of reqEngines) {
      const reqFile = path.join(PROJECT_DIR, 'requirements', `${eng}.txt`);
      assert.ok(fs.existsSync(reqFile), `requirements/${eng}.txt must exist`);
      const content = fs.readFileSync(reqFile, 'utf8');
      assert.ok(content.trim().length > 20, `requirements/${eng}.txt must contain opt-in spec`);
    }

    const rootReq = fs.readFileSync(path.join(PROJECT_DIR, 'requirements.txt'), 'utf8');
    const uncommentedRootLines = rootReq
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
    assert.deepStrictEqual(uncommentedRootLines, [], 'root requirements.txt must be a pure opt-in index comment file with zero unconditional installs');

    const envExample = fs.readFileSync(path.join(PROJECT_DIR, '.env.example'), 'utf8');
    assert.ok(!envExample.includes('# TTS_PROVIDER=f5-tts'), '.env.example must not contain stale # TTS_PROVIDER=f5-tts contradiction');
    assert.ok(envExample.includes('# TTS_PROVIDER=vieneu'), '.env.example must document built-in default TTS_PROVIDER=vieneu');
    for (const key of [
      'VIDEOGEN_TTS_PYTHON', 'VIENEU_PYTHON', 'CHATTERBOX_PYTHON',
      'OMNIVOICE_PYTHON', 'QWEN3_TTS_PYTHON', 'KOKORO_PYTHON', 'F5_PYTHON', 'YOUTUBE_CHANNELS_JSON'
    ]) {
      assert.ok(envExample.includes(key), `.env.example must document ${key}`);
    }
    const leakPatterns = doctor.buildLeakPatterns(PROJECT_DIR);
    for (const lp of leakPatterns) {
      assert.strictEqual(lp.regex.test(envExample), false, `.env.example must not trigger Zero-Leak pattern "${lp.name}"`);
    }

    // resolveTtsPython fallback chain: <ENGINE>_PYTHON > VIDEOGEN_TTS_PYTHON > legacy VIENEU_PYTHON (f5-tts) > system
    assert.strictEqual(
      config.resolveTtsPython('f5-tts', {
        env: { F5_PYTHON: '/opt/f5/bin/python', VIDEOGEN_TTS_PYTHON: '/opt/shared/bin/python', VIENEU_PYTHON: '/opt/vn/bin/python' },
        existsFn: () => false
      }),
      '/opt/f5/bin/python'
    );
    assert.strictEqual(
      config.resolveTtsPython('chatterbox', {
        env: { VIDEOGEN_TTS_PYTHON: '/opt/shared/bin/python' },
        existsFn: () => false
      }),
      '/opt/shared/bin/python'
    );
    assert.strictEqual(
      config.resolveTtsPython('f5-tts', {
        env: { VIENEU_PYTHON: '/opt/vn/bin/python' },
        existsFn: () => false
      }),
      '/opt/vn/bin/python',
      'f5-tts must keep legacy VIENEU_PYTHON fallback when F5_PYTHON and VIDEOGEN_TTS_PYTHON are unset'
    );
    assert.strictEqual(
      config.resolveTtsPython('kokoro', { env: {}, existsFn: () => false, platform: 'linux' }),
      'python3'
    );
    assert.strictEqual(
      config.resolveTtsPython('kokoro', { env: {}, existsFn: () => false, platform: 'win32' }),
      'python'
    );
    console.log('  [PASS] requirements/ split, .env.example & resolveTtsPython verified.\n');

    // =========================================================================
    // Test 2: ./videogen doctor --json (valid JSON, Zero-Leak masking, fields)
    // =========================================================================
    console.log('Test 2: ./videogen doctor --json structure & Zero-Leak masking...');
    const sampleGeminiSecret = ['AIza', 'SyFakeDoctorSecret99887766554433'].join('');
    const sampleGwSecret = ['sk', '-fake-doctor-gateway-secret-1234567890'].join('');
    const docCli = runCli(['doctor', '--json'], {
      GEMINI_API_KEY: sampleGeminiSecret,
      VIDEOGEN_GATEWAY_API_KEY: sampleGwSecret
    });
    assert.strictEqual(docCli.status, 0, `doctor --json must exit 0, got ${docCli.status}\nstderr=${docCli.stderr}\nstdout=${docCli.stdout}`);
    assert.ok(!docCli.stdout.includes('====='), 'doctor --json must NOT print ASCII banner noise to stdout');
    assert.ok(!docCli.stdout.includes(sampleGeminiSecret), 'doctor --json must NEVER leak GEMINI_API_KEY');
    assert.ok(!docCli.stdout.includes(sampleGwSecret), 'doctor --json must NEVER leak gateway secret');

    const docJson = JSON.parse(docCli.stdout);
    assert.strictEqual(docCli.stdout.trim().split('\n').length, 1, 'doctor --json must emit compact single-line JSON');
    assert.strictEqual(docJson.ok, true);
    assert.strictEqual(docJson.code, 'DOCTOR_OK');
    assert.ok(docJson.platform && docJson.platform.label);
    assert.ok(docJson.node && docJson.node.ok === true);
    assert.ok(docJson.ffmpeg && typeof docJson.ffmpeg.ok === 'boolean');
    assert.ok(docJson.ffprobe && typeof docJson.ffprobe.ok === 'boolean');
    assert.ok(docJson.hardware && typeof docJson.hardware.tier === 'string' && docJson.hardware.gpu);
    assert.ok(docJson.python && typeof docJson.python.ok === 'boolean' && docJson.python.uv);
    assert.ok(docJson.blender && typeof docJson.blender.ok === 'boolean');
    assert.ok(docJson.forma && typeof docJson.forma.ok === 'boolean');
    assert.ok(docJson.env_file && typeof docJson.env_file.exists === 'boolean');
    assert.ok(docJson.cdp && docJson.cdp.render && docJson.cdp.publish && docJson.cdp.isolation);
    assert.ok(docJson.zero_leak && docJson.zero_leak.ok === true);
    assert.ok(Array.isArray(docJson.checks) && docJson.checks.length >= 6);
    for (const c of docJson.checks) {
      assert.ok(typeof c.id === 'string' && typeof c.ok === 'boolean' && typeof c.status === 'string');
      assert.ok(Object.prototype.hasOwnProperty.call(c, 'fix_command'));
      assert.ok(Object.prototype.hasOwnProperty.call(c, 'fallback_suggestion'));
    }
    assert.ok(typeof docJson.next_step === 'string' && docJson.next_step.length > 0);
    // Ensure raw home username is masked if present in python/blender paths
    const rawUser = os.userInfo().username;
    if (rawUser && rawUser.length >= 3 && !['user', 'root', 'test'].includes(rawUser.toLowerCase())) {
      assert.ok(!docCli.stdout.includes(`/home/${rawUser}/`), 'doctor --json must mask /home/<user>/ paths');
      assert.ok(!docCli.stdout.includes(`/Users/${rawUser}/`), 'doctor --json must mask /Users/<user>/ paths');
    }
    console.log('  [PASS] ./videogen doctor --json verified cleanly.\n');

    // =========================================================================
    // Test 3: ./videogen providers --json (6 domains, headless-first, metadata)
    // =========================================================================
    console.log('Test 3: ./videogen providers --json (6 domains & headless-first ordering)...');
    const sampleProvSecret = ['sk', '-provider-secret-do-not-print-987654321'].join('');
    const provCli = runCli(['providers', '--json'], {
      GEMINI_API_KEY: sampleGeminiSecret,
      VIDEOGEN_GATEWAY_API_KEY: sampleProvSecret
    });
    assert.strictEqual(provCli.status, 0, `providers --json must exit 0: ${provCli.stderr}`);
    assert.ok(!provCli.stdout.includes(sampleGeminiSecret), 'providers --json must NEVER leak GEMINI_API_KEY');
    assert.ok(!provCli.stdout.includes(sampleProvSecret), 'providers --json must NEVER leak VIDEOGEN_GATEWAY_API_KEY');

    const provJson = JSON.parse(provCli.stdout);
    assert.strictEqual(provCli.stdout.trim().split('\n').length, 1, 'providers --json must emit compact single-line JSON');
    assert.strictEqual(provJson.providers, undefined, 'providers --json must not duplicate entries in a flat providers[] array');
    assert.strictEqual(provJson.ok, true);
    assert.strictEqual(provJson.code, 'PROVIDERS_OK');
    assert.ok(typeof provJson.next_step === 'string' && provJson.next_step.length > 0);

    const expectedDomains = ['video', 'image', 'llm', 'tts', 'previz_3d', 'publish'];
    for (const d of expectedDomains) {
      assert.ok(Array.isArray(provJson.domains[d]) && provJson.domains[d].length > 0, `providers --json must populate domain "${d}"`);
    }

    // Headless-first ordering: gemini, gateway, offline before optional google-flow CDP
    const videoIds = provJson.domains.video.map(p => p.id);
    assert.ok(videoIds.indexOf('gemini') < videoIds.indexOf('google-flow'), 'gemini must appear before google-flow');
    assert.ok(videoIds.indexOf('gateway') < videoIds.indexOf('google-flow'), 'gateway must appear before google-flow');
    assert.ok(videoIds.indexOf('offline') < videoIds.indexOf('google-flow'), 'offline smoke test must appear before google-flow');

    // Publish domain: stage_only primary first
    const publishIds = provJson.domains.publish.map(p => p.id);
    assert.strictEqual(publishIds[0], 'stage_only', 'stage_only must be listed first in publish domain');
    assert.ok(publishIds.includes('youtube_cdp') && publishIds.includes('facebook_cdp') && publishIds.includes('tiktok_cdp'));

    // 3D domain: blender + forma
    const previzIds = provJson.domains.previz_3d.map(p => p.id);
    assert.ok(previzIds.includes('blender') && previzIds.includes('forma'));

    // TTS domain: existing + planned opt-in engines + none
    const ttsIds = provJson.domains.tts.map(p => p.id);
    for (const tid of ['vieneu', 'f5-tts', 'chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'elevenlabs', 'none']) {
      assert.ok(ttsIds.includes(tid), `tts domain must include "${tid}"`);
    }

    // Every provider entry across all 6 domains has required metadata keys
    const requiredMetaKeys = [
      'id', 'domain', 'capabilities', 'mode', 'hardware', 'languages',
      'license', 'recommended', 'status', 'setup_hint', 'fix_command', 'fallback_suggestion'
    ];
    for (const domainKey of expectedDomains) {
      for (const entry of provJson.domains[domainKey]) {
        for (const k of requiredMetaKeys) {
          assert.ok(Object.prototype.hasOwnProperty.call(entry, k), `Provider "${entry.id}" (${domainKey}) missing required metadata key "${k}"`);
        }
      }
    }
    console.log('  [PASS] ./videogen providers --json 6-domain metadata & ordering verified.\n');

    // =========================================================================
    // Test 4: ./videogen init (flags, preset, .env safety, canonical v2)
    // =========================================================================
    console.log('Test 4: ./videogen init scaffolding, --channel-preset, .env safety & guards...');
    // 4a. Isolated projectDir: creates .env ONLY when absent, never overwrites existing secrets
    const isoProj = path.join(tmpDir, 'iso_project');
    fs.mkdirSync(path.join(isoProj, 'storyboards'), { recursive: true });
    fs.copyFileSync(path.join(PROJECT_DIR, '.env.example'), path.join(isoProj, '.env.example'));

    const init1 = initMod.initProject({
      projectDir: isoProj,
      slug: 'ep_alpha',
      lang: 'en',
      visual: 'gemini',
      tts: 'vieneu',
      aspect: '9:16',
      platforms: 'youtube,facebook,tiktok'
    });
    assert.strictEqual(init1.ok, true);
    assert.strictEqual(init1.env_created, true, 'init must create .env from .env.example when absent');
    assert.ok(fs.existsSync(path.join(isoProj, '.env')));

    // Write custom secret to .env and re-run init with a different slug: .env must NOT be overwritten
    const customEnvContent = '# CUSTOM_KEEP_ME=1\nYOUTUBE_CHANNEL_ID=KEEP_SECRET_VALUE\n';
    fs.writeFileSync(path.join(isoProj, '.env'), customEnvContent, 'utf8');
    const init2 = initMod.initProject({
      projectDir: isoProj,
      slug: 'ep_beta',
      lang: 'vi',
      visual: 'offline',
      tts: 'none',
      aspect: '16:9'
    });
    assert.strictEqual(init2.env_created, false, 'init must NOT overwrite existing .env');
    assert.strictEqual(fs.readFileSync(path.join(isoProj, '.env'), 'utf8'), customEnvContent);

    // 4b. Refusal on overwrite without --force, success with --force
    assert.throws(
      () => initMod.initProject({ projectDir: isoProj, slug: 'ep_alpha' }),
      (err) => err && err.code === 'FILE_EXISTS'
    );
    const initOverwrite = initMod.initProject({ projectDir: isoProj, slug: 'ep_alpha', force: true, visual: 'gateway', tts: 'none' });
    assert.strictEqual(initOverwrite.ok, true);

    // 4c. Refusal on path traversal slug via CLI (--json emits valid JSON & exits 1)
    for (const badSlug of ['../escape', 'dir/sub', '..', '.']) {
      const badRes = runCli(['init', '--slug', badSlug, '--out', path.join(tmpDir, 'never.json'), '--json']);
      assert.strictEqual(badRes.status, 1, `init must reject unsafe slug "${badSlug}"`);
      const badJson = JSON.parse(badRes.stdout);
      assert.strictEqual(badJson.ok, false);
    }

    // 4d. CLI init with examples/channel_preset.example.json + CLI override & canonical v2 shape
    const presetOut = path.join(tmpDir, 'preset_ep.json');
    const initPresetRes = runCli([
      'init',
      '--slug', 'preset_ep',
      '--channel-preset', 'examples/channel_preset.example.json',
      '--aspect', '16:9',
      '--out', presetOut,
      '--json'
    ]);
    assert.strictEqual(initPresetRes.status, 0, `init with preset failed: ${initPresetRes.stderr}\n${initPresetRes.stdout}`);
    const initPresetJson = JSON.parse(initPresetRes.stdout);
    assert.strictEqual(initPresetJson.ok, true);
    assert.strictEqual(initPresetJson.preset_applied, 'examples/channel_preset.example.json');
    assert.strictEqual(initPresetJson.config.aspect, '16:9', 'CLI --aspect must override channel preset aspect_ratio');
    assert.strictEqual(initPresetJson.config.visual, 'gemini', 'visual inherited from channel preset');
    assert.ok(initPresetJson.next_step.includes('validate'));

    const sbObj = JSON.parse(fs.readFileSync(presetOut, 'utf8'));
    assert.strictEqual(sbObj.version, '2.0');
    assert.strictEqual(sbObj.audio_mix.bgm_volume, 0);
    assert.strictEqual(sbObj.audio_mix.bgm_path, undefined, 'init must not force nonexistent assets/bgm.mp3');
    assert.strictEqual(sbObj.distribution.mode, 'stage_only');
    assert.ok(Array.isArray(sbObj.shots) && sbObj.shots.length >= 1);
    for (const sh of sbObj.shots) {
      assert.ok(typeof sh.duration_sec === 'number');
      assert.strictEqual(sh.duration, undefined, 'canonical v2 shot must not duplicate duration');
      assert.strictEqual(sh.text, undefined, 'canonical v2 shot must not duplicate text');
      assert.strictEqual(sh.flow_prompt, undefined, 'canonical v2 shot must not duplicate flow_prompt');
      assert.strictEqual(sh.audio, undefined, 'canonical v2 shot must not duplicate audio.voiceover');
      assert.ok(sh.prompt.includes('CLEAN FOOTAGE ONLY') && sh.prompt.includes('AUDIO: SFX ONLY'));
    }

    // Generated storyboard passes `./videogen validate --json` with 0 errors
    const valInitRes = runCli(['validate', presetOut, '--json']);
    assert.strictEqual(valInitRes.status, 0, `validate on init output must exit 0: ${valInitRes.stdout}`);
    const valInitJson = JSON.parse(valInitRes.stdout);
    assert.strictEqual(valInitJson.ok, true);
    assert.strictEqual(valInitJson.errors.length, 0);
    console.log('  [PASS] ./videogen init, preset merge, .env guard & canonical v2 verified.\n');

    // =========================================================================
    // Test 5: ./videogen validate --json (zero side effects & small-model linter)
    // =========================================================================
    console.log('Test 5: ./videogen validate --json linter rules & JSON Pointer paths...');
    // 5a. hello_world_offline.json -> 0 errors, 0 warnings
    const hwVal = runCli(['validate', 'examples/storyboards/hello_world_offline.json', '--json']);
    assert.strictEqual(hwVal.status, 0);
    const hwValJson = JSON.parse(hwVal.stdout);
    assert.strictEqual(hwValJson.ok, true);
    assert.strictEqual(hwValJson.errors.length, 0);
    assert.strictEqual(hwValJson.warnings.length, 0);

    // 5b. Synthetic storyboard triggering every linter rule
    const badSbPath = path.join(tmpDir, 'lint_cases.json');
    const badSb = {
      version: '2.0',
      project_name: 'lint_test',
      title: '${UNREPLACED_TITLE}',
      geometry: { aspect_ratio: '9:16', resolution: '1080p' },
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      voice: {
        provider: 'f5-tts',
        ref_audio: 'assets/voices/definitely_missing_ref.wav',
        target_density_wps: 2.0
      },
      audio_mix: {
        voice_volume: 1.0,
        sfx_volume: 0.25,
        bgm_path: 'assets/definitely_missing_bgm.mp3',
        bgm_volume: 0.2
      },
      youtube: {
        channel: 'unmapped_brand_alias',
        title: 'Test Title',
        visibility: 'private'
      },
      shots: [
        {
          id: 'shot_01',
          duration_sec: 4,
          prompt: 'A wide establishing shot of a sunny mountain road with drifting clouds.',
          voice: {
            speaker: 'narrator',
            text: 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen words in four seconds.'
          },
          ingredients: [
            { type: 'image', path: 'assets/missing_ingredient.png' }
          ]
        }
      ]
    };
    fs.writeFileSync(badSbPath, JSON.stringify(badSb, null, 2), 'utf8');

    const badValRes = runCli(['validate', badSbPath, '--json'], { YOUTUBE_CHANNELS_JSON: '' });
    assert.strictEqual(badValRes.status, 1, 'validate must exit 1 on errors');
    const badValJson = JSON.parse(badValRes.stdout);
    assert.strictEqual(badValJson.ok, false);

    const errCodes = badValJson.errors.map(e => `${e.code}@${e.path}`);
    assert.ok(errCodes.includes('UNRESOLVED_PLACEHOLDER@/title'), `Expected UNRESOLVED_PLACEHOLDER@/title in ${JSON.stringify(errCodes)}`);
    assert.ok(errCodes.includes('MISSING_ASSET_FILE@/audio_mix/bgm_path'), `Expected MISSING_ASSET_FILE@/audio_mix/bgm_path in ${JSON.stringify(errCodes)}`);
    assert.ok(errCodes.includes('MISSING_ASSET_FILE@/voice/ref_audio'), `Expected MISSING_ASSET_FILE@/voice/ref_audio in ${JSON.stringify(errCodes)}`);
    assert.ok(errCodes.includes('MISSING_ASSET_FILE@/shots/0/ingredients/0/path'), `Expected MISSING_ASSET_FILE@/shots/0/ingredients/0/path in ${JSON.stringify(errCodes)}`);

    const warnCodes = badValJson.warnings.map(w => `${w.code}@${w.path}`);
    assert.ok(warnCodes.includes('WPS_DENSITY_OVERFLOW@/shots/0/voice/text'), `Expected WPS_DENSITY_OVERFLOW in ${JSON.stringify(warnCodes)}`);
    assert.ok(warnCodes.includes('MISSING_PROMPT_GUARDRAIL@/shots/0/prompt'), `Expected MISSING_PROMPT_GUARDRAIL in ${JSON.stringify(warnCodes)}`);
    assert.ok(warnCodes.includes('UNCONFIGURED_CHANNEL_ALIAS@/youtube/channel'), `Expected UNCONFIGURED_CHANNEL_ALIAS in ${JSON.stringify(warnCodes)}`);

    // Verify WPS metadata fields
    const wpsWarn = badValJson.warnings.find(w => w.code === 'WPS_DENSITY_OVERFLOW');
    assert.ok(wpsWarn.word_count > 10 && wpsWarn.duration_sec === 4 && wpsWarn.computed_wps > 3 && wpsWarn.fix_hint);

    // Channel alias warning clears when YOUTUBE_CHANNELS_JSON maps it
    const syntheticChannelId = ['UC', '0123456789abcdefghijkl'].join('');
    const mappedLint = validator.lintStoryboard(badSb, {
      projectDir: PROJECT_DIR,
      storyboardPath: badSbPath,
      env: { YOUTUBE_CHANNELS_JSON: JSON.stringify({ unmapped_brand_alias: syntheticChannelId }) }
    });
    assert.ok(!mappedLint.warnings.some(w => w.code === 'UNCONFIGURED_CHANNEL_ALIAS'), 'Channel alias warning should clear when mapped in YOUTUBE_CHANNELS_JSON');

    // Upcoming TTS providers accepted by schema_v2 & validator
    for (const pName of ['chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro']) {
      const ttsCheck = validator.validateStoryboard({
        version: '2.0',
        project_name: 'tts_check',
        voice: { provider: pName },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
      });
      assert.strictEqual(ttsCheck.valid, true, `TTS provider "${pName}" must pass schema v2 validation: ${ttsCheck.errors.join('; ')}`);
    }

    // Missing file & invalid JSON exit non-zero while still emitting valid JSON
    const missingVal = runCli(['validate', path.join(tmpDir, 'does_not_exist.json'), '--json']);
    assert.strictEqual(missingVal.status, 1);
    assert.strictEqual(JSON.parse(missingVal.stdout).code, 'FILE_NOT_FOUND');

    const corruptPath = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{ bad json', 'utf8');
    const corruptVal = runCli(['validate', corruptPath, '--json']);
    assert.strictEqual(corruptVal.status, 1);
    assert.strictEqual(JSON.parse(corruptVal.stdout).code, 'INVALID_JSON');
    console.log('  [PASS] ./videogen validate --json linter & error handling verified.\n');

    // =========================================================================
    // Test 6: ./videogen plan --json (5-level overrides, env/Python deps, fixes)
    // =========================================================================
    console.log('Test 6: ./videogen plan --json override chain & dependency hints...');
    const planSb = {
      version: '2.0',
      project_name: 'plan_demo',
      geometry: { aspect_ratio: '9:16', resolution: '1080p' },
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      voice: { provider: 'vieneu', language: 'vi', target_density_wps: 2.5 },
      audio_mix: { voice_volume: 1.0, sfx_volume: 0.25, bgm_volume: 0 },
      distribution: { mode: 'stage_only', targets: ['youtube', 'tiktok'] },
      shots: [
        {
          id: 'shot_01',
          duration_sec: 6,
          prompt: 'Opening shot. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.',
          voice: { speaker: 'narrator', text: 'Short clean narration line here.' }
        },
        {
          id: 'shot_02',
          duration_sec: 6,
          provider: 'gateway',
          model: 'openai/sora-2',
          prompt: 'Second shot. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.',
          voice: { speaker: 'narrator', text: 'Second clean narration line.' }
        }
      ]
    };

    const planResult = await planMod.planStoryboard(planSb, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'plan_demo.json'),
      projectDir: PROJECT_DIR,
      env: {}, // GEMINI_API_KEY and VIDEOGEN_GATEWAY_URL unset
      checkPythonPkg: () => false // simulate missing vieneu python package
    });
    assert.strictEqual(planResult.ok, true);
    assert.strictEqual(planResult.readiness, 'needs_setup');
    assert.strictEqual(planResult.summary.shots_count, 2);
    assert.strictEqual(planResult.summary.total_duration_sec, 12);
    assert.strictEqual(planResult.shots[0].provider, 'gemini');
    assert.strictEqual(planResult.shots[0].provider_source, 'storyboard');
    assert.strictEqual(planResult.shots[1].provider, 'gateway');
    assert.strictEqual(planResult.shots[1].provider_source, 'shot');
    assert.ok(planResult.fix_commands.some(c => c.includes('GEMINI_API_KEY')), 'plan must report missing GEMINI_API_KEY');
    assert.ok(planResult.fix_commands.some(c => c.includes('pip install -r requirements/vieneu.txt')), 'plan must report exact requirements/vieneu.txt install command');
    assert.ok(typeof planResult.fallback_suggestion === 'string' && planResult.fallback_suggestion.length > 0);
    assert.ok(typeof planResult.next_step === 'string' && planResult.next_step.includes('--stage-only'));

    // CLI override level 1 takes precedence over shot/storyboard
    const cliOverridePlan = await planMod.planStoryboard(planSb, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'plan_demo.json'),
      projectDir: PROJECT_DIR,
      provider: 'gemini',
      model: 'gemini-omni-1.2-flash',
      env: { GEMINI_API_KEY: 'sample_key_placeholder' },
      checkPythonPkg: () => true
    });
    assert.strictEqual(cliOverridePlan.readiness, 'ready');
    assert.strictEqual(cliOverridePlan.shots[1].provider, 'gemini');
    assert.strictEqual(cliOverridePlan.shots[1].provider_source, 'cli');

    // CLI `./videogen plan` exits non-zero on invalid storyboard and still prints valid JSON
    const badPlanCli = runCli(['plan', badSbPath, '--json']);
    assert.strictEqual(badPlanCli.status, 1);
    assert.strictEqual(JSON.parse(badPlanCli.stdout).code, 'VALIDATION_FAILED');

    // CLI `./videogen plan` on hello_world_offline.json exits 0 & ready
    const hwPlanCli = runCli(['plan', 'examples/storyboards/hello_world_offline.json', '--json']);
    assert.strictEqual(hwPlanCli.status, 0);
    const hwPlanJson = JSON.parse(hwPlanCli.stdout);
    assert.strictEqual(hwPlanJson.ok, true);
    assert.strictEqual(hwPlanJson.readiness, 'ready');
    console.log('  [PASS] ./videogen plan --json override chain & dependency hints verified.\n');

    // =========================================================================
    // Test 7: Unknown flags on new commands, channel preset, & Section 0 budget
    // =========================================================================
    console.log('Test 7: Unknown flag rejection on init/validate/plan, preset & docs checks...');
    for (const cmd of ['init', 'validate', 'plan']) {
      const uRes = runCli([cmd, '--bogus-unknown-flag']);
      assert.strictEqual(uRes.status, 1, `Command "${cmd}" must reject unknown flags`);
      assert.match(uRes.stderr, /Unknown flag/i);
    }

    const presetExample = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'channel_preset.example.json'), 'utf8'));
    assert.strictEqual(presetExample.distribution.mode, 'stage_only');
    assert.strictEqual(presetExample.audio_mix.bgm_volume, 0);

    // AGENTS.md Section 0 token budget (<1,200 tokens) & strict 1-Owner-Per-Doc split
    const agentsMd = fs.readFileSync(path.join(PROJECT_DIR, 'AGENTS.md'), 'utf8');
    const sec0Start = agentsMd.indexOf('## 0. First-Run Agent Protocol');
    const sec1Start = agentsMd.indexOf('## 1. Project Mission');
    assert.ok(sec0Start > 0 && sec1Start > sec0Start, 'AGENTS.md must begin with Section 0 before Section 1');
    const sec0Text = agentsMd.slice(sec0Start, sec1Start);
    const sec0Words = sec0Text.trim().split(/\s+/).length;
    assert.ok(sec0Words < 550, `AGENTS.md Section 0 must stay ultra-compact (<1,200 tokens); got ${sec0Words} words`);
    assert.ok(sec0Text.includes('./videogen doctor --json') && sec0Text.includes('./videogen providers --json'));
    assert.ok(sec0Text.includes('./videogen init') && sec0Text.includes('./videogen validate') && sec0Text.includes('./videogen plan'));
    assert.ok(sec0Text.includes('skills/agent-onboarding.md') && sec0Text.includes('WORKFLOW.md'), 'AGENTS.md Section 0 must delegate to single-owner docs');
    assert.ok(!sec0Text.includes('### Common Errors -> Exact Fix'), 'AGENTS.md Section 0 must not duplicate the Error->Fix table owned by skills/agent-onboarding.md');

    const onboardSkillPath = path.join(PROJECT_DIR, 'skills', 'agent-onboarding.md');
    assert.ok(fs.existsSync(onboardSkillPath), 'skills/agent-onboarding.md must exist');
    const onboardSkill = fs.readFileSync(onboardSkillPath, 'utf8');
    assert.ok(onboardSkill.includes('1-Turn') && onboardSkill.includes('--stage-only') && onboardSkill.includes('Common Errors -> Exact Fix'));
    console.log(`  [PASS] Unknown flags, preset, AGENTS.md Section 0 (${sec0Words} words) & skills/agent-onboarding.md verified.\n`);

    console.log('=== ALL AGENT ONBOARDING, DISCOVERY & PREFLIGHT TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] Agent onboarding & preflight test suite failed:', err);
  process.exit(1);
});

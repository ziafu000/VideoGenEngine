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
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const doctor = require('../engine/doctor');
const capabilities = require('../engine/capabilities');
const initMod = require('../engine/init');
const planMod = require('../engine/plan');
const providers = require('../engine/providers');
const tts = require('../engine/tts');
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
  const cleanupPaths = [];

  try {
    // =========================================================================
    // Test 1: Zero npm deps, requirements/ split, .env.example & resolveTtsPython
    // =========================================================================
    console.log('Test 1: package.json zero-deps, requirements/ split, .env.example & resolveTtsPython...');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must have zero runtime dependencies');

    const parsePipRequirementLines = (raw) => raw
      .split(/\r?\n/)
      .map(l => l.replace(/\s+#.*$/, '').trim())
      .filter(l => l && !l.startsWith('#'));

    const pipSpecRegex = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:[<>=!~]{1,2}[^\s;]+)?|git\+https?:\/\/[^\s]+)$/;
    const reqEngines = ['vieneu', 'vieneu-onnx', 'chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'f5-tts'];
    for (const eng of reqEngines) {
      const reqFile = path.join(PROJECT_DIR, 'requirements', `${eng}.txt`);
      assert.ok(fs.existsSync(reqFile), `requirements/${eng}.txt must exist`);
      const activeSpecs = parsePipRequirementLines(fs.readFileSync(reqFile, 'utf8'));
      assert.ok(activeSpecs.length >= 1, `requirements/${eng}.txt must declare at least one active package requirement`);
      for (const spec of activeSpecs) {
        assert.match(spec, pipSpecRegex, `Invalid pip requirement specifier "${spec}" in requirements/${eng}.txt`);
      }
      if (eng === 'vieneu-onnx') {
        assert.ok(activeSpecs.some(s => /^onnxruntime(?:[<>=!~]|$)/i.test(s)), 'requirements/vieneu-onnx.txt must declare onnxruntime');
        assert.ok(!activeSpecs.some(s => /^torch(?:audio)?(?:[<>=!~]|$)/i.test(s)), 'requirements/vieneu-onnx.txt must remain torch-free');
      }
    }

    const rootReq = fs.readFileSync(path.join(PROJECT_DIR, 'requirements.txt'), 'utf8');
    const uncommentedRootLines = parsePipRequirementLines(rootReq);
    assert.deepStrictEqual(uncommentedRootLines, [], 'root requirements.txt must be a pure opt-in index comment file with zero unconditional installs');

    // Parse .env.example through the real consumer config.parseEnvLine into a normalized semantic map
    const envExample = fs.readFileSync(path.join(PROJECT_DIR, '.env.example'), 'utf8');
    const parsedEnvEntries = [];
    const parsedEnvMap = new Map();
    for (const rawLine of envExample.split(/\r?\n/)) {
      const uncommented = rawLine.replace(/^\s*#\s*/, '');
      const entry = config.parseEnvLine(uncommented);
      if (entry) {
        parsedEnvEntries.push(entry);
        if (!parsedEnvMap.has(entry.key)) parsedEnvMap.set(entry.key, []);
        parsedEnvMap.get(entry.key).push(entry.value);
      }
    }
    assert.deepStrictEqual(
      parsedEnvMap.get('TTS_PROVIDER'),
      ['vieneu'],
      '.env.example must define exactly one TTS_PROVIDER entry defaulting to "vieneu" (no stale f5-tts contradiction)'
    );
    for (const key of [
      'VIDEOGEN_TTS_PYTHON', 'VIENEU_PYTHON', 'CHATTERBOX_PYTHON',
      'OMNIVOICE_PYTHON', 'QWEN3_TTS_PYTHON', 'KOKORO_PYTHON', 'F5_PYTHON', 'YOUTUBE_CHANNELS_JSON'
    ]) {
      assert.ok(parsedEnvMap.has(key) && parsedEnvMap.get(key).length >= 1, `.env.example must parse key ${key} via config.parseEnvLine`);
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

    // Doctor preserves invalid_config status, forwards env to bridge check without mutating config.CDP_URL,
    // and never recommends planned requirements/kokoro.txt as a CPU fallback
    const origCdpUrl = config.CDP_URL;
    const docInvalidGw = await doctor.collectDoctorReport({
      silent: true,
      skipGpuProbe: true,
      hardware: { tier: 'cpu_only', cpu_cores: 4, total_ram_gb: 8, gpu: { available: false, vendor: 'none', name: null, vram_mb: 0, vram_gb: 0 } },
      env: {
        VIDEOGEN_GATEWAY_URL: 'http://evil.example.com',
        CDP_RENDER_HOST: '127.0.0.1',
        CDP_RENDER_PORT: '19991',
        CDP_PUBLISH_HOST: '127.0.0.1',
        CDP_PUBLISH_PORT: '19992'
      }
    });
    assert.strictEqual(config.CDP_URL, origCdpUrl, 'doctor with explicit env must not mutate global config.CDP_URL');
    assert.strictEqual(docInvalidGw.providers.gateway.status, 'invalid_config', 'doctor providers.gateway must preserve invalid_config');
    const docGwCheck = docInvalidGw.checks.find(c => c.id === 'provider_gateway');
    assert.strictEqual(docGwCheck && docGwCheck.status, 'invalid_config', 'doctor checks[provider_gateway] must preserve invalid_config');
    const docHwCheck = docInvalidGw.checks.find(c => c.id === 'hardware');
    assert.ok(!String(docHwCheck && docHwCheck.fallback_suggestion || '').includes('kokoro.txt'), 'doctor CPU fallback must not recommend planned requirements/kokoro.txt');

    // Doctor must mask home paths inside forma.label (both JSON report and console log)
    const sampleFormaPath = '/ho' + 'me/alice/tools/forma-3d';
    const docMaskedForma = await doctor.collectDoctorReport({
      silent: true,
      skipGpuProbe: true,
      env: {},
      formaModule: {
        findFormaRunner: () => ({ isFallback: false, version: '1.2.3', label: sampleFormaPath })
      }
    });
    assert.strictEqual(docMaskedForma.forma.label, '/ho' + 'me/<user>/tools/forma-3d', 'doctor forma.label must mask home username');
    const origConsoleLog = console.log;
    const formaLogs = [];
    try {
      console.log = (msg) => formaLogs.push(String(msg));
      doctor.checkOptional3DCapabilities({
        silent: false,
        previzModule: { findBlenderBinary: () => null },
        formaModule: { findFormaRunner: () => ({ isFallback: false, version: '1.2.3', label: sampleFormaPath }) }
      });
    } finally {
      console.log = origConsoleLog;
    }
    assert.ok(formaLogs.some(l => l.includes('/ho' + 'me/<user>/tools/forma-3d')) && !formaLogs.some(l => l.includes('alice')), 'checkOptional3DCapabilities must mask formaRunner.label');

    // Without explicit options.env, doctor must discover native port-9222 Chrome, propagate activeRenderUrl,
    // and execute live render-tab publish-route isolation checks
    const origFetchDoc = global.fetch;
    const savedCdpState = {
      CDP_URL: config.CDP_URL,
      CDP_RENDER_URL: config.CDP_RENDER_URL,
      CDP_PORT: config.CDP_PORT,
      CDP_RENDER_PORT: config.CDP_RENDER_PORT
    };
    const origEnvRenderPort = process.env.CDP_RENDER_PORT;
    const origEnvLegacyPort = process.env.CDP_PORT;
    const origEnvRenderHost = process.env.CDP_RENDER_HOST;
    const origEnvWinHost = process.env.WIN_HOST;
    delete process.env.CDP_RENDER_PORT;
    delete process.env.CDP_PORT;
    process.env.CDP_RENDER_HOST = '127.0.0.1';
    delete process.env.WIN_HOST;
    try {
      global.fetch = async (url) => {
        const u = String(url);
        if (u.startsWith('http://127.0.0.1:9222/json/version')) {
          return { ok: true, status: 200, json: async () => ({ Browser: 'Chrome/Native9222' }) };
        }
        if (u.startsWith('http://127.0.0.1:9222/json/list')) {
          return {
            ok: true,
            status: 200,
            json: async () => [{ id: 'tab1', type: 'page', title: 'Studio', url: 'https://studio.youtube.com/channel/test' }]
          };
        }
        throw new Error('ECONNREFUSED');
      };
      const docNative9222 = await doctor.collectDoctorReport({ silent: true, skipGpuProbe: true });
      assert.strictEqual(docNative9222.cdp.render.online, true, 'doctor must detect native Chrome on port 9222');
      assert.strictEqual(docNative9222.cdp.render.url, 'http://127.0.0.1:9222', 'doctor cdp.render.url must reflect discovered port 9222');
      assert.strictEqual(docNative9222.providers['google-flow'].ready, true, 'doctor providers["google-flow"] must reflect discovered port 9222');
      assert.strictEqual(docNative9222.providers['google-flow'].status, 'ready');
      const renderCheck = docNative9222.checks.find(c => c.id === 'cdp_render');
      assert.strictEqual(renderCheck && renderCheck.status, 'ready');
      assert.ok(renderCheck && renderCheck.message.includes('127.0.0.1:9222'), 'cdp_render check must report discovered port 9222');
      assert.strictEqual(docNative9222.cdp.isolation.ok, false, 'live render-tab isolation check must run against port 9222 and fail on studio.youtube.com tab');
      assert.ok(docNative9222.cdp.isolation.violations.some(v => v.code === 'CDP_RENDER_HOSTS_PUBLISH_ROUTES'));

      // Reset CDP globals and verify buildProvidersReport also discovers native port 9222 before healthCheck/resolveCdpUrl
      Object.assign(config, savedCdpState);
      const provNative9222 = await capabilities.buildProvidersReport({
        skipGpuProbe: true,
        skipPythonProbe: true
      });
      const flowVid9222 = provNative9222.domains.video.find(p => p.id === 'google-flow');
      const elevenTts9222 = provNative9222.domains.tts.find(p => p.id === 'elevenlabs');
      assert.strictEqual(flowVid9222 && flowVid9222.status, 'ready', 'providers google-flow must be ready on native port 9222');
      assert.ok(flowVid9222 && flowVid9222.setup_hint.includes('127.0.0.1:9222'), 'providers google-flow setup_hint must reflect port 9222');
      assert.strictEqual(elevenTts9222 && elevenTts9222.status, 'ready', 'providers elevenlabs must be ready on native port 9222');

      // Reset CDP globals and verify planStoryboard also discovers native port 9222 before providers.healthCheck
      Object.assign(config, savedCdpState);
      const planNative9222 = await planMod.planStoryboard({
        version: '2.0',
        project_name: 'flow_native_9222',
        mode: 'cinema_silent',
        tts: false,
        visuals: { provider: 'google-flow', model: 'omni-1.2' },
        shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
      }, { projectDir: PROJECT_DIR });
      const flowPlanReq9222 = planNative9222.requirements.find(r => r.id === 'visual:google-flow');
      assert.strictEqual(flowPlanReq9222 && flowPlanReq9222.status, 'ready', 'plan visual:google-flow must be ready on native port 9222');
    } finally {
      global.fetch = origFetchDoc;
      Object.assign(config, savedCdpState);
      if (origEnvRenderPort !== undefined) process.env.CDP_RENDER_PORT = origEnvRenderPort; else delete process.env.CDP_RENDER_PORT;
      if (origEnvLegacyPort !== undefined) process.env.CDP_PORT = origEnvLegacyPort; else delete process.env.CDP_PORT;
      if (origEnvRenderHost !== undefined) process.env.CDP_RENDER_HOST = origEnvRenderHost; else delete process.env.CDP_RENDER_HOST;
      if (origEnvWinHost !== undefined) process.env.WIN_HOST = origEnvWinHost; else delete process.env.WIN_HOST;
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

    // All 7 built-in TTS engines (vieneu, chatterbox, omnivoice, qwen3-tts, kokoro, f5-tts, elevenlabs) are implemented
    for (const liveId of ['vieneu', 'chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'f5-tts', 'elevenlabs']) {
      const entry = provJson.domains.tts.find(t => t.id === liveId);
      assert.ok(entry, `providers --json must include "${liveId}"`);
      assert.strictEqual(entry.implemented, true, `TTS "${liveId}" must be marked implemented`);
    }
    const kokoroEntry = provJson.domains.tts.find(t => t.id === 'kokoro');
    assert.strictEqual(kokoroEntry.mode, 'local-cpu');
    assert.strictEqual(kokoroEntry.recommended, 'en_cpu_fallback');
    const f5Entry = provJson.domains.tts.find(t => t.id === 'f5-tts');
    assert.ok(String(f5Entry.fallback_suggestion || '').includes('--tts kokoro'), 'f5-tts fallback should suggest --tts kokoro CPU option');

    // Built-in engine capabilities advertise Apache-2.0 (Built-in)
    assert.strictEqual(provJson.domains.video.find(p => p.id === 'offline').license, 'Apache-2.0 (Built-in)');
    assert.strictEqual(provJson.domains.publish.find(p => p.id === 'stage_only').license, 'Apache-2.0 (Built-in)');
    assert.strictEqual(provJson.domains.tts.find(p => p.id === 'none').license, 'Apache-2.0 (Built-in)');

    // Invalid gateway config preserves invalid_config; gateway-only ready emits --visual gateway in next_step
    const provInvalidGw = await capabilities.buildProvidersReport({
      env: { VIDEOGEN_GATEWAY_URL: 'http://evil.example.com' },
      skipGpuProbe: true,
      skipPythonProbe: true,
      probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
    });
    assert.strictEqual(provInvalidGw.domains.video.find(p => p.id === 'gateway').status, 'invalid_config');
    assert.strictEqual(provInvalidGw.domains.image.find(p => p.id === 'gateway').status, 'invalid_config');
    assert.strictEqual(provInvalidGw.domains.llm.find(p => p.id === 'gateway').status, 'invalid_config');

    const provGwOnly = await capabilities.buildProvidersReport({
      env: { VIDEOGEN_GATEWAY_URL: 'https://gateway.example.com', VIDEOGEN_GATEWAY_API_KEY: 'sample_token' },
      skipGpuProbe: true,
      skipPythonProbe: true,
      probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
    });
    assert.ok(provGwOnly.next_step.includes('--visual gateway'), `Expected --visual gateway in next_step when only gateway is ready, got: ${provGwOnly.next_step}`);

    // Explicit options.env must not leak module-cached config.TTS_PROVIDER
    const origConfigTtsProvider = config.TTS_PROVIDER;
    try {
      config.TTS_PROVIDER = 'elevenlabs';
      const provCleanEnv = await capabilities.buildProvidersReport({
        env: {},
        skipGpuProbe: true,
        skipPythonProbe: true,
        probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
      });
      assert.strictEqual(provCleanEnv.defaults.tts_provider, 'vieneu', 'providers report with explicit env: {} must not leak config.TTS_PROVIDER');
    } finally {
      config.TTS_PROVIDER = origConfigTtsProvider;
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

    // 4e. Offline init -> validate -> plan -> assemble AND run --stage-only work end-to-end with FFmpeg
    const offSlug = `offline_e2e_${process.pid}`;
    const offSbPath = path.join(tmpDir, `${offSlug}.json`);
    const offRenderDir = path.join(config.RENDERS_DIR, offSlug);
    const offMaster = path.join(config.OUTPUT_DIR, `${offSlug}_Master.mp4`);
    const offMasterLower = path.join(config.OUTPUT_DIR, `${offSlug}_master.mp4`);
    const offStageDir = path.join(config.OUTPUT_DIR, 'ready_to_publish', 'default', offSlug);
    cleanupPaths.push(offRenderDir, offMaster, offMasterLower, offStageDir);

    const initOffRes = runCli([
      'init', '--slug', offSlug, '--lang', 'en', '--visual', 'offline', '--tts', 'none', '--aspect', '16:9',
      '--out', offSbPath, '--json'
    ]);
    assert.strictEqual(initOffRes.status, 0, `init --visual offline failed: ${initOffRes.stderr}\n${initOffRes.stdout}`);
    const offSbObj = JSON.parse(fs.readFileSync(offSbPath, 'utf8'));
    assert.strictEqual(offSbObj.visuals.provider, 'offline');
    assert.notStrictEqual(offSbObj.visuals.pacing, 'static_cuts', 'offline silent storyboard must not set pacing: static_cuts');
    assert.strictEqual(offSbObj.mode, 'cinema_silent');
    assert.strictEqual(offSbObj.tts, false);

    fs.mkdirSync(offRenderDir, { recursive: true });
    execFileSync('ffmpeg', ['-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=#1E3A5F:s=320x180:d=1', '-frames:v', '1', path.join(offRenderDir, 'shot_01.png')], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=#8C4A1C:s=320x180:d=1', '-frames:v', '1', path.join(offRenderDir, 'shot_02.png')], { stdio: 'ignore' });

    const offAssembleRes = runCli(['assemble', offSbPath], { VIDEOGEN_SYNC_DOWNLOADS: '0' });
    assert.strictEqual(offAssembleRes.status, 0, `assemble on offline init storyboard must exit 0:\nstderr=${offAssembleRes.stderr}\nstdout=${offAssembleRes.stdout}`);
    assert.ok(fs.existsSync(offMaster), 'offline init assemble must produce master video');

    const offRunRes = runCli(['run', offSbPath, '--stage-only'], { VIDEOGEN_SYNC_DOWNLOADS: '0' });
    assert.strictEqual(offRunRes.status, 0, `run --stage-only on offline init storyboard must exit 0:\nstderr=${offRunRes.stderr}\nstdout=${offRunRes.stdout}`);
    assert.ok(fs.existsSync(path.join(offStageDir, 'video.mp4')), 'offline init run --stage-only must stage video.mp4');
    console.log('  [PASS] ./videogen init, preset merge, .env guard, canonical v2 & offline assemble/run verified.\n');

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

    // All implemented TTS providers (including omnivoice, qwen3-tts, kokoro, chatterbox, auto) pass schema v2 with 0 PLANNED_TTS_PROVIDER warnings
    for (const liveTts of ['chatterbox', 'omnivoice', 'qwen3-tts', 'kokoro', 'auto']) {
      const liveSb = {
        version: '2.0',
        project_name: 'tts_live_check',
        voice: { provider: liveTts, language: 'en' },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
      };
      const liveCheck = validator.validateStoryboard(liveSb);
      assert.strictEqual(liveCheck.valid, true, `TTS provider "${liveTts}" must pass schema v2 validation: ${liveCheck.errors.join('; ')}`);
      const liveLint = validator.lintStoryboard(liveSb, { projectDir: PROJECT_DIR, checkAssets: false });
      assert.ok(!liveLint.warnings.some(w => w.code === 'PLANNED_TTS_PROVIDER'), `Live TTS provider "${liveTts}" must not emit PLANNED_TTS_PROVIDER warning`);
    }
    assert.strictEqual(tts.resolveTtsProvider({ voice: { provider: 'kokoro' } }, {}), 'kokoro');

    // Custom unimplemented planned TTS provider still emits PLANNED_TTS_PROVIDER warning in lintStoryboard
    const plannedDemoId = `planned-demo-${process.pid}`;
    tts.registerTtsProvider({
      id: plannedDemoId,
      name: 'Planned Demo TTS',
      implemented: false,
      requirements_file: 'requirements/planned-demo.txt'
    });
    try {
      const plannedSb = {
        version: '2.0',
        project_name: 'tts_check',
        voice: { provider: plannedDemoId },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
      };
      const ttsCheck = validator.validateStoryboard(plannedSb);
      assert.strictEqual(ttsCheck.valid, true);
      const ttsLint = validator.lintStoryboard(plannedSb, { projectDir: PROJECT_DIR, checkAssets: false });
      assert.ok(
        ttsLint.warnings.some(w => w.code === 'PLANNED_TTS_PROVIDER' && w.path === '/voice/provider'),
        'Unimplemented custom TTS provider must emit PLANNED_TTS_PROVIDER warning'
      );
    } finally {
      tts.unregisterTtsProvider(plannedDemoId);
    }

    // Schema v2 & validator enforce distribution.mode, distribution.targets, and visuals.provider
    const schemaV2 = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'storyboards', 'schema_v2.json'), 'utf8'));
    assert.deepStrictEqual(schemaV2.properties.distribution.properties.mode.enum, ['stage_only', 'cdp_upload']);
    const badDistLint = validator.lintStoryboard({
      version: '2.0',
      project_name: 'bad_dist',
      visuals: { provider: '' },
      distribution: { mode: 'cdp', targets: 'youtube' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, { projectDir: PROJECT_DIR, checkAssets: false });
    assert.strictEqual(badDistLint.ok, false);
    const badDistPaths = badDistLint.errors.map(e => e.path);
    assert.ok(badDistPaths.includes('/visuals/provider'), `Expected /visuals/provider error in ${JSON.stringify(badDistPaths)}`);
    assert.ok(badDistPaths.includes('/distribution/mode'), `Expected /distribution/mode error in ${JSON.stringify(badDistPaths)}`);
    assert.ok(badDistPaths.includes('/distribution/targets'), `Expected /distribution/targets error in ${JSON.stringify(badDistPaths)}`);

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
    assert.ok(!planResult.requirements.some(r => String(r.fallback_suggestion || '').includes('kokoro.txt')), 'plan must not recommend planned requirements/kokoro.txt as a CPU fallback');
    assert.ok(typeof planResult.next_step === 'string' && planResult.next_step.includes('--stage-only'));

    // Unregistered / typo visual provider fails readiness with invalid_config (never PLAN_READY)
    const typoPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'typo_prov',
      tts: false,
      mode: 'cinema_silent',
      visuals: { provider: 'gemni' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, { projectDir: PROJECT_DIR, env: {} });
    assert.strictEqual(typoPlan.readiness, 'needs_setup');
    assert.strictEqual(typoPlan.code, 'PLAN_NEEDS_SETUP');
    const typoReq = typoPlan.requirements.find(r => r.id === 'visual:gemni');
    assert.ok(typoReq && typoReq.status === 'invalid_config' && typoReq.ok === false);
    assert.ok(!String(typoReq.fallback_suggestion || '').includes('or --visual offline'), 'plan fallback_suggestion must not suggest invalid --visual flag for plan/run');

    // Level-1 CLI precedence over shot/storyboard offline provider (including qualified --model and --provider offline)
    const shotOfflineSb = {
      version: '2.0',
      project_name: 'shot_offline_override',
      tts: false,
      mode: 'cinema_silent',
      visuals: { provider: 'offline' },
      shots: [{ id: 'shot_01', provider: 'offline', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    };
    const cliBeatsShotOffline = await planMod.planStoryboard(shotOfflineSb, {
      projectDir: PROJECT_DIR,
      provider: 'gemini',
      env: { GEMINI_API_KEY: 'sample_key_placeholder' }
    });
    assert.strictEqual(cliBeatsShotOffline.shots[0].provider, 'gemini', 'Level-1 CLI --provider must beat shot provider: offline');
    assert.strictEqual(cliBeatsShotOffline.shots[0].provider_source, 'cli');
    assert.strictEqual(providers.isOfflineVisualStoryboard(shotOfflineSb, { provider: 'gemini' }), false);

    const cliModelBeatsSbOffline = await planMod.planStoryboard({
      ...shotOfflineSb,
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, {
      projectDir: PROJECT_DIR,
      model: 'gemini/gemini-omni-1.2-flash',
      env: { GEMINI_API_KEY: 'sample_key_placeholder' }
    });
    assert.strictEqual(cliModelBeatsSbOffline.shots[0].provider, 'gemini', 'Level-1 CLI qualified --model must beat storyboard visuals.provider: offline');
    assert.strictEqual(cliModelBeatsSbOffline.shots[0].provider_source, 'cli');
    assert.strictEqual(providers.isOfflineVisualStoryboard(shotOfflineSb, { model: 'gemini/gemini-omni-1.2-flash' }), false);

    const cliOfflineBeatsShotFlow = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'cli_offline_override',
      tts: false,
      mode: 'cinema_silent',
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      shots: [{ id: 'shot_01', provider: 'google-flow', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, {
      projectDir: PROJECT_DIR,
      provider: 'offline',
      env: {}
    });
    assert.strictEqual(cliOfflineBeatsShotFlow.shots[0].provider, 'offline');
    assert.strictEqual(cliOfflineBeatsShotFlow.shots[0].qualified_model, 'offline/stills');
    assert.strictEqual(cliOfflineBeatsShotFlow.shots[0].provider_source, 'cli');
    assert.strictEqual(providers.isOfflineVisualStoryboard({
      visuals: { provider: 'gemini' },
      shots: [{ id: 'shot_01', provider: 'google-flow' }]
    }, { provider: 'offline' }), true);

    // Explicit options.env in plan must not leak module-cached config.TTS_PROVIDER
    const origConfigTtsInPlan = config.TTS_PROVIDER;
    try {
      config.TTS_PROVIDER = 'elevenlabs';
      const isolatedTtsPlan = await planMod.planStoryboard({
        version: '2.0',
        project_name: 'isolated_tts_env',
        visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello.' } }]
      }, {
        projectDir: PROJECT_DIR,
        env: { GEMINI_API_KEY: 'sample_key_placeholder' },
        checkPythonPkg: () => true
      });
      assert.strictEqual(isolatedTtsPlan.summary.tts_provider, 'vieneu', 'plan with explicit env must not leak config.TTS_PROVIDER');
      assert.strictEqual(isolatedTtsPlan.summary.requires_cdp_render, false);
    } finally {
      config.TTS_PROVIDER = origConfigTtsInPlan;
    }

    // Invalid VIDEOGEN_GATEWAY_URL fails readiness via providers.healthCheck with invalid_config
    const invalidGwPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'bad_gw',
      tts: false,
      mode: 'cinema_silent',
      visuals: { provider: 'gateway', model: 'openai/sora-2' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, { projectDir: PROJECT_DIR, env: { VIDEOGEN_GATEWAY_URL: 'http://evil.example.com' } });
    assert.strictEqual(invalidGwPlan.readiness, 'needs_setup');
    assert.ok(invalidGwPlan.requirements.some(r => r.id === 'visual:gateway' && r.status === 'invalid_config' && r.ok === false));

    // Newly promoted TTS providers (omnivoice, qwen3-tts, kokoro) emit actionable pip install fix_command when missing_dep
    for (const liveLocalTts of ['omnivoice', 'qwen3-tts', 'kokoro']) {
      const localTtsPlan = await planMod.planStoryboard({
        version: '2.0',
        project_name: `live_${liveLocalTts.replace(/[^a-z0-9]/g, '_')}`,
        visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
        voice: { provider: liveLocalTts },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello world.' } }]
      }, { projectDir: PROJECT_DIR, env: { GEMINI_API_KEY: 'sample_key_placeholder' }, checkPythonPkg: () => false });
      assert.strictEqual(localTtsPlan.readiness, 'needs_setup');
      const ttsReq = localTtsPlan.requirements.find(r => r.id === `tts:${liveLocalTts}`);
      assert.strictEqual(ttsReq && ttsReq.status, 'missing_dep');
      assert.strictEqual(ttsReq && ttsReq.install_cmd, `pip install -r requirements/${liveLocalTts}.txt`);
      assert.ok(String(localTtsPlan.fix_command || '').includes(`pip install -r requirements/${liveLocalTts}.txt`));
    }

    // Any future unimplemented planned TTS provider still never emits broken pip install && run next_step
    const plannedPlanId = `planned-plan-${process.pid}`;
    tts.registerTtsProvider({
      id: plannedPlanId,
      name: 'Planned Plan Demo',
      implemented: false,
      requirements_file: 'requirements/planned-demo.txt',
      fix_command: 'Switch voice.provider to "kokoro" or set "tts": false'
    });
    try {
      const plannedTtsPlan = await planMod.planStoryboard({
        version: '2.0',
        project_name: 'planned_demo',
        visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
        voice: { provider: plannedPlanId },
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello world.' } }]
      }, { projectDir: PROJECT_DIR, env: { GEMINI_API_KEY: 'sample_key_placeholder' } });
      assert.strictEqual(plannedTtsPlan.readiness, 'needs_setup');
      const ttsReq = plannedTtsPlan.requirements.find(r => r.id === `tts:${plannedPlanId}`);
      assert.strictEqual(ttsReq && ttsReq.status, 'planned');
      assert.ok(!String(plannedTtsPlan.fix_command || '').includes('pip install'), 'Planned TTS must not emit pip install fix_command');
      assert.ok(!String(plannedTtsPlan.next_step || '').includes('pip install'), 'Planned TTS must not emit pip install next_step');
    } finally {
      tts.unregisterTtsProvider(plannedPlanId);
    }

    // Publish mode precedence: --stage-only > --platform > storyboard.distribution.mode > stage_only
    const cdpPreflightSb = {
      version: '2.0',
      project_name: 'pub_mode_test',
      tts: false,
      mode: 'cinema_silent',
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      distribution: { mode: 'stage_only', targets: ['youtube'] },
      youtube: { channel: 'unmapped_alias', title: 'Test', visibility: 'private' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    };
    const platOverridePlan = await planMod.planStoryboard(cdpPreflightSb, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'pub_mode_test.json'),
      projectDir: PROJECT_DIR,
      platform: 'youtube',
      env: { GEMINI_API_KEY: 'sample_key_placeholder', YOUTUBE_CHANNELS_JSON: '' }
    });
    assert.strictEqual(platOverridePlan.publish.mode, 'cdp_upload');
    assert.strictEqual(platOverridePlan.summary.requires_cdp_publish, true);
    assert.ok(platOverridePlan.requirements.some(r => r.id === 'publish:youtube_channel' && r.ok === false));
    assert.ok(platOverridePlan.next_step.includes('--platform youtube') && !platOverridePlan.next_step.includes('--stage-only'));

    const sbCdpModePlan = await planMod.planStoryboard({
      ...cdpPreflightSb,
      distribution: { mode: 'cdp_upload', targets: ['youtube'] }
    }, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'pub_mode_test.json'),
      projectDir: PROJECT_DIR,
      env: { GEMINI_API_KEY: 'sample_key_placeholder', YOUTUBE_CHANNELS_JSON: '' }
    });
    assert.strictEqual(sbCdpModePlan.publish.mode, 'cdp_upload');
    assert.strictEqual(sbCdpModePlan.summary.requires_cdp_publish, true);
    assert.ok(sbCdpModePlan.requirements.some(r => r.id === 'publish:youtube_channel' && r.ok === false));
    assert.ok(sbCdpModePlan.next_step.includes('--platform youtube') && !sbCdpModePlan.next_step.includes('--stage-only'));

    // Derived --platform from storyboard distribution.mode: cdp_upload across single, all, stage_only-target, and unsupported pairs
    const cdpBaseSb = {
      version: '2.0',
      project_name: 'cdp_targets_test',
      tts: false,
      mode: 'cinema_silent',
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    };
    const cdpTiktokOnly = await planMod.planStoryboard({
      ...cdpBaseSb,
      distribution: { mode: 'cdp_upload', targets: ['tiktok'] }
    }, { storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'), projectDir: PROJECT_DIR, env: { GEMINI_API_KEY: 'sample_key_placeholder' } });
    assert.strictEqual(cdpTiktokOnly.next_step, './videogen run storyboards/cdp_targets_test.json --platform tiktok');

    const cdpAllTargets = await planMod.planStoryboard({
      ...cdpBaseSb,
      distribution: { mode: 'cdp_upload', targets: ['youtube', 'facebook', 'tiktok'] }
    }, { storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'), projectDir: PROJECT_DIR, env: { GEMINI_API_KEY: 'sample_key_placeholder' } });
    assert.strictEqual(cdpAllTargets.next_step, './videogen run storyboards/cdp_targets_test.json --platform all');

    const cdpStageTargetOnly = await planMod.planStoryboard({
      ...cdpBaseSb,
      distribution: { mode: 'cdp_upload', targets: ['stage_only'] }
    }, { storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'), projectDir: PROJECT_DIR, env: { GEMINI_API_KEY: 'sample_key_placeholder' } });
    assert.strictEqual(cdpStageTargetOnly.summary.requires_cdp_publish, false);
    assert.strictEqual(cdpStageTargetOnly.next_step, './videogen run storyboards/cdp_targets_test.json --stage-only');

    const cdpYtTiktokPair = await planMod.planStoryboard({
      ...cdpBaseSb,
      distribution: { mode: 'cdp_upload', targets: ['youtube', 'tiktok'] }
    }, { storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'), projectDir: PROJECT_DIR, env: { GEMINI_API_KEY: 'sample_key_placeholder' } });
    assert.strictEqual(
      cdpYtTiktokPair.next_step,
      './videogen run storyboards/cdp_targets_test.json --no-upload && ./videogen upload storyboards/cdp_targets_test.json && ./videogen tiktok storyboards/cdp_targets_test.json'
    );

    // CLI visual overrides forwarded onto run & rePlanCmd, never onto assemble
    const cliOverrideNextStep = await planMod.planStoryboard({
      ...cdpBaseSb,
      visuals: { provider: 'google-flow', model: 'omni-1.2' },
      distribution: { mode: 'stage_only', targets: ['stage_only'] }
    }, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'),
      projectDir: PROJECT_DIR,
      provider: 'gemini',
      model: 'gemini-omni-1.2-flash',
      stageOnly: true,
      env: { GEMINI_API_KEY: 'sample_key_placeholder' }
    });
    assert.strictEqual(
      cliOverrideNextStep.next_step,
      './videogen run storyboards/cdp_targets_test.json --provider gemini --model gemini-omni-1.2-flash --stage-only'
    );

    const plannedRePlanId = `planned-replan-${process.pid}`;
    tts.registerTtsProvider({
      id: plannedRePlanId,
      name: 'Planned Replan Demo',
      implemented: false,
      fix_command: 'Switch voice.provider to "kokoro"'
    });
    try {
      const cliOverrideRePlan = await planMod.planStoryboard({
        ...cdpBaseSb,
        voice: { provider: plannedRePlanId },
        tts: true,
        mode: undefined,
        shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Hello.' } }]
      }, {
        storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'),
        projectDir: PROJECT_DIR,
        provider: 'gemini',
        imageModel: 'gemini-nano-banana-3',
        stageOnly: true,
        env: { GEMINI_API_KEY: 'sample_key_placeholder' }
      });
      assert.ok(
        cliOverrideRePlan.next_step.includes('./videogen plan storyboards/cdp_targets_test.json --provider gemini --image-model gemini-nano-banana-3 --stage-only --json'),
        `rePlanCmd must forward CLI visual overrides, got: ${cliOverrideRePlan.next_step}`
      );
    } finally {
      tts.unregisterTtsProvider(plannedRePlanId);
    }

    const offlineAssembleCmd = await planMod.planStoryboard({
      ...cdpBaseSb,
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' }
    }, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'),
      projectDir: PROJECT_DIR,
      provider: 'offline',
      env: {}
    });
    assert.strictEqual(
      offlineAssembleCmd.next_step,
      './videogen assemble storyboards/cdp_targets_test.json',
      'assemble next_step must never include --provider/--model flags'
    );

    // Voiced offline storyboard must emit run (not assemble) so TTS is not skipped
    const offlineVoicedPlan = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'offline_voiced_test',
      visuals: { provider: 'offline' },
      voice: { provider: 'vieneu', language: 'vi' },
      shots: [{ id: 'shot_01', duration_sec: 5, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.', voice: { text: 'Spoken narration line.' } }]
    }, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'offline_voiced_test.json'),
      projectDir: PROJECT_DIR,
      env: {},
      checkPythonPkg: () => true
    });
    assert.strictEqual(
      offlineVoicedPlan.next_step,
      './videogen run storyboards/offline_voiced_test.json --stage-only',
      'voiced offline storyboard must emit ./videogen run (not assemble)'
    );

    // External storyboard path outside projectDir must stay unmasked in emitted CLI commands
    const externalSbPath = '/ho' + 'me/alice/channels/ep01.json';
    const externalPathPlan = await planMod.planStoryboard({
      ...cdpBaseSb,
      visuals: { provider: 'offline' }
    }, {
      storyboardPath: externalSbPath,
      projectDir: PROJECT_DIR,
      stageOnly: true,
      env: {}
    });
    assert.strictEqual(externalPathPlan.storyboard, externalSbPath);
    assert.strictEqual(
      externalPathPlan.next_step,
      `./videogen run ${externalSbPath} --stage-only`,
      'external storyboard path in next_step must stay runnable and unmasked'
    );

    // Invalid --platform value fails readiness with publish:platform invalid_config
    const badPlatformPlan = await planMod.planStoryboard(cdpBaseSb, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'cdp_targets_test.json'),
      projectDir: PROJECT_DIR,
      platform: 'yt',
      env: { GEMINI_API_KEY: 'sample_key_placeholder' }
    });
    assert.strictEqual(badPlatformPlan.readiness, 'needs_setup');
    assert.strictEqual(badPlatformPlan.code, 'PLAN_NEEDS_SETUP');
    const badPlatReq = badPlatformPlan.requirements.find(r => r.id === 'publish:platform');
    assert.ok(badPlatReq && badPlatReq.status === 'invalid_config' && badPlatReq.ok === false && badPlatReq.fix_command);
    assert.ok(!badPlatformPlan.next_step.includes('--platform yt'), 'rePlanCmd must not echo invalid --platform value');

    const stageOverridePlan = await planMod.planStoryboard(cdpPreflightSb, {
      storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'pub_mode_test.json'),
      projectDir: PROJECT_DIR,
      platform: 'youtube',
      stageOnly: true,
      env: { GEMINI_API_KEY: 'sample_key_placeholder', YOUTUBE_CHANNELS_JSON: '' }
    });
    assert.strictEqual(stageOverridePlan.publish.mode, 'stage_only');
    assert.strictEqual(stageOverridePlan.summary.requires_cdp_publish, false);
    assert.strictEqual(stageOverridePlan.readiness, 'ready');
    assert.ok(stageOverridePlan.next_step.includes('--stage-only'));

    // Non-YouTube CDP target (--platform tiktok / facebook) must NOT fail on unmapped youtube.channel
    for (const nonYtPlat of ['tiktok', 'facebook']) {
      const nonYtPlan = await planMod.planStoryboard(cdpPreflightSb, {
        storyboardPath: path.join(PROJECT_DIR, 'storyboards', 'pub_mode_test.json'),
        projectDir: PROJECT_DIR,
        platform: nonYtPlat,
        env: { GEMINI_API_KEY: 'sample_key_placeholder', YOUTUBE_CHANNELS_JSON: '' }
      });
      assert.strictEqual(nonYtPlan.publish.mode, 'cdp_upload');
      assert.deepStrictEqual(nonYtPlan.publish.targets, [nonYtPlat]);
      assert.strictEqual(nonYtPlan.readiness, 'ready', `--platform ${nonYtPlat} must not require YouTube channel alias mapping`);
      assert.ok(!nonYtPlan.requirements.some(r => r.id === 'publish:youtube_channel'));
    }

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

    // CLI `./videogen plan` on hello_world_offline.json exits 0, ready, and agrees with providers.isOfflineVisualStoryboard
    const hwSbObj = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'storyboards', 'hello_world_offline.json'), 'utf8'));
    assert.strictEqual(providers.isOfflineVisualStoryboard(hwSbObj), true, 'hello_world_offline.json must be offline for run/render too');
    const hwPlanCli = runCli(['plan', 'examples/storyboards/hello_world_offline.json', '--stage-only', '--json']);
    assert.strictEqual(hwPlanCli.status, 0);
    const hwPlanJson = JSON.parse(hwPlanCli.stdout);
    assert.strictEqual(hwPlanJson.ok, true);
    assert.strictEqual(hwPlanJson.readiness, 'ready');
    assert.deepStrictEqual(hwPlanJson.summary.visual_providers, ['offline']);
    assert.strictEqual(hwPlanJson.summary.requires_cdp_render, false);

    // Silent-cinema storyboard omitting visuals.provider must NOT be misclassified as offline (matches default google-flow)
    const silentDefaultSb = {
      version: '2.0',
      project_name: 'silent_default_prov',
      mode: 'cinema_silent',
      tts: false,
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    };
    assert.strictEqual(providers.isOfflineVisualStoryboard(silentDefaultSb, {}, {}), false);
    const silentDefaultPlan = await planMod.planStoryboard(silentDefaultSb, { projectDir: PROJECT_DIR, env: {} });
    assert.deepStrictEqual(silentDefaultPlan.summary.visual_providers, ['google-flow']);
    assert.strictEqual(silentDefaultPlan.summary.requires_cdp_render, true);

    // Mixed offline + online shots: renderStoryboard skips offline shots cleanly without throwing Provider not found
    let mixedMockCalls = 0;
    providers.registerProvider({
      id: 'mixed-r3-mock',
      name: 'Mixed R3 Mock',
      requiresBridge: false,
      bridgeTabs: [],
      capabilities: { image: true, video: true },
      async generateVideo({ outputPath }) {
        mixedMockCalls++;
        execFileSync('ffmpeg', [
          '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=24:d=0.5',
          '-f', 'lavfi', '-i', 'sine=f=440:d=0.5', '-c:v', 'libx264', '-preset', 'ultrafast',
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', outputPath
        ], { stdio: 'ignore' });
        return { path: outputPath };
      }
    });
    try {
      const mixedSb = {
        version: '2.0',
        project_name: 'mixed_offline_online',
        mode: 'cinema_silent',
        tts: false,
        shots: [
          { id: 'shot_01', provider: 'offline', duration_sec: 3, prompt: 'Offline still. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' },
          { id: 'shot_02', provider: 'mixed-r3-mock', model: 'mock-v1', duration_sec: 3, prompt: 'Online clip. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }
        ]
      };
      assert.strictEqual(providers.isOfflineVisualStoryboard(mixedSb, {}, {}), false);
      assert.strictEqual(providers.storyboardRequiresBridge(mixedSb, { env: {} }), false);
      assert.deepStrictEqual(providers.getRequiredBridgeTabs(mixedSb, { env: {} }), []);
      const mixedRendersDir = path.join(tmpDir, 'mixed_r3_renders');
      const mixedSummary = await providers.renderStoryboard(mixedSb, { rendersDir: mixedRendersDir, env: {} });
      assert.strictEqual(mixedSummary.failedCount, 0);
      assert.strictEqual(mixedMockCalls, 1);
      assert.ok(mixedSummary.results.some(r => r.shotId === 'shot_01' && r.status === 'offline'));
      assert.ok(mixedSummary.results.some(r => r.shotId === 'shot_02' && r.status === 'rendered'));
    } finally {
      providers.unregisterProvider('mixed-r3-mock');
    }
    console.log('  [PASS] ./videogen plan --json override chain & dependency hints verified.\n');

    // =========================================================================
    // Test 7: Unknown flags on new commands & channel preset schema contract
    // =========================================================================
    console.log('Test 7: Unknown flag rejection on init/validate/plan & channel preset contract...');
    for (const cmd of ['init', 'validate', 'plan']) {
      const uRes = runCli([cmd, '--bogus-unknown-flag']);
      assert.strictEqual(uRes.status, 1, `Command "${cmd}" must reject unknown flags`);
      assert.match(uRes.stderr, /Unknown flag/i);
    }

    const titleFlagRes = runCli(['init', '--slug', 'no_title_flag', '--title', 'Custom Title', '--json']);
    assert.strictEqual(titleFlagRes.status, 1, 'init must reject unrequired --title flag');
    assert.match(titleFlagRes.stderr, /Unknown flag/i);

    const planVideoModelRes = runCli(['plan', 'examples/storyboards/hello_world_offline.json', '--video-model', 'omni-1.2', '--json']);
    assert.strictEqual(planVideoModelRes.status, 1, 'plan must reject unrequired --video-model flag');
    assert.match(planVideoModelRes.stderr, /Unknown flag/i);

    const loadedPreset = initMod.loadChannelPreset('examples/channel_preset.example.json', { projectDir: PROJECT_DIR });
    assert.strictEqual(loadedPreset.data.distribution.mode, 'stage_only');
    assert.strictEqual(loadedPreset.data.audio_mix.bgm_volume, 0);
    console.log('  [PASS] Unknown flags & channel preset contract verified.\n');

    console.log('=== ALL AGENT ONBOARDING, DISCOVERY & PREFLIGHT TESTS PASSED ===');
  } finally {
    for (const p of cleanupPaths) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] Agent onboarding & preflight test suite failed:', err);
  process.exit(1);
});

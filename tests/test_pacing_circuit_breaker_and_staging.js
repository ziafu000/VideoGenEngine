/**
 * Unit & Integration Tests for Flow Pacing, Fail-Closed Circuit Breaker, and --stage-only Export:
 *   1. Bounded random pacing/jitter (FLOW_JITTER_MIN_MS / FLOW_JITTER_MAX_MS) in config, flow, pipeline_loop
 *   2. Fail-closed circuit breaker (CAPTCHA, human-verification, rate-limit, flow-credit-banner, consecutive policy refusals)
 *   3. Optional --stage-only CLI flag & ready_to_publish bundle export + path-traversal rejection + default CDP auto-upload preservation
 *   4. .env.example placeholders, doctor.checkFlowGuardrails(), and Zero-Leak pre-commit coverage
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const jev = require('../engine/jev');
const flow = require('../engine/flow');
const stage = require('../engine/stage');
const doctor = require('../engine/doctor');
const pipelineLoop = require('../engine/pipeline_loop');
const compositor = require('../engine/compositor');
const providers = require('../engine/providers');
const googleFlowProvider = require('../engine/providers/google_flow');
const youtube = require('../engine/youtube');
const facebook = require('../engine/facebook');
const tiktok = require('../engine/tiktok_uploader');
const cdpMod = require('../engine/cdp');

console.log('=== RUNNING FLOW PACING, CIRCUIT BREAKER & STAGE-ONLY TEST SUITE ===\n');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-antiban-pr2-'));

function createSyntheticMp4(filePath, color = 'navy') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`,
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    filePath
  ], { stdio: 'ignore' });
}

function makeMockFlowCdp(overrides = {}) {
  let open = true;
  let refCount = 1;
  const calls = {
    send: [],
    evaluate: [],
    clickMouse: [],
    reloads: 0
  };

  const cdp = {
    calls,
    isOpen: () => open,
    retain: () => { refCount++; },
    close: (force = false) => {
      if (force) {
        refCount = 0;
        open = false;
      } else {
        refCount = Math.max(0, refCount - 1);
      }
    },
    send: async (method, params = {}) => {
      calls.send.push({ method, params });
      if (method === 'Page.reload') calls.reloads++;
      if (typeof overrides.send === 'function') {
        return await overrides.send(method, params, calls);
      }
      return {};
    },
    clickMouse: async (x, y) => {
      calls.clickMouse.push({ x, y });
      if (typeof overrides.clickMouse === 'function') {
        return await overrides.clickMouse(x, y, calls);
      }
    },
    evaluate: async (expr) => {
      calls.evaluate.push(expr);
      if (typeof overrides.evaluate === 'function') {
        return await overrides.evaluate(expr, calls);
      }
      return null;
    },
    releaseMemory: async () => {}
  };
  return cdp;
}

// ============================================================================
// TEST 1: Bounded Random Pacing / Jitter
// ============================================================================
async function testBoundedJitter() {
  console.log('Test 1: Bounded random pacing / jitter (config, flow prompt/tab switches, pipeline_loop)...');

  // 1a. Defaults: 4000..12000ms
  const def = config.getFlowJitterConfig({ env: {} });
  assert.deepStrictEqual(def, { minMs: 4000, maxMs: 12000 }, 'Default jitter bounds must be 4000..12000ms');
  assert.strictEqual(config.DEFAULT_FLOW_JITTER_MIN_MS, 4000);
  assert.strictEqual(config.DEFAULT_FLOW_JITTER_MAX_MS, 12000);

  // 1b. Inclusive bounds with deterministic RNG
  assert.strictEqual(config.computeFlowJitterMs({ env: {}, rng: () => 0 }), 4000, 'rng=0 must return minMs');
  assert.strictEqual(config.computeFlowJitterMs({ env: {}, rng: () => 0.9999999 }), 12000, 'rng~1 must return maxMs');
  assert.strictEqual(config.computeFlowJitterMs({ env: {}, rng: () => 1 }), 12000, 'rng=1 must clamp to maxMs');
  const mid = config.computeFlowJitterMs({ env: {}, rng: () => 0.5 });
  assert.ok(mid >= 4000 && mid <= 12000, `Midpoint ${mid} must be in [4000, 12000]`);

  // 200 samples with Math.random stay strictly within [minMs, maxMs]
  for (let i = 0; i < 200; i++) {
    const sample = config.computeFlowJitterMs({ env: {} });
    assert.ok(Number.isInteger(sample) && sample >= 4000 && sample <= 12000, `Sample ${sample} out of bounds`);
  }

  // 1c. Inverted env values safely swap
  const swapped = config.getFlowJitterConfig({
    env: { FLOW_JITTER_MIN_MS: '15000', FLOW_JITTER_MAX_MS: '5000' }
  });
  assert.deepStrictEqual(swapped, { minMs: 5000, maxMs: 15000 }, 'Inverted min/max must swap cleanly');

  // 1d. Invalid / negative env values safely fall back to defaults
  const invalid = config.getFlowJitterConfig({
    env: { FLOW_JITTER_MIN_MS: '-250', FLOW_JITTER_MAX_MS: 'not-a-number' }
  });
  assert.deepStrictEqual(invalid, { minMs: 4000, maxMs: 12000 }, 'Invalid/negative values must fall back to defaults');

  // 1e. Zero-ms fast test mode (0/0) skips sleep cleanly
  const zeroSleeps = [];
  const zeroWaited = await config.sleepWithFlowJitter({
    env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
    sleepFn: async (ms) => { zeroSleeps.push(ms); }
  });
  assert.strictEqual(zeroWaited, 0);
  assert.strictEqual(zeroSleeps.length, 0, '0/0 jitter mode must not invoke sleepFn');

  // 1f. Prompt submission jitter in engine/flow.js: 1st submission has no pre-jitter, 2nd applies bounded jitter
  const promptSleeps = [];
  const promptCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: ''
        };
      }
      if (expr.includes('.ProseMirror') && expr.includes('readyToSubmit')) {
        return { ok: true, textEntered: 'Prompt...', chipsCount: 0, readyToSubmit: true };
      }
      if (expr.includes('getBoundingClientRect')) {
        return { ready: true, x: 500, y: 500, w: 40, h: 40 };
      }
      return null;
    }
  });

  const submitOpts = {
    cdp: promptCdp,
    env: {},
    rng: () => 0.25,
    sleepFn: async (ms) => { promptSleeps.push(ms); },
    postSubmitWaitMs: 0,
    useJev: false
  };
  const r1 = await flow.submitPrompt('Shot 1 scene', submitOpts);
  assert.strictEqual(r1.submitted, true);
  assert.strictEqual(promptSleeps.length, 0, 'First prompt submission on a fresh session should not pre-sleep');

  const r2 = await flow.submitPrompt('Shot 2 scene', submitOpts);
  assert.strictEqual(r2.submitted, true);
  assert.strictEqual(promptSleeps.length, 1, 'Second prompt submission must apply bounded random jitter');
  assert.ok(promptSleeps[0] >= 4000 && promptSleeps[0] <= 12000, `Prompt jitter ${promptSleeps[0]} must be in [4000, 12000]`);

  // 1g. Tab / project switch jitter in engine/flow.js (openFlowProject & getFlowClient)
  const tabSleeps = [];
  let currentProjectHref = 'https://flow.google.com/project/proj-a';
  const navCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr === 'location.href') return currentProjectHref;
      return true;
    },
    send: async (method, params) => {
      if (method === 'Page.navigate' && params.url) currentProjectHref = params.url;
      return {};
    }
  });
  await flow.openFlowProject('https://flow.google.com/project/proj-b', {
    cdp: navCdp,
    env: {},
    rng: () => 0.75,
    sleepFn: async (ms) => { tabSleeps.push(ms); }
  });
  assert.strictEqual(tabSleeps.length, 1, 'openFlowProject switching projects must apply bounded jitter');
  assert.ok(tabSleeps[0] >= 4000 && tabSleeps[0] <= 12000, `Project switch jitter ${tabSleeps[0]} must be in [4000, 12000]`);

  // Tab switch via getFlowClient with injected getClientFn
  const clientSwitchSleeps = [];
  const fakeTabClient = makeMockFlowCdp();
  await flow.getFlowClient(null, {
    getClientFn: async () => fakeTabClient,
    paceTabSwitch: true,
    env: {},
    rng: () => 0.5,
    sleepFn: async (ms) => { clientSwitchSleeps.push(ms); }
  });
  assert.strictEqual(clientSwitchSleeps.length, 1, 'getFlowClient tab switch must apply bounded jitter');
  assert.ok(clientSwitchSleeps[0] >= 4000 && clientSwitchSleeps[0] <= 12000);

  // 1h. Inter-episode jitter in engine/pipeline_loop.js (runLoop)
  const loopSleeps = [];
  const ep1 = { project: { id: 'jitter_ep_1', title: 'Ep 1' }, shots: [{ id: 's1', duration: 1 }] };
  const ep2 = { project: { id: 'jitter_ep_2', title: 'Ep 2' }, shots: [{ id: 's1', duration: 1 }] };
  const origAssemble = compositor.assembleStoryboard;
  const origWinDl = config.WIN_DOWNLOADS_DIR;
  const createdFiles = [];
  const createdDirs = [];
  try {
    config.WIN_DOWNLOADS_DIR = null;
    compositor.assembleStoryboard = async (sb) => {
      const out = path.join(tmpRoot, `${sb.project.id}_master.mp4`);
      fs.writeFileSync(out, `video_${sb.project.id}`);
      createdFiles.push(out);
      return { outputVideoPath: out, duration: 1.0 };
    };
    createdDirs.push(
      path.join(config.RENDERS_DIR, 'jitter_ep_1'),
      path.join(config.AUDIO_DIR, 'jitter_ep_1'),
      path.join(config.RENDERS_DIR, 'jitter_ep_2'),
      path.join(config.AUDIO_DIR, 'jitter_ep_2')
    );

    const loopRes = await pipelineLoop.runLoop([ep1, ep2], {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      noUpload: true,
      lockDir: path.join(tmpRoot, 'locks'),
      env: {},
      rng: () => 0.5,
      sleepFn: async (ms) => { loopSleeps.push(ms); }
    });
    assert.strictEqual(loopRes.success, true);
    assert.strictEqual(loopRes.completed.length, 2);
    assert.strictEqual(loopSleeps.length, 1, 'runLoop must apply bounded random jitter once between 2 episodes');
    assert.ok(loopSleeps[0] >= 4000 && loopSleeps[0] <= 12000, `Loop jitter ${loopSleeps[0]} must be in [4000, 12000]`);

    // Verify 0/0 fast mode skips sleep between episodes
    const fastSleeps = [];
    await pipelineLoop.runLoop([ep1, ep2], {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      noUpload: true,
      lockDir: path.join(tmpRoot, 'locks'),
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      sleepFn: async (ms) => { fastSleeps.push(ms); }
    });
    assert.strictEqual(fastSleeps.length, 0, 'runLoop with 0/0 jitter env must not sleep between episodes');
  } finally {
    compositor.assembleStoryboard = origAssemble;
    config.WIN_DOWNLOADS_DIR = origWinDl;
    for (const f of createdFiles) { try { fs.unlinkSync(f); } catch {} }
    for (const d of createdDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }

  console.log('  [PASS] Bounded random jitter verified across config, flow, and pipeline_loop.\n');
}

// ============================================================================
// TEST 2: Fail-Closed Circuit Breaker
// ============================================================================
async function testCircuitBreaker() {
  console.log('Test 2: Fail-closed circuit breaker (CAPTCHA, human-verification, rate-limit, flow-credit-banner, consecutive policy refusals)...');

  // 2a. Threshold config parsing
  assert.strictEqual(config.getFlowCircuitBreakerThreshold({ env: {} }), 2);
  assert.strictEqual(config.getFlowCircuitBreakerThreshold({ env: { FLOW_CIRCUIT_BREAKER_THRESHOLD: '3' } }), 3);
  assert.strictEqual(config.getFlowCircuitBreakerThreshold({ env: { FLOW_CIRCUIT_BREAKER_THRESHOLD: '0' } }), 2, 'Threshold 0 must fall back to 2');
  assert.strictEqual(config.getFlowCircuitBreakerThreshold({ env: { FLOW_CIRCUIT_BREAKER_THRESHOLD: '-5' } }), 2);
  assert.strictEqual(config.getFlowCircuitBreakerThreshold({ env: { FLOW_CIRCUIT_BREAKER_THRESHOLD: 'abc' } }), 2);

  // 2b. jev.detectCircuitBreakerSignal immediate halt triggers
  const captchaSig = jev.detectCircuitBreakerSignal('Please complete the CAPTCHA challenge to continue', { useJev: false });
  assert.strictEqual(captchaSig.triggered, true);
  assert.strictEqual(captchaSig.immediate, true);
  assert.strictEqual(captchaSig.reason, 'captcha');
  assert.strictEqual(captchaSig.action, 'halt');

  const captchaDomSig = jev.detectCircuitBreakerSignal({ text: '', domSignals: { hasCaptchaIframe: true } }, { useJev: false });
  assert.strictEqual(captchaDomSig.triggered, true);
  assert.strictEqual(captchaDomSig.immediate, true);
  assert.strictEqual(captchaDomSig.reason, 'captcha');
  assert.strictEqual(captchaDomSig.action, 'halt');

  // Passive reCAPTCHA privacy footer must NOT trigger false positive
  const passiveFooter = jev.detectCircuitBreakerSignal('Protected by reCAPTCHA and the Google Privacy Policy apply.', { useJev: false });
  assert.strictEqual(passiveFooter.triggered, false, 'Passive reCAPTCHA footer must not trigger circuit breaker');

  const humanSig = jev.detectCircuitBreakerSignal('Please verify you are human to proceed', { useJev: false });
  assert.strictEqual(humanSig.triggered, true);
  assert.strictEqual(humanSig.immediate, true);
  assert.strictEqual(humanSig.reason, 'human_verification');
  assert.strictEqual(humanSig.action, 'halt');

  const humanViSig = jev.detectCircuitBreakerSignal('Vui lòng xác minh bạn là con người để tiếp tục', { useJev: false });
  assert.strictEqual(humanViSig.triggered, true);
  assert.strictEqual(humanViSig.immediate, true);
  assert.strictEqual(humanViSig.reason, 'human_verification');

  const rateSig = jev.detectCircuitBreakerSignal('Error 429: Rate limit exceeded, too many requests', { useJev: false });
  assert.strictEqual(rateSig.triggered, true);
  assert.strictEqual(rateSig.immediate, true);
  assert.strictEqual(rateSig.reason, 'rate_limit');
  assert.strictEqual(rateSig.action, 'halt');

  const rateStatusSig = jev.detectCircuitBreakerSignal({ text: '', domSignals: { httpStatus: 429 } }, { useJev: false });
  assert.strictEqual(rateStatusSig.triggered, true);
  assert.strictEqual(rateStatusSig.immediate, true);
  assert.strictEqual(rateStatusSig.reason, 'rate_limit');

  const creditSig = jev.detectCircuitBreakerSignal({ text: '', domSignals: { hasCreditBanner: true, creditBannerText: 'Out of credits' } }, { useJev: false });
  assert.strictEqual(creditSig.triggered, true);
  assert.strictEqual(creditSig.immediate, true);
  assert.strictEqual(creditSig.reason, 'flow_credit_banner');
  assert.strictEqual(creditSig.action, 'halt');

  const creditTextSig = jev.detectCircuitBreakerSignal('flow-credit-banner visible on page', { useJev: false });
  assert.strictEqual(creditTextSig.triggered, true);
  assert.strictEqual(creditTextSig.immediate, true);
  assert.strictEqual(creditTextSig.reason, 'flow_credit_banner');

  // Safety invariant: even if Jev obstacleFn suggests "click" or "solve" on CAPTCHA, action is forced to "halt"
  const jevForcedHalt = jev.detectCircuitBreakerSignal('Unusual puzzle modal appeared', {
    useJev: true,
    obstacleFn: () => ({ has_obstacle: true, obstacle_type: 'captcha', action: 'click', confidence: 0.98 })
  });
  assert.strictEqual(jevForcedHalt.triggered, true);
  assert.strictEqual(jevForcedHalt.immediate, true);
  assert.strictEqual(jevForcedHalt.reason, 'captcha');
  assert.strictEqual(jevForcedHalt.action, 'halt', 'CAPTCHA must NEVER map to click/solve/bypass');

  // Policy refusal signal
  const policySig = jev.detectCircuitBreakerSignal('This prompt violates our content policy and was blocked', { useJev: false });
  assert.strictEqual(policySig.triggered, true);
  assert.strictEqual(policySig.immediate, false);
  assert.strictEqual(policySig.reason, 'policy_refusal');
  assert.strictEqual(policySig.action, 'count_refusal');

  // 2c. FlowCircuitBreaker state machine: immediate halts
  for (const [label, payload, expectedReason] of [
    ['CAPTCHA', { text: 'CAPTCHA verification required' }, 'captcha'],
    ['human-verification', { text: 'Verify you are human' }, 'human_verification'],
    ['rate-limit', { text: 'Too many requests (HTTP 429)' }, 'rate_limit'],
    ['flow-credit-banner', { domSignals: { hasCreditBanner: true, creditBannerText: 'Bạn đã hết tín dụng Google Flow' } }, 'flow_credit_banner']
  ]) {
    const b = new flow.FlowCircuitBreaker({ env: {}, useJev: false });
    assert.throws(
      () => b.inspect(payload),
      (err) => {
        assert.strictEqual(flow.isCircuitBreakerError(err), true, `${label} must throw FlowCircuitBreakerError`);
        assert.strictEqual(err.reason, expectedReason);
        assert.strictEqual(err.fatal, true);
        assert.strictEqual(err.immediate, true);
        return true;
      }
    );
    assert.strictEqual(b.tripped, true, `${label} must leave circuit breaker latched tripped`);
    assert.throws(() => b.assertOpen(), /Flow Circuit Breaker/i);
  }

  // 2d. Consecutive policy refusals + reset on success (default threshold = 2)
  const policyBreaker = new flow.FlowCircuitBreaker({ env: {}, useJev: false });
  assert.strictEqual(policyBreaker.threshold, 2);

  // 1st refusal -> does NOT trip
  const firstRef = policyBreaker.inspect({ text: 'Prompt was blocked due to policy violation' });
  assert.strictEqual(firstRef.triggered, true);
  assert.strictEqual(firstRef.tripped, false);
  assert.strictEqual(policyBreaker.consecutivePolicyRefusals, 1);
  assert.strictEqual(policyBreaker.tripped, false);

  // Successful turn -> resets counter to 0
  policyBreaker.recordSuccess();
  assert.strictEqual(policyBreaker.consecutivePolicyRefusals, 0, 'Success must reset consecutive refusal counter to 0');

  // Refusal after success -> counter = 1 (still open)
  const afterSuccessRef = policyBreaker.inspect({ text: 'Vi phạm chính sách an toàn' });
  assert.strictEqual(afterSuccessRef.tripped, false);
  assert.strictEqual(policyBreaker.consecutivePolicyRefusals, 1);

  // 2nd consecutive refusal -> trips immediately!
  assert.throws(
    () => policyBreaker.inspect({ text: 'This violates our safety guidelines' }),
    (err) => {
      assert.strictEqual(flow.isCircuitBreakerError(err), true);
      assert.strictEqual(err.reason, 'consecutive_policy_refusals');
      assert.strictEqual(err.consecutiveRefusals, 2);
      assert.strictEqual(err.threshold, 2);
      assert.strictEqual(err.fatal, true);
      return true;
    }
  );
  assert.strictEqual(policyBreaker.tripped, true);

  // 2e. Integration with flow.submitPrompt: CAPTCHA in DOM halts immediately with zero clicks/inputs
  const captchaCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: true,
          hasCaptchaElement: false,
          alertText: ''
        };
      }
      throw new Error('Must never reach prompt entry after CAPTCHA detected');
    }
  });
  await assert.rejects(
    () => flow.submitPrompt('Any prompt', { cdp: captchaCdp, useJev: false }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'captcha'
  );
  assert.strictEqual(captchaCdp.calls.clickMouse.length, 0, 'Must never click anything when CAPTCHA is present');

  // 2f. Integration with flow.waitForRender: rate limit halts immediately; 2 consecutive refusals halt (no double-counting!)
  const rateCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: 'Too many requests - rate limit reached'
        };
      }
      return { hasPending: false, isReady: false };
    }
  });
  await assert.rejects(
    () => flow.waitForRender(10, { cdp: rateCdp, pollIntervalMs: 10, useJev: false }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'rate_limit'
  );

  // Verify 1 refusal in waitForRender (even when alert + tile both carry policy refusal text) increments counter by EXACTLY 1,
  // a successful waitForRender resets it to 0, and 2 consecutive refusals trip the circuit breaker!
  const sharedWaitBreaker = new flow.FlowCircuitBreaker({ env: {}, useJev: false });
  let renderMode = 'refusal';
  let renderTick = 0;
  const refusalWaitCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: renderMode === 'refusal' ? 'Prompt violates our content policy' : ''
        };
      }
      if (renderMode === 'refusal') {
        return {
          hasPending: false,
          isReady: false,
          pct: null,
          error: 'Prompt violates our content policy',
          refusal: 'Prompt violates our content policy'
        };
      }
      renderTick++;
      return renderTick === 1
        ? { hasPending: true, isReady: false, pct: '50%', error: null, refusal: null }
        : { hasPending: false, isReady: true, pct: '100%', error: null, refusal: null };
    }
  });
  // Turn 1: policy refusal -> counter becomes 1 (NOT tripped, NOT double-counted!)
  await assert.rejects(
    () => flow.waitForRender(10, { cdp: refusalWaitCdp, circuitBreaker: sharedWaitBreaker, pollIntervalMs: 10, useJev: false }),
    (err) => !flow.isCircuitBreakerError(err) && err.isPolicyRefusal === true
  );
  assert.strictEqual(sharedWaitBreaker.consecutivePolicyRefusals, 1, 'Single policy refusal must count exactly once');
  assert.strictEqual(sharedWaitBreaker.tripped, false);

  // Turn 2: success -> resets counter to 0
  renderMode = 'success';
  renderTick = 0;
  assert.strictEqual(
    await flow.waitForRender(10, { cdp: refusalWaitCdp, circuitBreaker: sharedWaitBreaker, pollIntervalMs: 10, useJev: false }),
    true
  );
  assert.strictEqual(sharedWaitBreaker.consecutivePolicyRefusals, 0, 'Successful waitForRender must reset refusal counter to 0');

  // Turn 3 + Turn 4: 2 consecutive refusals -> Turn 3 does not trip, Turn 4 trips fail-closed!
  renderMode = 'refusal';
  await assert.rejects(
    () => flow.waitForRender(10, { cdp: refusalWaitCdp, circuitBreaker: sharedWaitBreaker, pollIntervalMs: 10, useJev: false }),
    (err) => !flow.isCircuitBreakerError(err) && err.isPolicyRefusal === true
  );
  assert.strictEqual(sharedWaitBreaker.consecutivePolicyRefusals, 1);
  await assert.rejects(
    () => flow.waitForRender(10, { cdp: refusalWaitCdp, circuitBreaker: sharedWaitBreaker, pollIntervalMs: 10, useJev: false }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'consecutive_policy_refusals' && err.consecutiveRefusals === 2
  );
  assert.strictEqual(sharedWaitBreaker.tripped, true);

  // 2g. Integration with flow.generateImage: human-verification modal halts immediately WITHOUT reload or retries
  const humanImgCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('findVisibleSettingsTrigger') && expr.includes('isProjectRoute')) return 'ready';
      if (expr.includes('flow-agent-mode-switch')) return 'off';
      if (expr.includes('NEW_AGENT_UI_SELECTOR') || expr.includes('new_agent_ui')) return 'manual_editor';
      if (expr.includes('findVisibleSettingsTrigger')) return 'Nano Banana 3 crop_16_9 x1';
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: 'Verify you are human before continuing'
        };
      }
      return null;
    }
  });
  await assert.rejects(
    () => flow.generateImage({
      prompt: 'Test image',
      outputPath: path.join(tmpRoot, 'never.png'),
      retries: 3,
      cdp: humanImgCdp,
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'human_verification'
  );
  assert.strictEqual(humanImgCdp.calls.reloads, 0, 'Circuit breaker must halt immediately without reloading or retrying');
  assert.strictEqual(humanImgCdp.calls.clickMouse.length, 0, 'Must never click through human verification');

  // 2h. Integration with pipelineLoop.runLoop: circuit breaker error propagates immediately and NEVER starts episode 2
  const startedEpisodes = [];
  const origRenderSb = providers.renderStoryboard;
  const origReqBridge = providers.storyboardRequiresBridge;
  const origGetTabs = providers.getRequiredBridgeTabs;
  const cbEp1 = { project: { id: 'cb_ep_1', title: 'CB Ep 1' }, shots: [{ id: 'shot_01', prompt: 'Scene 1' }] };
  const cbEp2 = { project: { id: 'cb_ep_2', title: 'CB Ep 2' }, shots: [{ id: 'shot_01', prompt: 'Scene 2' }] };
  const cbSleeps = [];
  try {
    providers.storyboardRequiresBridge = () => false;
    providers.getRequiredBridgeTabs = () => [];
    providers.renderStoryboard = async (sb, opts) => {
      startedEpisodes.push(sb.project.id);
      opts.circuitBreaker.inspect({ text: 'CAPTCHA verification required' });
    };

    await assert.rejects(
      () => pipelineLoop.runLoop([cbEp1, cbEp2], {
        skipBridge: true,
        skipVoice: true,
        noUpload: true,
        lockDir: path.join(tmpRoot, 'cb_locks'),
        sleepFn: async (ms) => { cbSleeps.push(ms); },
        env: { FLOW_JITTER_MIN_MS: '4000', FLOW_JITTER_MAX_MS: '12000' }
      }),
      (err) => flow.isCircuitBreakerError(err) && err.reason === 'captcha',
      'runLoop must propagate FlowCircuitBreakerError immediately'
    );
    assert.deepStrictEqual(startedEpisodes, ['cb_ep_1'], 'runLoop must NOT continue to episode 2 after circuit breaker trips');
    assert.strictEqual(cbSleeps.length, 0, 'runLoop must NOT sleep inter-episode jitter after circuit breaker trips');
  } finally {
    providers.renderStoryboard = origRenderSb;
    providers.storyboardRequiresBridge = origReqBridge;
    providers.getRequiredBridgeTabs = origGetTabs;
    try { fs.rmSync(path.join(config.RENDERS_DIR, 'cb_ep_1'), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(config.AUDIO_DIR, 'cb_ep_1'), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(config.RENDERS_DIR, 'cb_ep_2'), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(config.AUDIO_DIR, 'cb_ep_2'), { recursive: true, force: true }); } catch {}
  }

  console.log('  [PASS] Fail-closed circuit breaker verified across jev, flow, and pipeline_loop.\n');
}

// ============================================================================
// TEST 3: --stage-only Bundle Export, Traversal Rejection & Default CDP Upload
// ============================================================================
async function testStageOnlyAndDefaultCdp() {
  console.log('Test 3: --stage-only export, path-traversal rejection, and default CDP auto-upload preservation...');

  const stageOutRoot = path.join(tmpRoot, 'stage_output');
  const synthVideo = path.join(tmpRoot, 'sample_master.mp4');
  const synthThumb = path.join(tmpRoot, 'sample_thumb.jpg');
  createSyntheticMp4(synthVideo, 'teal');
  fs.writeFileSync(synthThumb, Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9]));

  // 3a. Bundle creation with explicit thumbnail + secret scrubbing
  const secretToken = ['sk', 'proj', 'NeverWriteIntoStagedMetadata1234567890'].join('-');
  const staged = stage.stagePublishBundle({
    videoPath: synthVideo,
    thumbnailPath: synthThumb,
    channel: 'demo_channel',
    storyboardId: 'episode_01',
    storyboard: {
      youtube: {
        title: `Episode 01 Overview (${secretToken})`,
        description: `Clean description Bearer ${secretToken}`,
        tags: ['tutorial', 'automation', 'Tutorial'],
        visibility: 'unlisted'
      }
    },
    durationSec: 1.0,
    artifactHash: 'abc123def456',
    outputDir: stageOutRoot,
    projectDir: tmpRoot
  });

  const expectedDir = path.join(stageOutRoot, 'ready_to_publish', 'demo_channel', 'episode_01');
  assert.strictEqual(staged.dir, expectedDir);
  assert.ok(fs.existsSync(path.join(expectedDir, 'video.mp4')), 'video.mp4 must exist');
  assert.ok(fs.existsSync(path.join(expectedDir, 'thumbnail.jpg')), 'thumbnail.jpg must exist');
  assert.ok(fs.existsSync(path.join(expectedDir, 'metadata.json')), 'metadata.json must exist');

  const meta = JSON.parse(fs.readFileSync(path.join(expectedDir, 'metadata.json'), 'utf8'));
  assert.strictEqual(meta.storyboardId, 'episode_01');
  assert.strictEqual(meta.channel, 'demo_channel');
  assert.deepStrictEqual(meta.tags, ['tutorial', 'automation'], 'Tags must be normalized and deduplicated');
  assert.deepStrictEqual(meta.artifacts, {
    video: 'video.mp4',
    thumbnail: 'thumbnail.jpg',
    metadata: 'metadata.json'
  });
  assert.ok(meta.stagedAt && !Number.isNaN(Date.parse(meta.stagedAt)), 'stagedAt must be a valid ISO timestamp');
  const rawMetaStr = JSON.stringify(meta);
  assert.strictEqual(rawMetaStr.includes(secretToken), false, 'metadata.json must scrub secret tokens');
  assert.strictEqual(rawMetaStr.includes(tmpRoot), false, 'metadata.json must not leak local absolute paths');
  assert.strictEqual(
    stage.sanitizeMetadataText(`Auth Bearer abcdef123456 and key ${secretToken}`),
    'Auth Bearer [REDACTED] and key [REDACTED]',
    'sanitizeMetadataText must replace non-capturing secret patterns cleanly without prepending match offsets'
  );

  // 3b. Fallback thumbnail extraction from video.mp4 when no thumbnail file exists
  const extracted = stage.stagePublishBundle({
    videoPath: synthVideo,
    channel: null,
    storyboardId: 'episode_auto_thumb',
    storyboard: { title: 'Auto Thumb Episode' },
    outputDir: stageOutRoot,
    projectDir: tmpRoot
  });
  assert.strictEqual(extracted.metadata.channel, 'default', 'Omitted channel must default to "default"');
  assert.ok(extracted.thumbnailPath && fs.existsSync(extracted.thumbnailPath), 'Fallback ffmpeg extraction should produce thumbnail.jpg');
  assert.ok(fs.statSync(extracted.thumbnailPath).size > 100, 'Extracted thumbnail.jpg should be non-empty');

  // 3c. Path-traversal rejection on <channel> and <storyboardId>
  const badSegments = ['../escape', '../../etc', 'foo/bar', 'foo\\bar', 'bad\0null', '.', '..'];
  for (const bad of badSegments) {
    assert.throws(
      () => stage.stagePublishBundle({
        videoPath: synthVideo,
        channel: bad,
        storyboardId: 'valid_ep',
        outputDir: stageOutRoot,
        projectDir: tmpRoot
      }),
      /Stage Export Error/i,
      `Must reject traversal/unsafe channel: ${JSON.stringify(bad)}`
    );
    assert.throws(
      () => stage.stagePublishBundle({
        videoPath: synthVideo,
        channel: 'valid_ch',
        storyboardId: bad,
        outputDir: stageOutRoot,
        projectDir: tmpRoot
      }),
      /Stage Export Error/i,
      `Must reject traversal/unsafe storyboardId: ${JSON.stringify(bad)}`
    );
  }
  assert.strictEqual(fs.existsSync(path.join(stageOutRoot, 'escape')), false, 'No escaped directory may be created');

  // 3d. runPipelineForStoryboard with stageOnly=true skips CDP publish & uploaders;
  //     default mode (stageOnly=false, noUpload=false) preserves CDP auto-upload behavior!
  const epStageId = `stage_unit_${process.pid}`;
  const epDefaultId = `default_cdp_${process.pid}`;
  const origAssemble = compositor.assembleStoryboard;
  const origYt = youtube.uploadVideo;
  const origFb = facebook.uploadReel;
  const origTt = tiktok.uploadSingleShortToTikTok;
  const origIso = cdpMod.assertCdpPublishIsolation;
  const origWinDl = config.WIN_DOWNLOADS_DIR;
  const manifestPath = path.join(config.OUTPUT_DIR, 'publication_manifest.json');
  const prevManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;

  let ytCalls = 0;
  let fbCalls = 0;
  let ttCalls = 0;
  let isoCalls = 0;

  try {
    config.WIN_DOWNLOADS_DIR = null;
    cdpMod.assertCdpPublishIsolation = async () => { isoCalls++; return { ok: true }; };
    youtube.uploadVideo = async () => { ytCalls++; return { videoId: 'vid_mock_1' }; };
    facebook.uploadReel = async () => { fbCalls++; return { confirmed: true }; };
    tiktok.uploadSingleShortToTikTok = async () => { ttCalls++; return { ok: true }; };
    compositor.assembleStoryboard = async (sb) => {
      const out = path.join(tmpRoot, `${sb.project.id}_master.mp4`);
      fs.copyFileSync(synthVideo, out);
      return { outputVideoPath: out, duration: 1.0 };
    };

    // Case 1: stageOnly=true -> ZERO uploader calls, ZERO publish CDP checks, bundle written
    const stageReport = await pipelineLoop.runPipelineForStoryboard({
      project: { id: epStageId, title: 'Stage Only Episode' },
      youtube: { channel: 'stage_ch', title: 'Staged Title', tags: ['demo'] },
      shots: [{ id: 's1', duration: 1 }]
    }, {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      stageOnly: true,
      thumbnailPath: synthThumb,
      lockDir: path.join(tmpRoot, 'stage_locks')
    });

    assert.strictEqual(stageReport.stageOnly, true);
    assert.strictEqual(stageReport.publicationSuccess, true);
    assert.strictEqual(isoCalls, 0, '--stage-only must skip publish CDP isolation check');
    assert.strictEqual(ytCalls, 0, '--stage-only must NOT invoke YouTube uploader');
    assert.strictEqual(fbCalls, 0, '--stage-only must NOT invoke Facebook uploader');
    assert.strictEqual(ttCalls, 0, '--stage-only must NOT invoke TikTok uploader');
    assert.ok(stageReport.staged && fs.existsSync(stageReport.staged.videoPath));
    assert.ok(fs.existsSync(stageReport.staged.thumbnailPath));
    assert.ok(fs.existsSync(stageReport.staged.metadataPath));
    const expectedRel = path.join('output', 'ready_to_publish', 'stage_ch', epStageId);
    assert.ok(stageReport.staged.dir.endsWith(expectedRel), `Expected staged dir ending with ${expectedRel}, got ${stageReport.staged.dir}`);

    // Case 2: Default mode (no stageOnly, no noUpload) -> preserves CDP auto-upload by default!
    const defaultReport = await pipelineLoop.runPipelineForStoryboard({
      project: { id: epDefaultId, title: 'Default Auto Upload Episode' },
      youtube: { channel: 'default_ch', title: 'Default Upload Title' },
      shots: [{ id: 's1', duration: 1 }]
    }, {
      skipBridge: true,
      skipRender: true,
      skipVoice: true,
      targetPlatform: 'both',
      lockDir: path.join(tmpRoot, 'stage_locks')
    });

    assert.strictEqual(defaultReport.stageOnly, false);
    assert.strictEqual(defaultReport.publicationSuccess, true);
    assert.ok(isoCalls >= 1, 'Default mode without --stage-only must enforce publish CDP isolation');
    assert.strictEqual(ytCalls, 1, 'Default mode without --stage-only must keep YouTube CDP auto-upload enabled');
    assert.strictEqual(fbCalls, 1, 'Default mode without --stage-only must keep Facebook CDP auto-upload enabled');
  } finally {
    compositor.assembleStoryboard = origAssemble;
    youtube.uploadVideo = origYt;
    facebook.uploadReel = origFb;
    tiktok.uploadSingleShortToTikTok = origTt;
    cdpMod.assertCdpPublishIsolation = origIso;
    config.WIN_DOWNLOADS_DIR = origWinDl;
    if (prevManifest !== null) {
      fs.writeFileSync(manifestPath, prevManifest, 'utf8');
    } else if (fs.existsSync(manifestPath)) {
      try { fs.unlinkSync(manifestPath); } catch {}
    }
    try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'stage_ch', epStageId), { recursive: true, force: true }); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'stage_ch')); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish')); } catch {}
    for (const id of [epStageId, epDefaultId]) {
      try { fs.rmSync(path.join(config.RENDERS_DIR, id), { recursive: true, force: true }); } catch {}
      try { fs.rmSync(path.join(config.AUDIO_DIR, id), { recursive: true, force: true }); } catch {}
    }
  }

  // 3e. CLI flag verification: --stage-only works on `videogen upload`, and `--legacy-cdp` does NOT exist
  const cliSbId = `cli_stage_${process.pid}`;
  const cliSbPath = path.join(tmpRoot, `${cliSbId}.json`);
  const cliMasterPath = path.join(config.OUTPUT_DIR, `${cliSbId}_master_720p.mp4`);
  fs.writeFileSync(cliSbPath, JSON.stringify({
    project: { id: cliSbId, title: 'CLI Stage Test' },
    youtube: { channel: 'cli_channel', title: 'CLI Staged Title', tags: ['cli'] },
    shots: [{ id: 'shot_01', prompt: 'Calm ocean', duration: 1 }]
  }, null, 2), 'utf8');
  fs.copyFileSync(synthVideo, cliMasterPath);

  try {
    const cliStageRes = spawnSync(process.execPath, [
      path.join(config.PROJECT_DIR, 'videogen'),
      'upload',
      cliSbPath,
      '--stage-only'
    ], { encoding: 'utf8' });
    assert.strictEqual(cliStageRes.status, 0, `videogen upload --stage-only must exit 0: ${cliStageRes.stdout} ${cliStageRes.stderr}`);
    const cliStageDir = path.join(config.OUTPUT_DIR, 'ready_to_publish', 'cli_channel', cliSbId);
    assert.ok(fs.existsSync(path.join(cliStageDir, 'video.mp4')));
    assert.ok(fs.existsSync(path.join(cliStageDir, 'thumbnail.jpg')));
    assert.ok(fs.existsSync(path.join(cliStageDir, 'metadata.json')));

    // Confirm no --legacy-cdp flag exists
    const legacyFlagRes = spawnSync(process.execPath, [
      path.join(config.PROJECT_DIR, 'videogen'),
      'run',
      cliSbPath,
      '--legacy-cdp'
    ], { encoding: 'utf8' });
    assert.notStrictEqual(legacyFlagRes.status, 0, '--legacy-cdp must not exist and must be rejected as unknown flag');
    assert.ok((legacyFlagRes.stderr || '').includes('Unknown flag'), 'Unknown flag error expected for --legacy-cdp');
  } finally {
    try { fs.unlinkSync(cliMasterPath); } catch {}
    try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'cli_channel', cliSbId), { recursive: true, force: true }); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'cli_channel')); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish')); } catch {}
  }

  console.log('  [PASS] --stage-only bundle export, traversal rejection, and default CDP auto-upload verified.\n');
}

// ============================================================================
// TEST 4: .env.example, doctor & .githooks/pre-commit Zero-Leak Coverage
// ============================================================================
function testEnvExampleDoctorAndPreCommit() {
  console.log('Test 4: .env.example placeholders, doctor.checkFlowGuardrails(), and Zero-Leak pre-commit checks...');

  const envExamplePath = path.join(config.PROJECT_DIR, '.env.example');
  const envExampleText = fs.readFileSync(envExamplePath, 'utf8');
  const parsedExampleEnv = {};
  for (const rawLine of envExampleText.split(/\r?\n/)) {
    const uncommented = rawLine.replace(/^\s*#\s?/, '');
    const parsed = config.parseEnvLine(uncommented);
    if (parsed && parsed.key) {
      parsedExampleEnv[parsed.key] = parsed.value;
    }
  }

  for (const [key, expectedVal] of [
    ['FLOW_JITTER_MIN_MS', '4000'],
    ['FLOW_JITTER_MAX_MS', '12000'],
    ['FLOW_CIRCUIT_BREAKER_THRESHOLD', '2']
  ]) {
    assert.strictEqual(parsedExampleEnv[key], expectedVal, `.env.example must define ${key}=${expectedVal}`);
  }

  // doctor.checkFlowGuardrails validates cleanly on .env.example values & flags invalid/inverted configs
  const docOk = doctor.checkFlowGuardrails({ env: parsedExampleEnv, silent: true });
  assert.strictEqual(docOk.ok, true);
  assert.strictEqual(docOk.warnings.length, 0);
  assert.strictEqual(docOk.minMs, 4000);
  assert.strictEqual(docOk.maxMs, 12000);
  assert.strictEqual(docOk.threshold, 2);

  const docWarn = doctor.checkFlowGuardrails({
    env: {
      FLOW_JITTER_MIN_MS: '15000',
      FLOW_JITTER_MAX_MS: '5000',
      FLOW_CIRCUIT_BREAKER_THRESHOLD: '0'
    },
    silent: true
  });
  assert.strictEqual(docWarn.ok, false);
  assert.strictEqual(docWarn.warnings.length, 2);
  assert.strictEqual(docWarn.minMs, 5000);
  assert.strictEqual(docWarn.maxMs, 15000);
  assert.strictEqual(docWarn.threshold, 2);

  // Zero false positives from doctor.buildLeakPatterns on .env.example
  const patterns = doctor.buildLeakPatterns(config.PROJECT_DIR);
  for (const lp of patterns) {
    assert.strictEqual(
      lp.regex.test(envExampleText),
      false,
      `.env.example must not trigger Zero-Leak false positive on "${lp.name}"`
    );
  }

  // Both doctor and .githooks/pre-commit block output/ready_to_publish/* files
  assert.strictEqual(
    doctor.isBlockedPrivateDirPath('output/ready_to_publish/my_channel/ep01/metadata.json'),
    true,
    'doctor.isBlockedPrivateDirPath must block output/ready_to_publish/*'
  );

  const hookRepo = path.join(tmpRoot, 'hook-pr2-repo');
  fs.mkdirSync(hookRepo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: hookRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: hookRepo });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: hookRepo });
  const hookPath = path.join(config.PROJECT_DIR, '.githooks', 'pre-commit');

  // Clean .env.example with the new keys passes pre-commit
  fs.copyFileSync(envExamplePath, path.join(hookRepo, '.env.example'));
  execFileSync('git', ['add', '.env.example'], { cwd: hookRepo });
  const cleanRes = spawnSync('sh', [hookPath], { cwd: hookRepo, encoding: 'utf8' });
  assert.strictEqual(cleanRes.status, 0, `.githooks/pre-commit must pass on .env.example: ${cleanRes.stdout} ${cleanRes.stderr}`);

  // Staged ready_to_publish bundle file is blocked by pre-commit
  const stagedPrivateMeta = path.join(hookRepo, 'output', 'ready_to_publish', 'demo_channel', 'ep01', 'metadata.json');
  fs.mkdirSync(path.dirname(stagedPrivateMeta), { recursive: true });
  fs.writeFileSync(stagedPrivateMeta, '{"title":"demo"}\n', 'utf8');
  execFileSync('git', ['add', '-f', 'output/ready_to_publish/demo_channel/ep01/metadata.json'], { cwd: hookRepo });
  const blockedRes = spawnSync('sh', [hookPath], { cwd: hookRepo, encoding: 'utf8' });
  assert.notStrictEqual(blockedRes.status, 0, '.githooks/pre-commit must block staged output/ready_to_publish/* files');

  console.log('  [PASS] .env.example placeholders, doctor guardrails, and pre-commit Zero-Leak checks verified.\n');
}

// ============================================================================
// TEST 5: Regression Tests for Interstitials, Hidden Banners, Stale Error Tiles,
//         Non-Refusal Render Errors, Option Forwarding, Thumbnail & TikTok Staging
// ============================================================================
function createSimulatedDomSandbox(domSpec = {}) {
  const makeEl = (cfg = {}) => {
    const style = { display: 'block', visibility: 'visible', ...(cfg.style || {}) };
    const attrs = { ...(cfg.attrs || {}) };
    const hidden = Boolean(cfg.hidden);
    const rect = cfg.rect || { width: hidden || style.display === 'none' ? 0 : 120, height: hidden || style.display === 'none' ? 0 : 32 };
    return {
      hidden,
      innerText: cfg.innerText !== undefined ? cfg.innerText : (hidden || style.display === 'none' ? '' : (cfg.textContent || '')),
      textContent: cfg.textContent !== undefined ? cfg.textContent : (cfg.innerText || ''),
      src: cfg.src || attrs.src || '',
      style,
      getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      getBoundingClientRect: () => rect
    };
  };

  const queryMap = {};
  for (const [sel, list] of Object.entries(domSpec.selectors || {})) {
    queryMap[sel] = list.map(makeEl);
  }

  const document = {
    title: domSpec.title || '',
    body: {
      innerText: domSpec.bodyInnerText || '',
      textContent: domSpec.bodyTextContent !== undefined ? domSpec.bodyTextContent : (domSpec.bodyInnerText || '')
    },
    querySelector: (sel) => {
      if (Object.prototype.hasOwnProperty.call(queryMap, sel)) {
        return queryMap[sel][0] || null;
      }
      for (const part of String(sel).split(',').map(s => s.trim())) {
        if (Object.prototype.hasOwnProperty.call(queryMap, part) && queryMap[part].length > 0) {
          return queryMap[part][0];
        }
      }
      return null;
    },
    querySelectorAll: (sel) => {
      if (Object.prototype.hasOwnProperty.call(queryMap, sel)) {
        return queryMap[sel];
      }
      const out = [];
      for (const part of String(sel).split(',').map(s => s.trim())) {
        if (Object.prototype.hasOwnProperty.call(queryMap, part)) {
          out.push(...queryMap[part]);
        }
      }
      return out;
    }
  };

  return {
    document,
    getComputedStyle: (el) => (el && el.style) || { display: 'block', visibility: 'visible' }
  };
}

async function testReviewRegressions() {
  console.log('Test 5: Regression tests (TikTok stage fail-closed, non-refusal render error, DOM interstitial/hidden banner, /character breaker, stale error tiles, option forwarding, thumbnail discovery)...');

  // 5a. TikTok --stage-only with missing master video must fail closed and never copy JSON as video.mp4
  const missingTtSbId = `tiktok_missing_${process.pid}`;
  const missingTtSbPath = path.join(tmpRoot, `${missingTtSbId}.json`);
  fs.writeFileSync(missingTtSbPath, JSON.stringify({
    project: { id: missingTtSbId, title: 'Missing Video TikTok' },
    youtube: { channel: 'tt_ch', title: 'Missing Video TikTok' },
    shots: [{ id: 'shot_01', prompt: 'Ocean waves', duration: 1 }]
  }, null, 2), 'utf8');

  const ttMissingRes = spawnSync(process.execPath, [
    path.join(config.PROJECT_DIR, 'videogen'),
    'tiktok',
    missingTtSbPath,
    '--stage-only'
  ], { encoding: 'utf8' });
  assert.notStrictEqual(ttMissingRes.status, 0, 'videogen tiktok <sb.json> --stage-only without master video must exit non-zero');
  const leakedStageDir = path.join(config.OUTPUT_DIR, 'ready_to_publish', 'tt_ch', missingTtSbId);
  assert.strictEqual(fs.existsSync(path.join(leakedStageDir, 'video.mp4')), false, 'Must never copy storyboard JSON as video.mp4');

  assert.throws(
    () => stage.stagePublishBundle({
      videoPath: missingTtSbPath,
      channel: 'tt_ch',
      storyboardId: missingTtSbId,
      outputDir: path.join(tmpRoot, 'stage_json_reject'),
      projectDir: tmpRoot
    }),
    /Stage Export Error/i,
    'stagePublishBundle must reject a .json file passed as videoPath'
  );

  // 5b. waitForRender system/capacity error (jRef.choice === 'error') must NOT trip policy-refusal breaker
  const origJevClassify = jev.classify;
  try {
    jev.classify = () => ({ choice: 'error', confidence: 0.96, probabilities: { error: 0.96 } });
    const sysErrBreaker = new flow.FlowCircuitBreaker({ env: {}, threshold: 2, useJev: false });
    const sysErrCdp = makeMockFlowCdp({
      evaluate: async (expr) => {
        if (expr.includes('hasCaptchaIframe')) {
          return {
            warnLabel: '',
            creditBannerText: '',
            hasCreditBanner: false,
            hasCaptchaIframe: false,
            hasCaptchaElement: false,
            alertText: '',
            interstitialText: ''
          };
        }
        return {
          hasPending: false,
          isReady: false,
          pct: null,
          error: 'Temporary backend capacity failure',
          refusal: null
        };
      }
    });

    for (let turn = 1; turn <= 2; turn++) {
      let thrown = null;
      try {
        await flow.waitForRender(10, {
          cdp: sysErrCdp,
          circuitBreaker: sysErrBreaker,
          pollIntervalMs: 10,
          useJev: false
        });
      } catch (e) {
        thrown = e;
      }
      assert.ok(thrown, `Turn ${turn} must throw an error`);
      assert.strictEqual(flow.isCircuitBreakerError(thrown), false, `System error turn ${turn} must NOT trip FlowCircuitBreakerError`);
      assert.notStrictEqual(thrown.isPolicyRefusal, true, 'System error must not be marked as policy refusal');
      const reInspect = sysErrBreaker.inspect({ text: thrown.message });
      assert.strictEqual(reInspect.triggered, false, `Synthetic wrapper message "${thrown.message}" must NOT trigger policy refusal regex`);
    }
    assert.strictEqual(sysErrBreaker.consecutivePolicyRefusals, 0, 'Two transient system errors must leave consecutivePolicyRefusals at 0');
    assert.strictEqual(sysErrBreaker.tripped, false, 'Two transient system errors must NOT trip circuit breaker');
  } finally {
    jev.classify = origJevClassify;
  }

  // 5c. inspectFlowPageForCircuitBreaker real DOM execution: hidden credit banner ignored, visible credit banner & full-page interstitial halt immediately
  const hiddenBannerCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      const sandbox = createSimulatedDomSandbox({
        title: 'Google Flow',
        selectors: {
          '.ProseMirror': [{ innerText: 'My prompt' }],
          'flow-credit-banner': [{ hidden: true, style: { display: 'none' }, innerText: '', textContent: 'Out of credits' }],
          '.prompt-warning-button': [{ hidden: true, style: { display: 'none' }, attrs: { 'aria-label': 'Hết tín dụng' } }]
        }
      });
      return vm.runInNewContext(expr, sandbox);
    }
  });
  const hiddenBannerRes = await flow.inspectFlowPageForCircuitBreaker(
    hiddenBannerCdp,
    new flow.FlowCircuitBreaker({ env: {}, useJev: false })
  );
  assert.strictEqual(hiddenBannerRes.triggered, false, 'Hidden flow-credit-banner must NOT falsely trip circuit breaker');

  const visibleBannerCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      const sandbox = createSimulatedDomSandbox({
        title: 'Google Flow',
        selectors: {
          '.ProseMirror': [{ innerText: 'My prompt' }],
          'flow-credit-banner': [{ hidden: false, style: { display: 'block' }, innerText: 'Out of credits' }]
        }
      });
      return vm.runInNewContext(expr, sandbox);
    }
  });
  await assert.rejects(
    () => flow.inspectFlowPageForCircuitBreaker(
      visibleBannerCdp,
      new flow.FlowCircuitBreaker({ env: {}, useJev: false })
    ),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'flow_credit_banner'
  );

  // Cloudflare JS-challenge title "Just a moment..." WITHOUT any secondary verification phrase
  const justAMomentSig = jev.detectCircuitBreakerSignal('Just a moment...', { useJev: false });
  assert.strictEqual(justAMomentSig.triggered, true);
  assert.strictEqual(justAMomentSig.immediate, true);
  assert.strictEqual(justAMomentSig.reason, 'human_verification');
  assert.strictEqual(justAMomentSig.action, 'halt');

  const justAMomentEllipsisSig = jev.detectCircuitBreakerSignal('Just a moment… Enable JavaScript and cookies to continue', { useJev: false });
  assert.strictEqual(justAMomentEllipsisSig.triggered, true);
  assert.strictEqual(justAMomentEllipsisSig.immediate, true);
  assert.strictEqual(justAMomentEllipsisSig.reason, 'human_verification');

  const interstitialCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      const sandbox = createSimulatedDomSandbox({
        title: 'Just a moment...',
        bodyInnerText: 'Enable JavaScript and cookies to continue',
        selectors: {}
      });
      return vm.runInNewContext(expr, sandbox);
    }
  });
  await assert.rejects(
    () => flow.inspectFlowPageForCircuitBreaker(
      interstitialCdp,
      new flow.FlowCircuitBreaker({ env: {}, useJev: false })
    ),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'human_verification',
    'Full-page Cloudflare "Just a moment..." interstitial without .ProseMirror or secondary phrases must halt immediately'
  );

  const http429InterstitialCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      const sandbox = createSimulatedDomSandbox({
        title: 'Error 429 (Too Many Requests)',
        bodyInnerText: 'Rate limit exceeded. Too many requests from this network.',
        selectors: {}
      });
      return vm.runInNewContext(expr, sandbox);
    }
  });
  await assert.rejects(
    () => flow.inspectFlowPageForCircuitBreaker(
      http429InterstitialCdp,
      new flow.FlowCircuitBreaker({ env: {}, useJev: false })
    ),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'rate_limit',
    'Full-page HTTP 429 interstitial without .ProseMirror must halt immediately'
  );

  // 5d. waitForCharacterGeneration halts immediately on CAPTCHA/rate-limit and resets refusals on success
  const charHaltCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: true,
          hasCaptchaElement: false,
          alertText: '',
          interstitialText: ''
        };
      }
      return { isBusy: true, downloadBtnCount: 0, imageSrcs: [], hasPercent: true };
    }
  });
  await assert.rejects(
    () => flow.waitForCharacterGeneration(charHaltCdp, 30, {
      pollIntervalMs: 10,
      circuitBreaker: new flow.FlowCircuitBreaker({ env: {}, useJev: false }),
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'captcha',
    'waitForCharacterGeneration must halt immediately when CAPTCHA appears'
  );

  const charSuccessBreaker = new flow.FlowCircuitBreaker({ env: {}, useJev: false });
  charSuccessBreaker.recordPolicyRefusal('prior refusal');
  assert.strictEqual(charSuccessBreaker.consecutivePolicyRefusals, 1);
  const charDoneCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: '',
          interstitialText: ''
        };
      }
      return { isBusy: false, downloadBtnCount: 1, imageSrcs: ['https://flow-content.google.com/char1.png'], hasPercent: false };
    }
  });
  assert.strictEqual(
    await flow.waitForCharacterGeneration(charDoneCdp, 10, {
      baseline: { downloadBtnCount: 0, imageSrcs: [] },
      pollIntervalMs: 10,
      circuitBreaker: charSuccessBreaker,
      useJev: false
    }),
    true
  );
  assert.strictEqual(charSuccessBreaker.consecutivePolicyRefusals, 0, 'Successful waitForCharacterGeneration must reset consecutive refusal count');

  // 5e. runPipelineForStoryboard invoked directly shares a single FlowCircuitBreaker across createCharacterAssets and renderStoryboard
  const sharedBreakerSeen = [];
  const origCreateChars = providers.createCharacterAssets;
  const origRenderStoryboard = providers.renderStoryboard;
  const origReqBridge2 = providers.storyboardRequiresBridge;
  const origGetTabs2 = providers.getRequiredBridgeTabs;
  const origAssemble2 = compositor.assembleStoryboard;
  const origWinDl2 = config.WIN_DOWNLOADS_DIR;
  const directSbId = `direct_cb_${process.pid}`;
  try {
    config.WIN_DOWNLOADS_DIR = null;
    providers.storyboardRequiresBridge = () => false;
    providers.getRequiredBridgeTabs = () => [];
    providers.createCharacterAssets = async (_sb, opts) => {
      sharedBreakerSeen.push(opts.circuitBreaker);
      return { created: [], skipped: [] };
    };
    providers.renderStoryboard = async (_sb, opts) => {
      sharedBreakerSeen.push(opts.circuitBreaker);
      const outMp4 = path.join(config.RENDERS_DIR, directSbId, 'shot_01.mp4');
      fs.mkdirSync(path.dirname(outMp4), { recursive: true });
      fs.writeFileSync(outMp4, 'mock_mp4');
      return { results: [{ shotId: 'shot_01', status: 'rendered', file: outMp4 }] };
    };
    compositor.assembleStoryboard = async () => {
      const out = path.join(tmpRoot, `${directSbId}_master.mp4`);
      fs.writeFileSync(out, 'mock_master');
      return { outputVideoPath: out, duration: 1.0 };
    };

    await pipelineLoop.runPipelineForStoryboard({
      project: { id: directSbId, title: 'Direct Run Shared Breaker' },
      characters: [{ name: 'Hero', portrait_prompt: 'Portrait' }],
      shots: [{ id: 'shot_01', prompt: 'Scene 1', duration: 1 }]
    }, {
      skipBridge: true,
      skipVoice: true,
      noUpload: true,
      lockDir: path.join(tmpRoot, 'direct_cb_locks')
    });

    assert.strictEqual(sharedBreakerSeen.length, 2);
    assert.ok(sharedBreakerSeen[0] instanceof flow.FlowCircuitBreaker, 'runPipelineForStoryboard must instantiate FlowCircuitBreaker');
    assert.strictEqual(sharedBreakerSeen[0], sharedBreakerSeen[1], 'createCharacterAssets and renderStoryboard must share the exact same FlowCircuitBreaker instance');
  } finally {
    providers.createCharacterAssets = origCreateChars;
    providers.renderStoryboard = origRenderStoryboard;
    providers.storyboardRequiresBridge = origReqBridge2;
    providers.getRequiredBridgeTabs = origGetTabs2;
    compositor.assembleStoryboard = origAssemble2;
    config.WIN_DOWNLOADS_DIR = origWinDl2;
    try { fs.rmSync(path.join(config.RENDERS_DIR, directSbId), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(config.AUDIO_DIR, directSbId), { recursive: true, force: true }); } catch {}
  }

  // 5f. generateImage ignores pre-existing stale visible/hidden error tiles but catches newly added identical error tiles
  const staleTileBreaker = new flow.FlowCircuitBreaker({ env: {}, threshold: 2, useJev: false });
  staleTileBreaker.recordPolicyRefusal('prior shot refusal');
  assert.strictEqual(staleTileBreaker.consecutivePolicyRefusals, 1);

  const fakePngB64 = Buffer.alloc(6000, 0x41).toString('base64');
  let visibleErrorCards = [{ innerText: 'Không thành công: vi phạm chính sách' }];
  let addNewCardAfterSubmit = false;
  let pendingPollsRemaining = 0;
  let topImageUrl = 'https://flow-content.google.com/old_img.png';
  let submittedCount = 0;

  const staleImgCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('findVisibleSettingsTrigger') && expr.includes('isProjectRoute')) return 'ready';
      if (expr.includes('flow-agent-mode-switch')) return 'off';
      if (expr.includes('NEW_AGENT_UI_SELECTOR') || expr.includes('new_agent_ui')) return 'manual_editor';
      if (expr.includes('findVisibleSettingsTrigger')) return 'Nano Banana 3 crop_16_9 x1';
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: '',
          interstitialText: ''
        };
      }
      if (expr === '!!document.querySelector("flow-pending-tile")') {
        if (pendingPollsRemaining > 0) {
          pendingPollsRemaining--;
          return true;
        }
        return false;
      }
      if (expr.includes('flow-error-tile, [class*="error"], mat-card')) {
        const sandbox = createSimulatedDomSandbox({
          selectors: {
            'flow-error-tile': [
              ...visibleErrorCards,
              { hidden: true, style: { display: 'none' }, innerText: '', textContent: 'Prompt violates our content policy' }
            ]
          }
        });
        return vm.runInNewContext(expr, sandbox);
      }
      if (expr.includes('flow-image-tile img, flow-media-tile img')) {
        return ['https://flow-content.google.com/old_img.png'];
      }
      if (expr.includes("document.querySelector('.ProseMirror')") && expr.includes('getBoundingClientRect')) {
        return { x: 100, y: 100 };
      }
      if (expr.includes('selectAll') || expr.includes('dispatchEvent')) return true;
      if (expr.includes('mat-mdc-button-disabled') && expr.includes('Boolean(b')) return true;
      if (expr.includes('mat-mdc-button-disabled') && expr.includes('getBoundingClientRect')) {
        return { x: 200, y: 200 };
      }
      if (expr.includes('const firstTile = document.querySelector')) {
        return { pending: false, src: topImageUrl };
      }
      if (expr.includes('FileReader')) {
        return fakePngB64;
      }
      return null;
    },
    clickMouse: async (x, y) => {
      if (x === 200 && y === 200) {
        submittedCount++;
        pendingPollsRemaining = 1;
        if (addNewCardAfterSubmit) {
          visibleErrorCards = [...visibleErrorCards, { innerText: 'Không thành công: vi phạm chính sách' }];
        } else {
          topImageUrl = `https://flow-content.google.com/fresh_img_${submittedCount}.png`;
        }
      }
    }
  });

  // Clean shot with 1 pre-existing stale error tile -> must succeed and reset refusal counter to 0!
  const cleanImgOut = path.join(tmpRoot, 'stale_ignored_clean.png');
  const cleanImgRes = await flow.generateImage({
    prompt: 'Sunny landscape',
    outputPath: cleanImgOut,
    retries: 1,
    pollIntervalMs: 10,
    cdp: staleImgCdp,
    circuitBreaker: staleTileBreaker,
    env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
    useJev: false
  });
  assert.strictEqual(cleanImgRes.path, cleanImgOut);
  assert.ok(fs.existsSync(cleanImgOut));
  assert.strictEqual(staleTileBreaker.consecutivePolicyRefusals, 0, 'Pre-existing stale error tile must be ignored and successful shot must reset counter');
  assert.strictEqual(staleTileBreaker.tripped, false);

  // Now submit 2 consecutive shots where Flow actually appends a NEW error tile with identical text each time -> must trip on 2nd!
  addNewCardAfterSubmit = true;
  await assert.rejects(
    () => flow.generateImage({
      prompt: 'Refused shot 1',
      outputPath: path.join(tmpRoot, 'refused_1.png'),
      retries: 1,
      pollIntervalMs: 10,
      cdp: staleImgCdp,
      circuitBreaker: staleTileBreaker,
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => !flow.isCircuitBreakerError(err)
  );
  assert.strictEqual(staleTileBreaker.consecutivePolicyRefusals, 1, 'First newly added identical error tile must increment counter to 1');

  await assert.rejects(
    () => flow.generateImage({
      prompt: 'Refused shot 2',
      outputPath: path.join(tmpRoot, 'refused_2.png'),
      retries: 1,
      pollIntervalMs: 10,
      cdp: staleImgCdp,
      circuitBreaker: staleTileBreaker,
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'consecutive_policy_refusals' && err.consecutiveRefusals === 2,
    'Second newly added identical error tile must trip FlowCircuitBreakerError'
  );

  // 5g. Caller jitter & getClientFn options are forwarded through google_flow project switch and createCharacterAssets
  const forwardedSleeps = [];
  let getClientCalls = 0;
  let projHref = 'https://flow.google.com/project/old-proj';
  const fwdCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr === 'location.href') return projHref;
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: '',
          interstitialText: ''
        };
      }
      if (expr.includes('add-menu-trigger')) return ['ExistingHero'];
      return true;
    },
    send: async (method, params) => {
      if (method === 'Page.navigate' && params.url) projHref = params.url;
      return {};
    }
  });

  const charRes = await flow.createCharacterAssets({
    flow_project_url: 'https://flow.google.com/project/new-proj',
    characters: [{ name: 'ExistingHero', portrait_prompt: 'Portrait' }]
  }, {
    getClientFn: async () => { getClientCalls++; return fwdCdp; },
    jitterMinMs: 5432,
    jitterMaxMs: 5432,
    rng: () => 0.5,
    sleepFn: async (ms) => { forwardedSleeps.push(ms); },
    useJev: false
  });
  assert.deepStrictEqual(charRes.skipped, ['ExistingHero']);
  assert.strictEqual(getClientCalls, 1, 'createCharacterAssets must forward getClientFn to getFlowClient');
  assert.ok(forwardedSleeps.includes(5432), `createCharacterAssets must forward jitter options to openFlowProject (got ${JSON.stringify(forwardedSleeps)})`);

  const providerSleeps = [];
  let providerHref = 'https://flow.google.com/project/p1';
  const providerCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr === 'location.href') return providerHref;
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: false,
          hasCaptchaElement: false,
          alertText: 'Verify you are human'
        };
      }
      return true;
    },
    send: async (method, params) => {
      if (method === 'Page.navigate' && params.url) providerHref = params.url;
      return {};
    }
  });
  const providerSession = await googleFlowProvider.openSession({
    cdp: providerCdp,
    jitterMinMs: 6789,
    jitterMaxMs: 6789,
    rng: () => 0.5,
    sleepFn: async (ms) => { providerSleeps.push(ms); },
    useJev: false
  });
  await assert.rejects(
    () => googleFlowProvider.generateImage({
      prompt: 'Test',
      outputPath: path.join(tmpRoot, 'prov_never.png'),
      flowProjectUrl: 'https://flow.google.com/project/p2',
      session: providerSession,
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'human_verification'
  );
  assert.deepStrictEqual(providerSleeps, [6789], 'google_flow.ensureProjectOpened must forward session/caller jitter options');

  // 5h. discoverThumbnailSource finds lowercased storyboardId and thumbnail.js ${series}_ep${episode} directories
  const thumbProjDir = path.join(tmpRoot, 'thumb_disc_proj');
  const synthVideoForThumb = path.join(tmpRoot, 'sample_master.mp4');
  const seriesThumbDir = path.join(thumbProjDir, 'assets', 'thumbnails', 'my_series_ep03');
  fs.mkdirSync(seriesThumbDir, { recursive: true });
  const seriesThumbBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x53, 0x45, 0x52, 0x49, 0x45, 0x53, 0xFF, 0xD9]);
  fs.writeFileSync(path.join(seriesThumbDir, 'thumb_1.jpg'), seriesThumbBytes);

  const stagedSeriesThumb = stage.stagePublishBundle({
    videoPath: synthVideoForThumb,
    channel: 'thumb_ch',
    storyboardId: 'Episode_MixedCase',
    storyboard: { project: { id: 'Episode_MixedCase', series: 'My_Series', episode: 3 } },
    outputDir: path.join(tmpRoot, 'stage_thumb_out'),
    projectDir: thumbProjDir,
    extractFallbackThumbnail: false
  });
  assert.ok(stagedSeriesThumb.thumbnailPath && fs.existsSync(stagedSeriesThumb.thumbnailPath), 'Must discover thumbnail in lowercased ${series}_ep${episode} dir');
  assert.deepStrictEqual(fs.readFileSync(stagedSeriesThumb.thumbnailPath), seriesThumbBytes, 'Staged thumbnail must match generated series thumbnail bytes');

  const lowerThumbDir = path.join(thumbProjDir, 'assets', 'thumbnails', 'mixedcase_ep09');
  fs.mkdirSync(lowerThumbDir, { recursive: true });
  const lowerThumbBytes = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4C, 0x4F, 0x57, 0x45, 0x52, 0x39, 0xFF, 0xD9]);
  fs.writeFileSync(path.join(lowerThumbDir, 'thumb_lower.jpg'), lowerThumbBytes);

  const stagedLowerThumb = stage.stagePublishBundle({
    videoPath: synthVideoForThumb,
    channel: 'thumb_ch',
    storyboardId: 'MixedCase_Ep09',
    storyboard: { project: { id: 'MixedCase_Ep09' } },
    outputDir: path.join(tmpRoot, 'stage_thumb_out'),
    projectDir: thumbProjDir,
    extractFallbackThumbnail: false
  });
  assert.ok(stagedLowerThumb.thumbnailPath && fs.existsSync(stagedLowerThumb.thumbnailPath), 'Must discover thumbnail in lowercased storyboardId dir on case-sensitive filesystems');
  assert.deepStrictEqual(fs.readFileSync(stagedLowerThumb.thumbnailPath), lowerThumbBytes, 'Staged thumbnail must match lowercased dir thumbnail bytes');

  // 5i. Preflight interstitials in generateImage, generateVideoShot, ensureFlowSettings, and createCharacterAssets must throw FlowCircuitBreakerError immediately
  const makeInterstitialPageCdp = ({ title, bodyInnerText, href = 'https://www.google.com/sorry/index', extraSelectors = {} }) => makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr === 'location.href') return href;
      const sandbox = createSimulatedDomSandbox({
        title,
        bodyInnerText,
        selectors: extraSelectors
      });
      sandbox.location = { href, pathname: new URL(href).pathname };
      return vm.runInNewContext(expr, sandbox);
    }
  });

  const preflightImgCdp = makeInterstitialPageCdp({
    title: 'Just a moment...',
    bodyInnerText: 'Enable JavaScript and cookies to continue'
  });
  await assert.rejects(
    () => flow.generateImage({
      prompt: 'Test image',
      outputPath: path.join(tmpRoot, 'preflight_never.png'),
      retries: 2,
      cdp: preflightImgCdp,
      circuitBreaker: new flow.FlowCircuitBreaker({ env: {}, useJev: false }),
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'human_verification',
    'generateImage preflight on full-page interstitial must throw FlowCircuitBreakerError instead of Flow Preflight Error'
  );

  const preflightVidCdp = makeInterstitialPageCdp({
    title: 'Error 429 (Too Many Requests)',
    bodyInnerText: 'Too many requests from your network.'
  });
  await assert.rejects(
    () => flow.generateVideoShot({
      shotId: 'shot_interstitial',
      prompt: 'Test video',
      outputPath: path.join(tmpRoot, 'preflight_never.mp4'),
      maxAttempts: 2,
      cdp: preflightVidCdp,
      circuitBreaker: new flow.FlowCircuitBreaker({ env: {}, useJev: false }),
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'rate_limit',
    'generateVideoShot preflight on full-page HTTP 429 interstitial must throw FlowCircuitBreakerError instead of Flow Preflight Error'
  );

  // createCharacterAssets without flowProjectUrl on redirected /sorry page must throw FlowCircuitBreakerError
  const preflightCharNoUrlCdp = makeInterstitialPageCdp({
    title: 'Sorry...',
    bodyInnerText: 'Our systems have detected unusual traffic from your computer network.',
    href: 'https://www.google.com/sorry/index'
  });
  await assert.rejects(
    () => flow.createCharacterAssets({
      characters: [{ name: 'Hero', portrait_prompt: 'Portrait' }]
    }, {
      cdp: preflightCharNoUrlCdp,
      circuitBreaker: new flow.FlowCircuitBreaker({ env: {}, useJev: false }),
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'human_verification',
    'createCharacterAssets without flowProjectUrl on interstitial must throw FlowCircuitBreakerError'
  );

  // createCharacterAssets when flowProjectUrl already matches current URL (early openFlowProject return) on 429 page must throw FlowCircuitBreakerError
  const sameProjectUrl = 'https://flow.google.com/project/existing-proj';
  const preflightCharSameUrlCdp = makeInterstitialPageCdp({
    title: 'Error 429 (Too Many Requests)',
    bodyInnerText: 'Rate limit exceeded.',
    href: sameProjectUrl
  });
  await assert.rejects(
    () => flow.createCharacterAssets({
      flow_project_url: sameProjectUrl,
      characters: [{ name: 'Hero', portrait_prompt: 'Portrait' }]
    }, {
      cdp: preflightCharSameUrlCdp,
      circuitBreaker: new flow.FlowCircuitBreaker({ env: {}, useJev: false }),
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'rate_limit',
    'createCharacterAssets with matching flowProjectUrl on 429 interstitial must throw FlowCircuitBreakerError'
  );

  // 5j. generateImage post-submit challenge halts immediately without waiting 4.5s or dispatching a second retry click
  let postSubmitCaptchaActive = false;
  let postSubmitGenerateClicks = 0;
  const postSubmitCdp = makeMockFlowCdp({
    evaluate: async (expr) => {
      if (expr.includes('findVisibleSettingsTrigger') && expr.includes('isProjectRoute')) return 'ready';
      if (expr.includes('flow-agent-mode-switch')) return 'off';
      if (expr.includes('NEW_AGENT_UI_SELECTOR') || expr.includes('new_agent_ui')) return 'manual_editor';
      if (expr.includes('findVisibleSettingsTrigger')) return 'Nano Banana 3 crop_16_9 x1';
      if (expr.includes('hasCaptchaIframe')) {
        return {
          warnLabel: '',
          creditBannerText: '',
          hasCreditBanner: false,
          hasCaptchaIframe: postSubmitCaptchaActive,
          hasCaptchaElement: false,
          alertText: '',
          interstitialText: ''
        };
      }
      if (expr === '!!document.querySelector("flow-pending-tile")') return false;
      if (expr.includes('flow-error-tile, [class*="error"], mat-card')) return [];
      if (expr.includes('flow-image-tile img, flow-media-tile img')) return [];
      if (expr.includes("document.querySelector('.ProseMirror')") && expr.includes('getBoundingClientRect')) {
        return { x: 100, y: 100 };
      }
      if (expr.includes('selectAll') || expr.includes('dispatchEvent')) return true;
      if (expr.includes('mat-mdc-button-disabled') && expr.includes('Boolean(b')) return true;
      if (expr.includes('mat-mdc-button-disabled') && expr.includes('getBoundingClientRect')) {
        return { x: 200, y: 200 };
      }
      return null;
    },
    clickMouse: async (x, y) => {
      if (x === 200 && y === 200) {
        postSubmitGenerateClicks++;
        postSubmitCaptchaActive = true;
      }
    }
  });
  const postSubmitStart = Date.now();
  await assert.rejects(
    () => flow.generateImage({
      prompt: 'Post submit challenge test',
      outputPath: path.join(tmpRoot, 'post_submit_never.png'),
      retries: 2,
      pollIntervalMs: 10,
      cdp: postSubmitCdp,
      circuitBreaker: new flow.FlowCircuitBreaker({ env: {}, useJev: false }),
      env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' },
      useJev: false
    }),
    (err) => flow.isCircuitBreakerError(err) && err.reason === 'captcha',
    'Post-submit CAPTCHA must halt immediately in post-submit check'
  );
  const postSubmitElapsed = Date.now() - postSubmitStart;
  assert.strictEqual(postSubmitGenerateClicks, 1, 'Must never dispatch a second Generate click after CAPTCHA appears post-submit');
  assert.ok(postSubmitElapsed < 3000, `Post-submit CAPTCHA must halt immediately rather than waiting 4.5s (took ${postSubmitElapsed}ms)`);

  // 5k. Explicit schedule: null (from --draft --stage-only) must NOT restore storyboard youtube.schedule / schedule
  const scheduledSb = {
    project: { id: 'draft_sched_ep', title: 'Scheduled Storyboard' },
    schedule: '25/12/2026 18:00',
    youtube: {
      channel: 'draft_ch',
      title: 'Scheduled Storyboard',
      visibility: 'scheduled',
      schedule: '25/12/2026 18:00'
    },
    shots: [{ id: 'shot_01', prompt: 'Ocean', duration: 1 }]
  };
  const draftStaged = stage.stagePublishBundle({
    videoPath: synthVideoForThumb,
    storyboard: scheduledSb,
    storyboardId: 'draft_sched_ep',
    channel: 'draft_ch',
    visibility: 'private',
    schedule: null,
    outputDir: path.join(tmpRoot, 'stage_draft_sched'),
    projectDir: tmpRoot,
    extractFallbackThumbnail: false
  });
  assert.strictEqual(draftStaged.metadata.visibility, 'private');
  assert.strictEqual(draftStaged.metadata.schedule, null, 'Explicit schedule: null must not fall back to storyboard schedule');

  const omittedSchedStaged = stage.stagePublishBundle({
    videoPath: synthVideoForThumb,
    storyboard: scheduledSb,
    storyboardId: 'omitted_sched_ep',
    channel: 'draft_ch',
    outputDir: path.join(tmpRoot, 'stage_draft_sched'),
    projectDir: tmpRoot,
    extractFallbackThumbnail: false
  });
  assert.strictEqual(omittedSchedStaged.metadata.schedule, '25/12/2026 18:00', 'Omitted schedule (undefined) must still fall back to storyboard schedule');

  // Verify videogen facebook --draft --stage-only emits visibility: private and schedule: null
  const fbDraftSbId = `fb_draft_stage_${process.pid}`;
  const fbDraftSbPath = path.join(tmpRoot, `${fbDraftSbId}.json`);
  fs.writeFileSync(fbDraftSbPath, JSON.stringify({
    project: { id: fbDraftSbId, title: 'FB Draft Stage' },
    schedule: '25/12/2026 18:00',
    youtube: { channel: 'fb_draft_ch', title: 'FB Draft Stage', schedule: '25/12/2026 18:00' },
    shots: [{ id: 'shot_01', prompt: 'Ocean', duration: 1 }]
  }, null, 2), 'utf8');
  try {
    const fbDraftRes = spawnSync(process.execPath, [
      path.join(config.PROJECT_DIR, 'videogen'),
      'facebook',
      fbDraftSbPath,
      synthVideoForThumb,
      '--draft',
      '--stage-only'
    ], { encoding: 'utf8' });
    assert.strictEqual(fbDraftRes.status, 0, `videogen facebook --draft --stage-only must exit 0: ${fbDraftRes.stdout} ${fbDraftRes.stderr}`);
    const fbMetaPath = path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_draft_ch', fbDraftSbId, 'metadata.json');
    const fbMeta = JSON.parse(fs.readFileSync(fbMetaPath, 'utf8'));
    assert.strictEqual(fbMeta.visibility, 'private');
    assert.strictEqual(fbMeta.schedule, null, 'facebook --draft --stage-only must emit schedule: null');
  } finally {
    try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_draft_ch', fbDraftSbId), { recursive: true, force: true }); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_draft_ch')); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish')); } catch {}
  }

  // 5l. Passive reCAPTCHA footer scrubbing must NOT swallow subsequent active CAPTCHA challenge text
  const passiveViFooterOnly = jev.detectCircuitBreakerSignal(
    'Được bảo vệ bởi reCAPTCHA Quyền riêng tư - Điều khoản',
    { useJev: false }
  );
  assert.strictEqual(passiveViFooterOnly.triggered, false, 'Passive VI reCAPTCHA footer alone must not trigger');

  const passiveViPlusChallenge = jev.detectCircuitBreakerSignal(
    'Được bảo vệ bởi reCAPTCHA Quyền riêng tư - Điều khoản Vui lòng xác thực CAPTCHA',
    { useJev: false }
  );
  assert.strictEqual(passiveViPlusChallenge.triggered, true, 'Active VI CAPTCHA after passive footer without period must trigger');
  assert.strictEqual(passiveViPlusChallenge.immediate, true);
  assert.strictEqual(passiveViPlusChallenge.reason, 'captcha');

  const passiveEnPlusChallenge = jev.detectCircuitBreakerSignal(
    'Protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply Please complete the CAPTCHA',
    { useJev: false }
  );
  assert.strictEqual(passiveEnPlusChallenge.triggered, true, 'Active EN CAPTCHA after passive footer without period must trigger');
  assert.strictEqual(passiveEnPlusChallenge.immediate, true);
  assert.strictEqual(passiveEnPlusChallenge.reason, 'captcha');

  let jevOnlyFooterCalls = 0;
  const jevOnlyFooterSig = jev.detectCircuitBreakerSignal('Protected by reCAPTCHA', {
    useJev: true,
    obstacleFn: () => { jevOnlyFooterCalls++; return { has_obstacle: true, obstacle_type: 'captcha' }; }
  });
  assert.strictEqual(jevOnlyFooterSig.triggered, false, 'Passive footer alone must not trigger via Jev obstacle fallback');
  assert.strictEqual(jevOnlyFooterCalls, 0, 'Jev obstacle fallback must not be called when scrubbed text is empty');

  const receivedJevInputs = [];
  const jevFooterWithPolicySig = jev.detectCircuitBreakerSignal(
    'Protected by reCAPTCHA and the Google Privacy Policy apply.',
    {
      useJev: true,
      obstacleFn: (t) => {
        receivedJevInputs.push(t);
        return /recaptcha/i.test(t)
          ? { has_obstacle: true, obstacle_type: 'captcha' }
          : { has_obstacle: false };
      }
    }
  );
  assert.strictEqual(jevFooterWithPolicySig.triggered, false, 'Jev obstacle fallback must receive scrubbed text without passive reCAPTCHA phrase');
  assert.strictEqual(receivedJevInputs.length, 1);
  assert.strictEqual(/recaptcha/i.test(receivedJevInputs[0]), false, 'Scrubbed text passed to obstacleFn must omit passive reCAPTCHA phrase');

  // 5m. Facebook and TikTok --stage-only keep visibility and schedule consistent and respect platform schedules
  const fbYtOnlySbId = `fb_yt_only_${process.pid}`;
  const fbYtOnlySbPath = path.join(tmpRoot, `${fbYtOnlySbId}.json`);
  fs.writeFileSync(fbYtOnlySbPath, JSON.stringify({
    project: { id: fbYtOnlySbId, title: 'FB Without FB Schedule' },
    youtube: { channel: 'fb_sched_ch', title: 'YT Scheduled', schedule: '25/12/2026 18:00' },
    shots: [{ id: 'shot_01', prompt: 'Ocean', duration: 1 }]
  }, null, 2), 'utf8');

  const fbSchedSbId = `fb_sched_${process.pid}`;
  const fbSchedSbPath = path.join(tmpRoot, `${fbSchedSbId}.json`);
  fs.writeFileSync(fbSchedSbPath, JSON.stringify({
    project: { id: fbSchedSbId, title: 'FB Scheduled' },
    youtube: { channel: 'fb_sched_ch', title: 'FB Scheduled' },
    facebook: { schedule: '26/12/2026 19:00' },
    shots: [{ id: 'shot_01', prompt: 'Ocean', duration: 1 }]
  }, null, 2), 'utf8');

  const ttSchedSbId = `tt_sched_${process.pid}`;
  const ttSchedSbPath = path.join(tmpRoot, `${ttSchedSbId}.json`);
  const ttSchedMaster = path.join(config.OUTPUT_DIR, `${ttSchedSbId}_master_720p.mp4`);
  fs.writeFileSync(ttSchedSbPath, JSON.stringify({
    project: { id: ttSchedSbId, title: 'TT Scheduled' },
    youtube: { channel: 'tt_sched_ch', title: 'TT Scheduled', visibility: 'private' },
    tiktok: { schedule: '27/12/2026 20:00', caption: 'Scheduled Short' },
    shots: [{ id: 'shot_01', prompt: 'Ocean', duration: 1 }]
  }, null, 2), 'utf8');
  fs.copyFileSync(synthVideoForThumb, ttSchedMaster);

  try {
    const fbYtOnlyRes = spawnSync(process.execPath, [
      path.join(config.PROJECT_DIR, 'videogen'),
      'facebook',
      fbYtOnlySbPath,
      synthVideoForThumb,
      '--stage-only'
    ], { encoding: 'utf8' });
    assert.strictEqual(fbYtOnlyRes.status, 0, `facebook --stage-only must exit 0: ${fbYtOnlyRes.stderr}`);
    const fbYtOnlyMeta = JSON.parse(fs.readFileSync(
      path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_sched_ch', fbYtOnlySbId, 'metadata.json'),
      'utf8'
    ));
    assert.strictEqual(fbYtOnlyMeta.visibility, 'public');
    assert.strictEqual(fbYtOnlyMeta.schedule, null, 'Facebook --stage-only must not leak youtube.schedule');

    const fbSchedRes = spawnSync(process.execPath, [
      path.join(config.PROJECT_DIR, 'videogen'),
      'facebook',
      fbSchedSbPath,
      synthVideoForThumb,
      '--stage-only'
    ], { encoding: 'utf8' });
    assert.strictEqual(fbSchedRes.status, 0, `facebook --stage-only with facebook.schedule must exit 0: ${fbSchedRes.stderr}`);
    const fbSchedMeta = JSON.parse(fs.readFileSync(
      path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_sched_ch', fbSchedSbId, 'metadata.json'),
      'utf8'
    ));
    assert.strictEqual(fbSchedMeta.visibility, 'scheduled', 'Facebook --stage-only with facebook.schedule must set visibility: scheduled');
    assert.strictEqual(fbSchedMeta.schedule, '26/12/2026 19:00', 'Facebook --stage-only must honor facebook.schedule');

    const ttSchedRes = spawnSync(process.execPath, [
      path.join(config.PROJECT_DIR, 'videogen'),
      'tiktok',
      ttSchedSbPath,
      '--stage-only'
    ], { encoding: 'utf8' });
    assert.strictEqual(ttSchedRes.status, 0, `tiktok --stage-only with tiktok.schedule must exit 0: ${ttSchedRes.stderr}`);
    const ttSchedMeta = JSON.parse(fs.readFileSync(
      path.join(config.OUTPUT_DIR, 'ready_to_publish', 'tt_sched_ch', ttSchedSbId, 'metadata.json'),
      'utf8'
    ));
    assert.strictEqual(ttSchedMeta.visibility, 'scheduled', 'TikTok --stage-only with schedule must set visibility: scheduled');
    assert.strictEqual(ttSchedMeta.schedule, '27/12/2026 20:00');
  } finally {
    try { fs.unlinkSync(ttSchedMaster); } catch {}
    try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_sched_ch', fbYtOnlySbId), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_sched_ch', fbSchedSbId), { recursive: true, force: true }); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'fb_sched_ch')); } catch {}
    try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'tt_sched_ch', ttSchedSbId), { recursive: true, force: true }); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'tt_sched_ch')); } catch {}
    try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish')); } catch {}
  }

  console.log('  [PASS] All review regression tests verified.\n');
}

(async () => {
  try {
    await testBoundedJitter();
    await testCircuitBreaker();
    await testStageOnlyAndDefaultCdp();
    testEnvExampleDoctorAndPreCommit();
    await testReviewRegressions();
    console.log('=== ALL FLOW PACING, CIRCUIT BREAKER & STAGE-ONLY TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
})().catch((err) => {
  console.error('\n[FAIL] Flow pacing / circuit breaker / stage-only test suite failed:', err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});

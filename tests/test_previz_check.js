'use strict';

/**
 * Offline unit + real headless Blender integration test suite for `./videogen previz --check --json`.
 * Covers:
 *  - parseCheckSamples validation & CLI flag combinations / JSON error formatting
 *  - Zero previz shots & missing Blender fail-closed structured JSON
 *  - Mocked Blender runner (pass, warnings-only, --strict, errors, crash, timeout, malformed report, temp cleanup)
 *  - Python universal_previz.py check math (framing, ground contact, AABB overlap, camera motion, zero render calls)
 *  - Capabilities advertisement & CLI --help documentation
 *  - Real headless Blender integration (all 4 geometric check categories + exit codes; auto-skipped only if Blender absent)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const config = require('../engine/config');
const previz = require('../engine/previz');
const capabilities = require('../engine/capabilities');

const CLI_PATH = path.join(config.PROJECT_DIR, 'videogen');
const TEMPLATE_SCRIPT = path.join(config.PROJECT_DIR, 'engine', 'blender_templates', 'universal_previz.py');

console.log('=== RUNNING 3D PREVIZ --CHECK --JSON TEST SUITE ===\n');

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: config.PROJECT_DIR,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ...envOverrides }
  });
}

function makeStubBlender(tmpDir, name, scriptBody) {
  const scriptPath = path.join(tmpDir, `${name}.js`);
  fs.writeFileSync(scriptPath, scriptBody, 'utf8');
  return {
    bin: process.execPath,
    prefixArgs: [scriptPath],
    version: `Blender 4.5-stub (${name})`,
    isWinExe: false
  };
}

function makeValidStoryboard(shots, name = 'previz_check_test') {
  return {
    project_name: name,
    title: 'Previz Check Test Storyboard',
    version: '2.0',
    aspect_ratio: '16:9',
    shots
  };
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-previz-check-test-'));

  try {
    // =========================================================================
    // Test 1: parseCheckSamples, CLI --help, and capabilities advertisement
    // =========================================================================
    console.log('Test 1: parseCheckSamples, CLI --help & capabilities advertisement...');
    assert.strictEqual(previz.parseCheckSamples(undefined), 3);
    assert.strictEqual(previz.parseCheckSamples(null), 3);
    assert.strictEqual(previz.parseCheckSamples(''), 3);
    assert.strictEqual(previz.parseCheckSamples('1'), 1);
    assert.strictEqual(previz.parseCheckSamples(5), 5);
    assert.strictEqual(previz.parseCheckSamples('120'), 120);
    for (const bad of ['0', '-1', '121', 'abc', '3.5', true, false]) {
      assert.throws(() => previz.parseCheckSamples(bad), /Invalid --check-samples/i, `Must reject ${bad}`);
    }

    const helpOut = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('--check'), 'CLI --help must document --check');
    assert.ok(helpOut.includes('--check-samples='), 'CLI --help must document --check-samples');
    assert.ok(helpOut.includes('--strict'), 'CLI --help must document --strict');

    const provReport = await capabilities.buildProvidersReport({
      skipGpuProbe: true,
      skipPythonProbe: true,
      probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' }),
      previzModule: { findBlenderBinary: () => ({ bin: 'blender', version: 'Blender 4.5.0', isWinExe: false }) },
      formaModule: { findFormaRunner: () => null }
    });
    const blenderCap = provReport.domains.previz_3d.find(p => p.id === 'blender');
    assert.ok(blenderCap && blenderCap.capabilities.includes('previz_check'), 'capabilities.js must advertise previz_check');
    console.log('  [PASS] parseCheckSamples, --help & capabilities verified.\n');

    // =========================================================================
    // Test 2: No previz shots & missing Blender binary fail-closed JSON
    // =========================================================================
    console.log('Test 2: No previz shots & missing Blender binary fail-closed contract...');
    const noPrevizSb = makeValidStoryboard([
      { id: 'shot_01', duration_sec: 4, prompt: 'Plain shot without previz. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.' },
      { id: 'shot_02', duration_sec: 4, prompt: 'Second shot without previz. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.' }
    ]);
    const noPrevizRes = await previz.checkPrevizStoryboard(noPrevizSb, { blenderInfo: null });
    assert.strictEqual(noPrevizRes.ok, true);
    assert.strictEqual(noPrevizRes.code, 'PREVIZ_CHECK_NO_SHOTS');
    assert.strictEqual(noPrevizRes.skipped, 2);
    assert.strictEqual(noPrevizRes.summary.skipped, 2);
    assert.strictEqual(noPrevizRes.summary.shots_checked, 0);
    assert.deepStrictEqual(noPrevizRes.issues, []);
    assert.strictEqual(noPrevizRes.metrics.total_sampled_frames, 0);

    const onePrevizSb = makeValidStoryboard([
      {
        id: 'shot_01',
        duration_sec: 2,
        prompt: 'Cube shot. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
        previz: { style: 'clay', fps: 24, duration_seconds: 2, assets: [{ name: 'BoxA', primitive: 'cube', pos: [0, 0, 0.5] }] }
      }
    ]);
    const missingBlenderRes = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: null });
    assert.strictEqual(missingBlenderRes.ok, false);
    assert.strictEqual(missingBlenderRes.code, 'BLENDER_NOT_FOUND');
    assert.strictEqual(missingBlenderRes.issues.length, 1);
    assert.strictEqual(missingBlenderRes.issues[0].code, 'BLENDER_NOT_FOUND');
    assert.strictEqual(missingBlenderRes.issues[0].severity, 'error');
    assert.ok(typeof missingBlenderRes.summary.message === 'string' && missingBlenderRes.summary.message.includes('Blender'));
    console.log('  [PASS] No-previz-shots & missing-Blender fail-closed contract verified.\n');

    // =========================================================================
    // Test 3: Mocked Blender stub (pass, warning, --strict, error, crash, timeout, temp cleanup)
    // =========================================================================
    console.log('Test 3: Mocked Blender runner (pass, warnings, strict, errors, crash, timeout & temp cleanup)...');
    const stubTempRoot = path.join(tmpDir, 'stub_temps');
    fs.mkdirSync(stubTempRoot, { recursive: true });

    const capturedJobFile = path.join(tmpDir, 'captured_check_job.json');
    const capturedArgsFile = path.join(tmpDir, 'captured_check_args.json');
    const passStub = makeStubBlender(tmpDir, 'pass_stub', `
const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(args), 'utf8');
const jobPath = args[args.indexOf('--') + 1];
const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
fs.writeFileSync(${JSON.stringify(capturedJobFile)}, JSON.stringify(job), 'utf8');
const report = {
  ok: true,
  shot: job.shot_id,
  issues: [],
  summary: { error_count: 0, warning_count: 0, issue_count: 0 },
  metrics: {
    shot: job.shot_id,
    ok: true,
    elapsed_ms: 42,
    total_frames: job.total_frames,
    fps: job.fps,
    sampled_frames: [1, 13, 25, 37, 48],
    ground_enabled: true,
    ground_z: 0,
    objects_checked: ['BoxA'],
    framing: { min_visible_corners: 8, min_coverage_ratio: 0.2, max_coverage_ratio: 0.25, any_behind_camera: false, any_out_of_frame: false, any_near_far_clipped: false },
    ground_contact: { min_clearance_m: 0, max_clearance_m: 0, worst_penetration_m: 0 },
    overlap: { pairs_checked: 0, overlap_count: 0, max_penetration_m: 0 },
    camera_motion: { steps_checked: 47, jump_count: 0, max_pos_delta_m: 0.1, max_pos_speed_m_per_sec: 2.4, max_rot_delta_deg: 1.0, max_rot_speed_deg_per_sec: 24.0 }
  }
};
fs.writeFileSync(job.check_report_path, JSON.stringify(report), 'utf8');
console.log('Blender startup banner noise that must not break JSON parsing');
console.log(JSON.stringify(report));
`);

    const passRes = await previz.checkPrevizStoryboard(onePrevizSb, {
      blenderInfo: passStub,
      checkSamples: 5,
      tempRoot: stubTempRoot
    });
    assert.strictEqual(passRes.ok, true);
    assert.strictEqual(passRes.code, 'PREVIZ_CHECK_OK');
    assert.strictEqual(passRes.summary.shots_checked, 1);
    assert.strictEqual(passRes.summary.shots_passed, 1);
    assert.strictEqual(passRes.summary.shots_failed, 0);
    assert.strictEqual(passRes.metrics.total_sampled_frames, 5);
    assert.deepStrictEqual(passRes.issues, []);
    const capturedJob = JSON.parse(fs.readFileSync(capturedJobFile, 'utf8'));
    assert.strictEqual(capturedJob.check_only, true);
    assert.strictEqual(capturedJob.check_samples, 5);
    assert.strictEqual(capturedJob.check_thresholds, undefined);
    assert.strictEqual(capturedJob.ground_z, undefined);
    const capturedArgs = JSON.parse(fs.readFileSync(capturedArgsFile, 'utf8'));
    const pyExitIdx = capturedArgs.indexOf('--python-exit-code');
    const pyIdx = capturedArgs.indexOf('--python');
    const sepIdx = capturedArgs.indexOf('--');
    assert.ok(pyExitIdx >= 0 && capturedArgs[pyExitIdx + 1] === '1', 'Must pass --python-exit-code 1');
    assert.ok(pyExitIdx < pyIdx && pyIdx < sepIdx, '--python-exit-code 1 must precede --python and --');
    assert.strictEqual(fs.readdirSync(stubTempRoot).length, 0, 'Temp check dir must be cleaned up after pass');

    // Warning-only stub: passes in default mode, fails in --strict mode
    const warnStub = makeStubBlender(tmpDir, 'warn_stub', `
const fs = require('fs');
const args = process.argv.slice(2);
const job = JSON.parse(fs.readFileSync(args[args.indexOf('--') + 1], 'utf8'));
const report = {
  ok: true,
  shot: job.shot_id,
  issues: [{
    shot: job.shot_id,
    code: 'GROUND_FLOATING',
    severity: 'warning',
    frame: 1,
    object: 'BoxA',
    detail: 'Subject "BoxA" floats 0.400m above ground plane z=0.000m at frame 1.'
  }],
  summary: { error_count: 0, warning_count: 1, issue_count: 1 },
  metrics: { shot: job.shot_id, ok: true, elapsed_ms: 30, sampled_frames: [1, 24, 48] }
};
fs.writeFileSync(job.check_report_path, JSON.stringify(report), 'utf8');
`);
    const warnNormal = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: warnStub, strict: false, tempRoot: stubTempRoot });
    assert.strictEqual(warnNormal.ok, true, 'Warnings-only must pass when strict=false');
    assert.strictEqual(warnNormal.code, 'PREVIZ_CHECK_WARNINGS');
    assert.strictEqual(warnNormal.summary.warning_count, 1);
    assert.strictEqual(warnNormal.summary.error_count, 0);

    const warnStrict = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: warnStub, strict: true, tempRoot: stubTempRoot });
    assert.strictEqual(warnStrict.ok, false, 'Warnings-only must fail when strict=true');
    assert.strictEqual(warnStrict.code, 'PREVIZ_CHECK_FAILED');
    assert.strictEqual(warnStrict.strict, true);

    // Error stub
    const errStub = makeStubBlender(tmpDir, 'err_stub', `
const fs = require('fs');
const args = process.argv.slice(2);
const job = JSON.parse(fs.readFileSync(args[args.indexOf('--') + 1], 'utf8'));
const report = {
  ok: false,
  shot: job.shot_id,
  issues: [{
    shot: job.shot_id,
    code: 'SUBJECT_OUT_OF_FRAME',
    severity: 'error',
    frame: 24,
    object: 'BoxA',
    detail: 'Subject "BoxA" is completely outside the camera viewport at frame 24.'
  }],
  summary: { error_count: 1, warning_count: 0, issue_count: 1 },
  metrics: { shot: job.shot_id, ok: false, elapsed_ms: 25, sampled_frames: [1, 24, 48] }
};
fs.writeFileSync(job.check_report_path, JSON.stringify(report), 'utf8');
`);
    const errRes = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: errStub, tempRoot: stubTempRoot });
    assert.strictEqual(errRes.ok, false);
    assert.strictEqual(errRes.code, 'PREVIZ_CHECK_FAILED');
    assert.strictEqual(errRes.issues[0].code, 'SUBJECT_OUT_OF_FRAME');
    assert.strictEqual(errRes.issues[0].frame, 24);
    assert.strictEqual(errRes.issues[0].object, 'BoxA');

    // Crash stub (exit 2)
    const crashStub = makeStubBlender(tmpDir, 'crash_stub', `
console.error('Simulated Blender segfault');
process.exit(2);
`);
    const crashRes = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: crashStub, tempRoot: stubTempRoot });
    assert.strictEqual(crashRes.ok, false);
    assert.strictEqual(crashRes.code, 'BLENDER_EXEC_FAILED');
    assert.strictEqual(fs.readdirSync(stubTempRoot).length, 0, 'Temp dir must be cleaned up after crash');

    // Malformed report stub
    const corruptStub = makeStubBlender(tmpDir, 'corrupt_stub', `
const fs = require('fs');
const args = process.argv.slice(2);
const job = JSON.parse(fs.readFileSync(args[args.indexOf('--') + 1], 'utf8'));
fs.writeFileSync(job.check_report_path, '{not valid json', 'utf8');
`);
    const corruptRes = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: corruptStub, tempRoot: stubTempRoot });
    assert.strictEqual(corruptRes.ok, false);
    assert.strictEqual(corruptRes.code, 'BLENDER_INVALID_REPORT');
    assert.strictEqual(fs.readdirSync(stubTempRoot).length, 0, 'Temp dir must be cleaned up after malformed report');

    // Clean-exit no-report stub surfaces masked stderr tail
    const noReportStub = makeStubBlender(tmpDir, 'noreport_stub', `
console.error('Traceback: File "/home/alice/project/asset.glb" not found');
process.exit(0);
`);
    const noReportRes = await previz.checkPrevizStoryboard(onePrevizSb, { blenderInfo: noReportStub, tempRoot: stubTempRoot });
    assert.strictEqual(noReportRes.ok, false);
    assert.strictEqual(noReportRes.code, 'BLENDER_INVALID_REPORT');
    assert.ok(noReportRes.issues[0].detail.includes('/home/<user>/project/asset.glb'), 'Clean-exit stderr must be surfaced and masked');
    assert.ok(!noReportRes.issues[0].detail.includes('/home/alice/'), 'Local username must not leak in clean-exit stderr');

    // Error paths redact local OS user paths uniformly inside makeFailure
    const missingBinRes = await previz.checkPrevizForShot(onePrevizSb.shots[0], onePrevizSb, {
      blenderInfo: { bin: '/home/alice/tools/missing-blender', prefixArgs: [], isWinExe: false },
      tempRoot: stubTempRoot
    });
    assert.strictEqual(missingBinRes.ok, false);
    assert.strictEqual(missingBinRes.code, 'BLENDER_EXEC_FAILED');
    assert.ok(missingBinRes.summary.message.includes('/home/<user>/'));
    assert.ok(!missingBinRes.summary.message.includes('/home/alice/'));
    assert.ok(!missingBinRes.issues[0].detail.includes('/home/alice/'));

    const missingAssetSb = makeValidStoryboard([
      {
        id: 'shot_missing_asset',
        duration_sec: 2,
        prompt: 'Missing asset shot. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
        previz: { style: 'clay', fps: 24, duration_seconds: 2, assets: [{ name: 'Ghost', forma_file: '/home/alice/meshes/missing.pipe' }] }
      }
    ]);
    const missingAssetRes = await previz.checkPrevizForShot(missingAssetSb.shots[0], missingAssetSb, {
      blenderInfo: passStub,
      tempRoot: stubTempRoot
    });
    assert.strictEqual(missingAssetRes.ok, false);
    assert.strictEqual(missingAssetRes.code, 'PREVIZ_ASSET_ERROR');
    assert.ok(missingAssetRes.summary.message.includes('/home/<user>/'));
    assert.ok(!missingAssetRes.summary.message.includes('/home/alice/'));
    assert.ok(!missingAssetRes.issues[0].detail.includes('/home/alice/'));

    const badConfigSb = makeValidStoryboard([
      {
        id: 'shot_bad_cfg',
        duration_sec: 2,
        prompt: 'Bad config shot. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
        previz: { style: 'clay', fps: 24, duration_seconds: 2, backdrop_color: '/home/alice/bad' }
      }
    ]);
    const badConfigRes = await previz.checkPrevizForShot(badConfigSb.shots[0], badConfigSb, {
      blenderInfo: passStub,
      tempRoot: stubTempRoot
    });
    assert.strictEqual(badConfigRes.ok, false);
    assert.strictEqual(badConfigRes.code, 'PREVIZ_CONFIG_ERROR');
    assert.ok(badConfigRes.summary.message.includes('/home/<user>/'));
    assert.ok(!badConfigRes.summary.message.includes('/home/alice/'));
    assert.ok(!badConfigRes.issues[0].detail.includes('/home/alice/'));

    // Timeout stub
    const slowStub = makeStubBlender(tmpDir, 'slow_stub', `
setTimeout(() => {}, 15000);
`);
    const timeoutRes = await previz.checkPrevizStoryboard(onePrevizSb, {
      blenderInfo: slowStub,
      timeoutMs: 1000,
      tempRoot: stubTempRoot
    });
    assert.strictEqual(timeoutRes.ok, false);
    assert.strictEqual(timeoutRes.code, 'BLENDER_TIMEOUT');
    assert.strictEqual(fs.readdirSync(stubTempRoot).length, 0, 'Temp dir must be cleaned up after timeout');

    console.log('  [PASS] Mocked Blender pass, warnings, strict, errors, crash, corrupt report, timeout & temp cleanup verified.\n');

    // =========================================================================
    // Test 4: Python universal_previz.py geometric check math (all 4 categories + zero render calls)
    // =========================================================================
    console.log('Test 4: Python universal_previz.py check math & zero bpy.ops.render.render calls...');
    const findPython3 = () => {
      for (const cmd of ['python3', 'python']) {
        const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5000 });
        if (!probe.error && probe.status === 0 && /Python\s+3\./i.test(`${probe.stdout || ''} ${probe.stderr || ''}`)) {
          return cmd;
        }
      }
      return null;
    };
    const pyBin = findPython3();
    assert.ok(pyBin, 'Python 3 must be available for universal_previz.py math unit tests');
    const pyRes = spawnSync(pyBin, ['-c', `
import importlib.util, json, math, os, sys, tempfile, types

class Vec:
    def __init__(self, coords=(0.0, 0.0, 0.0)):
        self.x, self.y, self.z = float(coords[0]), float(coords[1]), float(coords[2])
    def __sub__(self, other):
        return Vec((self.x - other.x, self.y - other.y, self.z - other.z))
    @property
    def length(self):
        return math.sqrt(self.x**2 + self.y**2 + self.z**2)

mathutils_mod = types.ModuleType("mathutils")
mathutils_mod.Vector = Vec
sys.modules["mathutils"] = mathutils_mod

bpy_mod = types.ModuleType("bpy")
bpy_mod.context = types.SimpleNamespace()
bpy_mod.data = types.SimpleNamespace()
bpy_mod.ops = types.SimpleNamespace()
sys.modules["bpy"] = bpy_mod

spec = importlib.util.spec_from_file_location("universal_previz", ${JSON.stringify(TEMPLATE_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. compute_sampled_frames
assert mod.compute_sampled_frames(1, 72, 3) == [1, 36, 72]
assert mod.compute_sampled_frames(1, 72, 1) == [1]
assert mod.compute_sampled_frames(1, 72, 2) == [1, 72]
assert mod.compute_sampled_frames(1, 2, 5) == [1, 2]
assert mod.compute_sampled_frames(1, 100, 5) == [1, 26, 50, 75, 100]

# 2. Check 1: Camera frustum / subject framing
fake_cam = types.SimpleNamespace(data=types.SimpleNamespace(clip_start=0.1, clip_end=100.0))
fake_scene = types.SimpleNamespace()

# Well-framed
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "Hero", (0, 0, 0), (1, 1, 1), 1,
    projector=lambda pt: (0.3 + pt[0] * 0.4, 0.3 + pt[2] * 0.4, 5.0 + pt[1])
)
assert issues == [], f"Expected 0 issues for well-framed subject, got {issues}"
assert st["visible_corners"] == 8 and not st["out_of_frame"] and not st["behind_camera"]

# Behind camera
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "BehindObj", (0, 0, 0), (1, 1, 1), 1,
    projector=lambda pt: (0.5, 0.5, -2.0)
)
assert len(issues) == 1 and issues[0]["code"] == "SUBJECT_BEHIND_CAMERA" and issues[0]["severity"] == "error"
assert st["behind_camera"] is True

# Completely out of frame
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "OffscreenObj", (0, 0, 0), (1, 1, 1), 12,
    projector=lambda pt: (1.5 + pt[0] * 0.2, 0.5, 5.0)
)
assert any(i["code"] == "SUBJECT_OUT_OF_FRAME" and i["severity"] == "error" for i in issues)
assert st["out_of_frame"] is True

# Near clip
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "NearObj", (0, 0, 0), (1, 1, 1), 5,
    projector=lambda pt: (0.4 + pt[0] * 0.2, 0.4 + pt[2] * 0.2, 0.02 + pt[1] * 0.5)
)
assert any(i["code"] == "SUBJECT_NEAR_CLIP" and i["severity"] == "error" for i in issues)
assert st["near_far_clipped"] is True

# Far clip (all corners beyond clip_end -> error)
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "FarObj", (0, 0, 0), (1, 1, 1), 5,
    projector=lambda pt: (0.4 + pt[0] * 0.2, 0.4 + pt[2] * 0.2, 150.0)
)
assert any(i["code"] == "SUBJECT_FAR_CLIP" and i["severity"] == "error" for i in issues)

# Partial framing warning
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "EdgeObj", (0, 0, 0), (1, 1, 1), 10,
    projector=lambda pt: (0.8 + pt[0] * 0.5, 0.4 + pt[2] * 0.2, 5.0)
)
assert any(i["code"] == "SUBJECT_PARTIAL_FRAME" and i["severity"] == "warning" for i in issues)

# Tiny subject warning
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "TinyObj", (0, 0, 0), (1, 1, 1), 10,
    projector=lambda pt: (0.5 + pt[0] * 0.01, 0.5 + pt[2] * 0.01, 50.0)
)
assert any(i["code"] == "SUBJECT_TINY_IN_FRAME" and i["severity"] == "warning" for i in issues)

# Edge-on planar subject inside viewport (v_min == v_max == 0.5) must not report SUBJECT_OUT_OF_FRAME
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "EdgeOnPlane", (0, 0, 0.5), (1, 1, 0.5), 1,
    projector=lambda pt: (0.3 + pt[0] * 0.4, 0.5, 5.0)
)
assert issues == [], f"Expected 0 issues for edge-on plane in viewport, got {issues}"
assert st["visible_corners"] == 8 and st["out_of_frame"] is False

# Edge-on planar subject outside viewport must still report SUBJECT_OUT_OF_FRAME
issues, st = mod.check_framing_for_asset(
    fake_scene, fake_cam, "OffscreenPlane", (0, 0, 0.5), (1, 1, 0.5), 1,
    projector=lambda pt: (1.2 + pt[0] * 0.3, 0.5, 5.0)
)
assert any(i["code"] == "SUBJECT_OUT_OF_FRAME" and i["severity"] == "error" for i in issues)
assert st["out_of_frame"] is True

# 3. Check 2: Ground contact
issues, clr = mod.check_ground_contact("Grounded", (0, 0, 0.005), 0.0, 1)
assert issues == [] and abs(clr - 0.005) < 1e-6

issues, clr = mod.check_ground_contact("MinorPen", (0, 0, -0.03), 0.0, 1)
assert len(issues) == 1 and issues[0]["code"] == "GROUND_PENETRATION" and issues[0]["severity"] == "warning"

issues, clr = mod.check_ground_contact("DeepPen", (0, 0, -0.25), 0.0, 1)
assert len(issues) == 1 and issues[0]["code"] == "GROUND_PENETRATION" and issues[0]["severity"] == "error"

issues, clr = mod.check_ground_contact("Floating", (0, 0, 0.4), 0.0, 1)
assert len(issues) == 1 and issues[0]["code"] == "GROUND_FLOATING" and issues[0]["severity"] == "warning"

# 4. Check 3: Pairwise AABB mesh overlap
issues, st = mod.check_aabb_overlaps([
    ("A", (0.0, 0.0, 0.0), (1.0, 1.0, 1.0)),
    ("B", (1.0, 0.0, 0.0), (2.0, 1.0, 1.0)),  # flush touch -> 0 overlap
], 1)
assert issues == [] and st["pairs_checked"] == 1 and st["overlap_count"] == 0

issues, st = mod.check_aabb_overlaps([
    ("A", (0.0, 0.0, 0.0), (1.0, 1.0, 1.0)),
    ("B", (0.5, 0.0, 0.0), (1.5, 1.0, 1.0)),  # 0.5m penetration -> error
], 1)
assert len(issues) == 1 and issues[0]["code"] == "MESH_OVERLAP" and issues[0]["severity"] == "error"
assert issues[0]["object"] == "A <-> B"

# 5. Check 4: Camera motion discontinuity (including quaternion double-cover -q == q immunity)
smooth_samples = [
    (1, (0.0, -5.0, 2.0), (1.0, 0.0, 0.0, 0.0)),
    (2, (0.1, -5.0, 2.0), (-1.0, 0.0, 0.0, 0.0)),  # antipodal quaternion = 0 deg rotation!
    (3, (0.2, -5.0, 2.0), (1.0, 0.0, 0.0, 0.0)),
]
issues, st = mod.check_camera_motion(smooth_samples, 24)
assert issues == [] and st["jump_count"] == 0 and st["max_rot_delta_deg"] < 1e-3

# Abrupt position + 90 deg rotation jump in 1 frame
q90 = (math.cos(math.pi / 4.0), 0.0, 0.0, math.sin(math.pi / 4.0))
jump_samples = [
    (1, (0.0, -5.0, 2.0), (1.0, 0.0, 0.0, 0.0)),
    (2, (8.0, 5.0, 2.0), q90),
]
issues, st = mod.check_camera_motion(jump_samples, 24)
codes = {i["code"] for i in issues}
assert "CAMERA_POS_JUMP" in codes and "CAMERA_ROT_JUMP" in codes
assert all(i["severity"] == "error" for i in issues)

# 12 earlier warning-level jumps must never drop a subsequent error-level jump or non-finite transform
capped_samples = [(1, (0.0, -5.0, 2.0), (1.0, 0.0, 0.0, 0.0))]
for fr in range(2, 14):
    capped_samples.append((fr, ((fr - 1) * 1.2, -5.0, 2.0), (1.0, 0.0, 0.0, 0.0)))
capped_samples.append((14, (50.0, -5.0, 2.0), (1.0, 0.0, 0.0, 0.0)))
capped_samples.append((15, (float("nan"), -5.0, 2.0), (1.0, 0.0, 0.0, 0.0)))
issues, st = mod.check_camera_motion(capped_samples, 24)
assert len(issues) <= mod.DEFAULT_CHECK_THRESHOLDS["max_camera_jump_issues"]
err_codes = {i["code"] for i in issues if i["severity"] == "error"}
assert "CAMERA_POS_JUMP" in err_codes, f"Error pos jump must survive warning cap, got {issues}"
assert "CAMERA_INVALID_TRANSFORM" in err_codes, f"Invalid transform error must survive warning cap, got {issues}"

# 6. Verify run_job(check_only_override=True) NEVER calls bpy.ops.render.render
render_called = []
class FakeScene:
    def __init__(self):
        self.render = types.SimpleNamespace(resolution_x=1280, resolution_y=720, resolution_percentage=100, fps=24)
        self.frame_start = 1
        self.frame_end = 10
    def frame_set(self, fr):
        self.cur = fr

class FakeQuat:
    def __init__(self):
        self.w, self.x, self.y, self.z = 1.0, 0.0, 0.0, 0.0
    def normalized(self):
        return self

class FakeMat:
    def __init__(self, tx=0.0, ty=0.0, tz=0.0):
        self.translation = Vec((tx, ty, tz))
    def to_quaternion(self):
        return FakeQuat()
    def to_scale(self):
        return Vec((1.0, 1.0, 1.0))

class FakeObj:
    def __init__(self, name, obj_type="MESH", bb=None):
        self.name = name
        self.type = obj_type
        self.location = (0, 0, 0)
        self.rotation_euler = (0, 0, 0)
        self.scale = (1, 1, 1)
        self.children_recursive = []
        self.hide_render = False
        self.matrix_world = FakeMat()
        self.bound_box = bb or [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0), (0, 0, 1), (1, 0, 1), (0, 1, 1), (1, 1, 1)]
        self.data = types.SimpleNamespace(clip_start=0.05, clip_end=500.0, lens=35.0, sensor_width=36.0)

bpy_mod.ops = types.SimpleNamespace(render=types.SimpleNamespace(render=lambda **kw: render_called.append(kw)))
mod.clear_scene = lambda: FakeScene()
mod.add_ground_plane = lambda *a, **k: FakeObj("PrevizGround", "MESH")
mod.spawn_primitive = lambda *a, **k: FakeObj("Box", "MESH")
mod.setup_camera_rig = lambda *a, **k: (FakeObj("PrevizCamera", "CAMERA"), FakeObj("CameraTarget", "EMPTY"))
mod.project_point_to_camera = lambda sc, cam, pt: (0.4 + pt[0] * 0.2, 0.4 + pt[2] * 0.2, 5.0)

with tempfile.TemporaryDirectory() as td:
    jp = os.path.join(td, "job.json")
    rp = os.path.join(td, "report.json")
    with open(jp, "w", encoding="utf-8") as f:
        json.dump({"shot_id": "s1", "total_frames": 10, "fps": 24, "check_report_path": rp}, f)
    rep = mod.run_job(jp, check_only_override=True)
    assert rep["ok"] is True
    assert render_called == [], f"check_only must NEVER call bpy.ops.render.render, got {render_called}"
    assert os.path.exists(rp)
    saved = json.load(open(rp, "r", encoding="utf-8"))
    assert saved["shot"] == "s1" and saved["ok"] is True

print("PY_CHECK_MATH_OK")
`], { encoding: 'utf8' });
    assert.strictEqual(pyRes.status, 0, `Python math unit test failed:\n${pyRes.stderr}\n${pyRes.stdout}`);
    assert.ok(pyRes.stdout.includes('PY_CHECK_MATH_OK'));
    console.log('  [PASS] Python geometric check math & zero-render invariant verified.\n');

    // =========================================================================
    // Test 5: CLI flag validation & JSON error contracts
    // =========================================================================
    console.log('Test 5: CLI previz --check flag validation & JSON error contracts...');
    const noPrevizSbPath = path.join(tmpDir, 'no_previz_sb.json');
    fs.writeFileSync(noPrevizSbPath, JSON.stringify(noPrevizSb, null, 2), 'utf8');

    // CLI 0-previz-shot storyboard exits 0 with clean JSON
    const cliNoPreviz = runCli(['previz', noPrevizSbPath, '--check', '--json']);
    assert.strictEqual(cliNoPreviz.status, 0, `0-previz storyboard must exit 0, stderr=${cliNoPreviz.stderr}`);
    const cliNoPrevizJson = JSON.parse(cliNoPreviz.stdout);
    assert.strictEqual(cliNoPrevizJson.ok, true);
    assert.strictEqual(cliNoPrevizJson.code, 'PREVIZ_CHECK_NO_SHOTS');
    assert.strictEqual(cliNoPrevizJson.skipped, 2);
    assert.deepStrictEqual(cliNoPrevizJson.issues, []);

    // Flag errors with --json emit single-line JSON and exit 1
    const badJsonCases = [
      ['previz', noPrevizSbPath, '--json'], // --json without --check
      ['previz', '--check', '--json'], // missing storyboard
      ['previz', path.join(tmpDir, 'missing.json'), '--check', '--json'],
      ['previz', noPrevizSbPath, '--check', '--check-samples=0', '--json'],
      ['previz', noPrevizSbPath, '--check', '--check-samples=abc', '--json'],
      ['previz', noPrevizSbPath, '--check', '--unknown-flag', '--json']
    ];
    for (const cliArgs of badJsonCases) {
      const r = runCli(cliArgs);
      assert.notStrictEqual(r.status, 0, `Expected non-zero exit for: ${cliArgs.join(' ')}`);
      const parsed = JSON.parse(r.stdout);
      assert.strictEqual(parsed.ok, false, `Expected ok:false JSON for: ${cliArgs.join(' ')}`);
    }

    // --strict or --check-samples without --check must fail
    for (const cliArgs of [
      ['previz', noPrevizSbPath, '--strict'],
      ['previz', noPrevizSbPath, '--check-samples=3']
    ]) {
      const r = runCli(cliArgs);
      assert.notStrictEqual(r.status, 0, `Expected non-zero exit for: ${cliArgs.join(' ')}`);
    }

    // Invalid JSON file returns INVALID_JSON
    const badJsonFile = path.join(tmpDir, 'broken.json');
    fs.writeFileSync(badJsonFile, '{broken', 'utf8');
    const rBadJson = runCli(['previz', badJsonFile, '--check', '--json']);
    assert.notStrictEqual(rBadJson.status, 0);
    assert.strictEqual(JSON.parse(rBadJson.stdout).code, 'INVALID_JSON');

    console.log('  [PASS] CLI flag validation & JSON error contracts verified.\n');

    // =========================================================================
    // Test 6: Real headless Blender integration (all 4 geometric checks + exit codes)
    // =========================================================================
    console.log('Test 6: Real headless Blender integration (auto-skipped only if Blender not installed)...');
    const liveBlender = previz.findBlenderBinary();
    if (!liveBlender) {
      console.log('  [SKIP] Blender binary not installed on this host; skipping real Blender integration test.\n');
    } else {
      console.log(`  [i] Running real headless Blender checks with ${liveBlender.version} (${liveBlender.bin})...`);

      const realSb = makeValidStoryboard([
        {
          id: 'shot_clean',
          duration_sec: 2,
          prompt: 'Clean grounded cube. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: { preset: 'orbit', distance: 5.0, elevation_deg: 20, angle_deg: 45, target: [0, 0, 0.5] },
            assets: [
              { name: 'HeroCube', primitive: 'cube', pos: [0, 0, 0.5], scale: 1.0 }
            ]
          }
        },
        {
          id: 'shot_float_warn',
          duration_sec: 2,
          prompt: 'Floating cube. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: { preset: 'static', distance: 6.0, elevation_deg: 15, target: [0, 0, 1.2] },
            assets: [
              { name: 'FloatingBox', primitive: 'cube', pos: [0, 0, 1.5], scale: 1.0 }
            ]
          }
        },
        {
          id: 'shot_behind_and_penetrate',
          duration_sec: 2,
          prompt: 'Behind camera & sinking cube. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: {
              keyframes: [
                { frame: 1, pos: [0, -2, 1.5], target: [0, 4, 1.5] },
                { frame: 48, pos: [0, -2, 1.5], target: [0, 4, 1.5] }
              ]
            },
            assets: [
              { name: 'SunkenBehindBox', primitive: 'cube', pos: [0, -8, -0.2], scale: 1.0 }
            ]
          }
        },
        {
          id: 'shot_out_of_frame',
          duration_sec: 2,
          prompt: 'Off-screen cube. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: { preset: 'static', distance: 5.0, elevation_deg: 15, target: [0, 0, 0.5] },
            assets: [
              { name: 'OffscreenProp', primitive: 'cube', pos: [20, 0, 0.5], scale: 1.0 }
            ]
          }
        },
        {
          id: 'shot_near_clip',
          duration_sec: 2,
          prompt: 'Near-clipped cube. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: { preset: 'static', distance: 1.0, elevation_deg: 0, start_angle_deg: 0, clip_start: 1.2, target: [0, 0, 0.5] },
            assets: [
              { name: 'NearProp', primitive: 'cube', pos: [0, 0, 0.5], scale: 1.0 }
            ]
          }
        },
        {
          id: 'shot_overlap',
          duration_sec: 2,
          prompt: 'Overlapping cubes. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: { preset: 'static', distance: 6.0, elevation_deg: 20, target: [0, 0, 0.5] },
            assets: [
              { name: 'PropAlpha', primitive: 'cube', pos: [0, 0, 0.5], scale: 1.0 },
              { name: 'PropBeta', primitive: 'cube', pos: [0.3, 0, 0.5], scale: 1.0 }
            ]
          }
        },
        {
          id: 'shot_cam_jump',
          duration_sec: 2,
          prompt: 'Jumping camera. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 2,
            camera: {
              easing: 'linear',
              keyframes: [
                { frame: 1, pos: [0, -5, 2], target: [0, 0, 0.5] },
                { frame: 20, pos: [0, -5, 2], target: [0, 0, 0.5] },
                { frame: 21, pos: [12, 8, 5], target: [0, 0, 0.5] },
                { frame: 48, pos: [12, 8, 5], target: [0, 0, 0.5] }
              ]
            },
            assets: [
              { name: 'AnchorCube', primitive: 'cube', pos: [0, 0, 0.5], scale: 1.0 }
            ]
          }
        }
      ], 'real_blender_check_suite');

      const realSbPath = path.join(tmpDir, 'real_blender_check_suite.json');
      fs.writeFileSync(realSbPath, JSON.stringify(realSb, null, 2), 'utf8');

      // 6a. Clean shot via CLI --check --json -> exit 0, 0 issues, fast CPU-only
      const rClean = runCli(['previz', realSbPath, 'shot_clean', '--check', '--json', '--check-samples=3']);
      assert.strictEqual(rClean.status, 0, `shot_clean must exit 0, stdout=${rClean.stdout}, stderr=${rClean.stderr}`);
      assert.strictEqual(rClean.stdout.trim().split('\n').length, 1, '--json must emit single-line JSON');
      const jClean = JSON.parse(rClean.stdout);
      assert.strictEqual(jClean.ok, true);
      assert.strictEqual(jClean.code, 'PREVIZ_CHECK_OK');
      assert.deepStrictEqual(jClean.issues, []);
      assert.deepStrictEqual(jClean.metrics.shots[0].sampled_frames, [1, 24, 48]);
      assert.strictEqual(jClean.metrics.shots[0].ground_contact.min_clearance_m, 0);
      assert.strictEqual(jClean.metrics.shots[0].framing.min_visible_corners, 8);
      console.log(`  [i] shot_clean real Blender elapsed_ms=${jClean.metrics.elapsed_ms}ms`);

      // 6b. Floating warning: exit 0 without --strict, exit 1 with --strict
      const rWarn = runCli(['previz', realSbPath, 'shot_float_warn', '--check', '--json']);
      assert.strictEqual(rWarn.status, 0, `warnings-only must exit 0 without --strict, stdout=${rWarn.stdout}`);
      const jWarn = JSON.parse(rWarn.stdout);
      assert.strictEqual(jWarn.ok, true);
      assert.strictEqual(jWarn.code, 'PREVIZ_CHECK_WARNINGS');
      assert.ok(jWarn.issues.some(i => i.code === 'GROUND_FLOATING' && i.severity === 'warning' && i.object === 'FloatingBox'));

      const rWarnStrict = runCli(['previz', realSbPath, 'shot_float_warn', '--check', '--json', '--strict']);
      assert.strictEqual(rWarnStrict.status, 1, 'warnings-only must exit 1 with --strict');
      assert.strictEqual(JSON.parse(rWarnStrict.stdout).ok, false);

      // 6c. Behind camera + deep ground penetration -> exit 1
      const rBehind = runCli(['previz', realSbPath, 'shot_behind_and_penetrate', '--check', '--json']);
      assert.strictEqual(rBehind.status, 1);
      const jBehind = JSON.parse(rBehind.stdout);
      assert.strictEqual(jBehind.ok, false);
      assert.ok(jBehind.issues.some(i => i.code === 'SUBJECT_BEHIND_CAMERA' && i.severity === 'error'));
      assert.ok(jBehind.issues.some(i => i.code === 'GROUND_PENETRATION' && i.severity === 'error'));

      // 6d. Out-of-frame -> exit 1
      const rOof = runCli(['previz', realSbPath, 'shot_out_of_frame', '--check', '--json']);
      assert.strictEqual(rOof.status, 1);
      const jOof = JSON.parse(rOof.stdout);
      assert.ok(jOof.issues.some(i => i.code === 'SUBJECT_OUT_OF_FRAME' && i.severity === 'error' && i.object === 'OffscreenProp'));

      // 6e. Near-clip -> exit 1
      const rNear = runCli(['previz', realSbPath, 'shot_near_clip', '--check', '--json']);
      assert.strictEqual(rNear.status, 1);
      const jNear = JSON.parse(rNear.stdout);
      assert.ok(jNear.issues.some(i => i.code === 'SUBJECT_NEAR_CLIP' && i.severity === 'error' && i.object === 'NearProp'));

      // 6f. Pairwise AABB mesh overlap -> exit 1
      const rOverlap = runCli(['previz', realSbPath, 'shot_overlap', '--check', '--json']);
      assert.strictEqual(rOverlap.status, 1);
      const jOverlap = JSON.parse(rOverlap.stdout);
      assert.ok(jOverlap.issues.some(i => i.code === 'MESH_OVERLAP' && i.severity === 'error' && i.object === 'PropAlpha <-> PropBeta'));
      assert.ok(jOverlap.metrics.shots[0].overlap.overlap_count >= 1);

      // 6g. Abrupt camera jump -> exit 1
      const rJump = runCli(['previz', realSbPath, 'shot_cam_jump', '--check', '--json']);
      assert.strictEqual(rJump.status, 1);
      const jJump = JSON.parse(rJump.stdout);
      assert.ok(jJump.issues.some(i => i.code === 'CAMERA_POS_JUMP' && i.severity === 'error' && i.frame === 21));
      assert.ok(jJump.issues.some(i => i.code === 'CAMERA_ROT_JUMP' && i.severity === 'error' && i.frame === 21));

      // 6h. Human-readable mode (no --json) prints clean neutral English summary
      const rHuman = runCli(['previz', realSbPath, 'shot_clean', '--check']);
      assert.strictEqual(rHuman.status, 0);
      assert.ok(rHuman.stdout.includes('Previz check passed:'), `Expected neutral English summary, got: ${rHuman.stdout}`);

      // 6i. Edge-on planar subject in real Blender must not trigger false SUBJECT_OUT_OF_FRAME
      const planeSb = makeValidStoryboard([
        {
          id: 'shot_edge_on_plane',
          duration_sec: 1,
          prompt: 'Edge-on plane. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 1,
            ground: false,
            camera: { preset: 'static', distance: 5.0, elevation_deg: 0, start_angle_deg: 0, target: [0, 0, 0.5] },
            assets: [{ name: 'FlatPlane', primitive: 'plane', pos: [0, 0, 0.5], scale: 1.0 }]
          }
        }
      ], 'real_blender_plane_check');
      const planeSbPath = path.join(tmpDir, 'real_blender_plane_check.json');
      fs.writeFileSync(planeSbPath, JSON.stringify(planeSb, null, 2), 'utf8');
      const rPlane = runCli(['previz', planeSbPath, '--check', '--json']);
      assert.strictEqual(rPlane.status, 0, `Edge-on plane must pass, stdout=${rPlane.stdout}`);
      const jPlane = JSON.parse(rPlane.stdout);
      assert.strictEqual(jPlane.ok, true);
      assert.strictEqual(jPlane.metrics.shots[0].framing.any_out_of_frame, false);

      // 6j. Python exception in Blender exits non-zero as BLENDER_EXEC_FAILED (not BLENDER_INVALID_REPORT)
      const badPrimSb = makeValidStoryboard([
        {
          id: 'shot_bad_prim',
          duration_sec: 1,
          prompt: 'Bad primitive. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.',
          previz: {
            style: 'clay',
            fps: 24,
            duration_seconds: 1,
            assets: [{ name: 'BadObj', primitive: 'not_a_real_primitive', pos: [0, 0, 0.5] }]
          }
        }
      ], 'real_blender_bad_prim');
      const badPrimRes = await previz.checkPrevizStoryboard(badPrimSb, { blenderInfo: liveBlender });
      assert.strictEqual(badPrimRes.ok, false);
      assert.strictEqual(badPrimRes.code, 'BLENDER_EXEC_FAILED', `Expected BLENDER_EXEC_FAILED via --python-exit-code 1, got ${badPrimRes.code}`);

      console.log('  [PASS] Real headless Blender geometric checks verified across all 4 categories.\n');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== ALL 3D PREVIZ --CHECK --JSON TESTS PASSED ===');
})().catch((err) => {
  console.error('\n[FAIL] 3D previz --check test suite failed:', err);
  process.exit(1);
});

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../engine/config');
const forma = require('../engine/forma');
const previz = require('../engine/previz');
const board = require('../engine/board');
const doctor = require('../engine/doctor');

console.log('=== RUNNING 3D PREVIZ, FORMA ADAPTER, BOARD A/B & DOCTOR TEST SUITE ===\n');

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-previz-forma-test-'));
  const boardTestProject = `test_board_previz_${process.pid}_${Date.now()}`;
  const boardRenderDir = path.join(config.RENDERS_DIR, boardTestProject);

  try {
    // Test 1: forma.findFormaRunner discovery
    console.log('Test 1: forma.findFormaRunner discovery...');
    const runner = forma.findFormaRunner();
    assert.ok(runner && runner.bin, 'Forma runner must be discovered on this environment');
    console.log(`  [i] Detected Forma runner: ${runner.label} (${runner.version})`);

    // Test 2: Real Forma-Pipe compilation to watertight .glb + studio .png + MD5 cache hit
    console.log('\nTest 2: Real forma.generateAssetFromPipe (watertight .glb + .png + MD5 cache hit)...');
    const outGlb = path.join(tmpDir, 'unit_prop.glb');
    const pipeExpr = 'base = box(1.0, 1.0, 0.3) | bevel(all, 0.04)\ntop = box(0.6, 0.6, 0.6) | bevel(all, 0.06) | translate(0, 0, 0.45)';

    const first = forma.generateAssetFromPipe({
      pipe: pipeExpr,
      name: 'unit_prop',
      outPath: outGlb,
      preview: true,
      view: 'quad',
      size: 256,
      baseDir: tmpDir
    });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.cached, false, 'First compilation must not be a cache hit');
    assert.ok(fs.existsSync(first.glbPath) && fs.statSync(first.glbPath).size > 500, 'Compiled .glb must exist and be non-empty');
    assert.ok(first.previewPath && fs.existsSync(first.previewPath) && fs.statSync(first.previewPath).size > 500, 'Preview .png must exist');
    assert.ok(first.stats && first.stats.parts && Object.keys(first.stats.parts).length >= 2, 'Forma JSON stats must report parts');
    for (const [partName, info] of Object.entries(first.stats.parts)) {
      assert.strictEqual(info.watertight, true, `Part "${partName}" must be watertight`);
    }

    // Second run with identical spec must hit MD5 cache instantaneously
    const second = forma.generateAssetFromPipe({
      pipe: pipeExpr,
      name: 'unit_prop',
      outPath: outGlb,
      preview: true,
      view: 'quad',
      size: 256,
      baseDir: tmpDir
    });
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.cached, true, 'Identical second Forma call must return cached: true');
    assert.strictEqual(second.hash, first.hash);

    // Path traversal containment guard
    assert.throws(() => {
      forma.generateAssetFromPipe({
        pipe: pipeExpr,
        outPath: path.join(tmpDir, '..', 'escaped_outside.glb'),
        baseDir: tmpDir
      });
    }, /nằm ngoài vùng cho phép/i);

    // ensureAssetFromSpec passthrough for non-Forma asset
    const plainAsset = { primitive: 'cube', pos: [0, 0, 1] };
    assert.deepStrictEqual(forma.ensureAssetFromSpec(plainAsset), plainAsset);
    console.log('  [PASS] Forma watertight .glb, studio preview .png, MD5 cache hit & containment guard verified.\n');

    // Test 3: previz.findBlenderBinary, resolvePrevizConfig & computePrevizHash
    console.log('Test 3: previz.findBlenderBinary, resolvePrevizConfig & computePrevizHash...');
    const blender = previz.findBlenderBinary();
    assert.ok(blender && blender.bin, 'Blender binary must be discovered on this environment');
    console.log(`  [i] Detected Blender: ${blender.version} (${blender.bin})`);

    // Mocked env override discovery
    const envBlender = previz.findBlenderBinary({
      env: { BLENDER_BIN: '/custom/blender-4.5' },
      probeFn: (bin) => (bin === '/custom/blender-4.5' ? { bin, version: 'Blender 4.5.0', isWinExe: false } : null)
    });
    assert.strictEqual(envBlender.bin, '/custom/blender-4.5');

    // resolvePrevizConfig defaults & ratio mapping
    const cfg169 = previz.resolvePrevizConfig({ id: 'shot_01', duration_seconds: 4, previz: {} }, { geometry: { aspect_ratio: '16:9' } });
    assert.strictEqual(cfg169.style, 'clay');
    assert.strictEqual(cfg169.fps, 24);
    assert.strictEqual(cfg169.duration_seconds, 4);
    assert.strictEqual(cfg169.width, 1280);
    assert.strictEqual(cfg169.height, 720);

    const cfg916 = previz.resolvePrevizConfig(
      { id: 'shot_02', previz: { style: 'eevee_lit', fps: 12, duration_seconds: 3, export_keyframes: true } },
      { aspect_ratio: '9:16' }
    );
    assert.strictEqual(cfg916.style, 'eevee_lit');
    assert.strictEqual(cfg916.fps, 12);
    assert.strictEqual(cfg916.width, 720);
    assert.strictEqual(cfg916.height, 1280);
    assert.strictEqual(cfg916.export_keyframes, true);

    const cfgOverride = previz.resolvePrevizConfig(
      { id: 'shot_03', previz: { style: 'clay', fps: 24 } },
      { aspect_ratio: '1:1' },
      { style: 'wireframe', fps: 15 }
    );
    assert.strictEqual(cfgOverride.style, 'wireframe');
    assert.strictEqual(cfgOverride.fps, 15);
    assert.strictEqual(cfgOverride.width, 720);
    assert.strictEqual(cfgOverride.height, 720);

    // computePrevizHash determinism & change detection (including immunity to volatile forma_cached metadata)
    const hA = previz.computePrevizHash({ id: 's1', previz: { style: 'clay', camera: { preset: 'orbit', angle_deg: 60 } } }, {}, [{ path: outGlb, forma_cached: false, forma_stats: { elapsed_ms: 25 } }]);
    const hB = previz.computePrevizHash({ id: 's1', previz: { style: 'clay', camera: { preset: 'orbit', angle_deg: 60 } } }, {}, [{ path: outGlb, forma_cached: true, forma_stats: { elapsed_ms: 1 } }]);
    const hC = previz.computePrevizHash({ id: 's1', previz: { style: 'lit', camera: { preset: 'orbit', angle_deg: 60 } } }, {}, [{ path: outGlb }]);
    assert.strictEqual(hA, hB, 'Identical previz inputs must produce identical MD5 hash regardless of forma_cached');
    assert.notStrictEqual(hA, hC, 'Changing previz style must produce a different MD5 hash');
    console.log('  [PASS] Blender discovery, previz config resolution & MD5 hashing verified.\n');

    // Test 4: Director's Board 3D Previz display & Final/Previz A/B toggle
    console.log('Test 4: board.js 3D previz display & Final/3D Previz A/B toggle...');
    const previzDir = path.join(boardRenderDir, 'previz');
    fs.mkdirSync(previzDir, { recursive: true });

    // shot_01: previz only (no final render yet)
    const p1 = path.join(previzDir, 'shot_01_previz.mp4');
    fs.writeFileSync(p1, Buffer.alloc(512, 0x01));

    // shot_02: BOTH final render (.mp4) AND previz (.mp4) -> must render A/B toggle
    const p2 = path.join(previzDir, 'shot_02_previz.mp4');
    const f2 = path.join(boardRenderDir, 'shot_02.mp4');
    fs.writeFileSync(p2, Buffer.alloc(512, 0x02));
    fs.writeFileSync(f2, Buffer.alloc(512, 0x03));

    const foundPreviz1 = board.findPrevizFile(boardTestProject, boardTestProject, 'shot_01');
    assert.ok(foundPreviz1, 'findPrevizFile must locate shot_01_previz.mp4');
    assert.strictEqual(foundPreviz1.relPath, `renders/${boardTestProject}/previz/shot_01_previz.mp4`);

    const boardOut = path.join(tmpDir, 'previz_board.html');
    board.generateBoard({
      project_name: boardTestProject,
      title: 'Previz Board Unit Test',
      shots: [
        { id: 'shot_01', duration: 2, flow_prompt: 'Previz only shot' },
        { id: 'shot_02', duration: 2, flow_prompt: 'Final + Previz A/B shot' },
        { id: 'shot_03', duration: 2, flow_prompt: 'Queued shot' }
      ]
    }, { out: boardOut });

    const html = fs.readFileSync(boardOut, 'utf8');
    assert.ok(html.includes('3D PREVIZ'), 'Previz-only shot must display 3D PREVIZ badge');
    assert.ok(html.includes(`renders/${boardTestProject}/previz/shot_01_previz.mp4`), 'Board must embed previz <video> src');
    assert.ok(html.includes('previz-ab-toggle'), 'Shot with both Final & Previz must render A/B toggle');
    assert.ok(html.includes("switchShotMediaView(this, 'final')"), 'A/B toggle must wire Final switch');
    assert.ok(html.includes("switchShotMediaView(this, 'previz')"), 'A/B toggle must wire 3D Previz switch');
    assert.ok(html.includes('#3 QUEUED'), 'Shot without final or previz must still show QUEUED');
    console.log('  [PASS] Director\'s Board 3D previz badge, video preview & A/B toggle verified.\n');

    // Test 5: doctor.js optional 3D capabilities (non-fatal when missing, detected when installed)
    console.log('Test 5: doctor.checkOptional3DCapabilities...');
    const realCaps = doctor.checkOptional3DCapabilities({ silent: true });
    assert.ok(realCaps.blender, 'Doctor must detect installed Blender');
    assert.ok(realCaps.forma, 'Doctor must detect installed Forma');

    const missingCaps = doctor.checkOptional3DCapabilities({
      silent: true,
      previzModule: { findBlenderBinary: () => null },
      formaModule: { findFormaRunner: () => null }
    });
    assert.strictEqual(missingCaps.blender, null);
    assert.strictEqual(missingCaps.forma, null);

    // Test 6: CLI --help documents new commands
    console.log('\nTest 6: CLI --help documentation for asset3d, previz, render --with-previz...');
    const cliPath = path.join(config.PROJECT_DIR, 'videogen');
    const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('./videogen asset3d'), 'CLI --help must document asset3d');
    assert.ok(helpOut.includes('./videogen previz'), 'CLI --help must document previz');
    assert.ok(helpOut.includes('--with-previz'), 'CLI --help must document render --with-previz');
    console.log('  [PASS] Doctor optional 3D checks & CLI --help verified.\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(boardRenderDir)) {
      fs.rmSync(boardRenderDir, { recursive: true, force: true });
    }
  }

  console.log('=== ALL 3D PREVIZ, FORMA ADAPTER, BOARD A/B & DOCTOR TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] 3D previz & Forma test suite failed:', err);
  process.exit(1);
});

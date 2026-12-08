const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../engine/config');
const forma = require('../engine/forma');
const previz = require('../engine/previz');
const doctor = require('../engine/doctor');

console.log('=== RUNNING 3D PREVIZ, FORMA ADAPTER & DOCTOR TEST SUITE ===\n');

function createOfflineFormaStub(tmpDir) {
  const stubScript = path.join(tmpDir, 'forma_stub.js');
  const logFile = path.join(tmpDir, 'forma_stub_calls.jsonl');
  fs.writeFileSync(stubScript, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('forma 0.4.6-stub');
  process.exit(0);
}
const stdinText = fs.readFileSync(0, 'utf8');
const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : null;
};
const outFile = getFlag('--out');
const renderFile = getFlag('--render');
const view = getFlag('--view') || 'quad';
const size = parseInt(getFlag('--size') || '512', 10);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinText, outFile, renderFile, view, size }) + '\\n', 'utf8');
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, Buffer.from('glTF_STUB_BINARY_' + view + '_' + size + '_' + stdinText.length));
}
if (renderFile) {
  fs.mkdirSync(path.dirname(renderFile), { recursive: true });
  fs.writeFileSync(renderFile, Buffer.from('PNG_STUB_' + view + '_' + size));
}
console.log(JSON.stringify({
  ok: true,
  elapsed_ms: 4.2,
  parts: {
    base: { verts: 24, faces: 26, tris: 44, watertight: true },
    top: { verts: 24, faces: 26, tris: 44, watertight: true }
  },
  warnings: []
}));
`, 'utf8');
  return {
    runner: {
      bin: process.execPath,
      prefixArgs: [stubScript],
      version: 'forma 0.4.6-stub',
      label: 'forma-stub',
      isFallback: false
    },
    logFile
  };
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-previz-forma-test-'));

  try {
    // Test 1: Offline deterministic Forma-Pipe compilation, preview view/size cache invalidation, dot-ancestor path safety & Windows shim parsing
    console.log('Test 1: Offline deterministic forma.generateAssetFromPipe, cache invalidation & path containment...');
    const { runner: stubRunner, logFile } = createOfflineFormaStub(tmpDir);
    const outGlb = path.join(tmpDir, 'unit_prop.glb');
    const pipeExpr = 'base = box(1.0, 1.0, 0.3) | bevel(all, 0.04)\ntop = box(0.6, 0.6, 0.6) | bevel(all, 0.06) | translate(0, 0, 0.45)';

    const first = forma.generateAssetFromPipe({
      pipe: pipeExpr,
      name: 'unit_prop',
      outPath: outGlb,
      preview: true,
      view: 'front',
      size: 256,
      baseDir: tmpDir,
      runner: stubRunner
    });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.cached, false, 'First compilation must invoke Forma runner');
    assert.ok(fs.existsSync(first.glbPath) && fs.statSync(first.glbPath).size > 0);
    assert.ok(first.previewPath && fs.existsSync(first.previewPath));
    assert.strictEqual(first.stats.parts.base.watertight, true);
    assert.strictEqual(first.stats.preview.view, 'front');
    assert.strictEqual(first.stats.preview.size, 256);

    // Identical view/size call hits cache without invoking runner again
    const second = forma.generateAssetFromPipe({
      pipe: pipeExpr,
      name: 'unit_prop',
      outPath: outGlb,
      preview: true,
      view: 'front',
      size: 256,
      baseDir: tmpDir,
      runner: stubRunner
    });
    assert.strictEqual(second.cached, true, 'Identical view/size call must hit cache');
    assert.strictEqual(second.hash, first.hash);

    // Changing preview view or size MUST invalidate cache and re-render preview
    const third = forma.generateAssetFromPipe({
      pipe: pipeExpr,
      name: 'unit_prop',
      outPath: outGlb,
      preview: true,
      view: 'iso',
      size: 512,
      baseDir: tmpDir,
      runner: stubRunner
    });
    assert.strictEqual(third.cached, false, 'Changing preview view/size must invalidate cache');
    assert.strictEqual(third.stats.preview.view, 'iso');
    assert.strictEqual(third.stats.preview.size, 512);
    assert.ok(fs.readFileSync(third.previewPath, 'utf8').includes('iso_512'), 'Re-rendered preview must reflect updated view/size');

    const callLog = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(callLog.length, 2, 'Runner must be invoked exactly twice (cold + view/size change), not on cache hit');
    assert.ok(callLog[0].stdinText.includes('box(1.0, 1.0, 0.3)'), 'Forma runner must receive pipe expression on stdin');

    // Extensionless outPath under a dot-containing ancestor directory must keep preview inside allowedRoot
    const dotAncestor = path.join(tmpDir, '.workspace.dir', 'sub');
    const extensionlessOut = path.join(dotAncestor, 'prop');
    const dotRes = forma.generateAssetFromPipe({
      pipe: pipeExpr,
      outPath: extensionlessOut,
      preview: true,
      baseDir: dotAncestor,
      runner: stubRunner
    });
    assert.strictEqual(dotRes.previewPath, path.join(dotAncestor, 'prop_preview.png'), 'preview: true must not strip dot-containing ancestor dirs');
    assert.strictEqual(config.isPathContained(dotAncestor, dotRes.previewPath), true);

    // Path traversal containment guard
    assert.throws(() => {
      forma.generateAssetFromPipe({
        pipe: pipeExpr,
        outPath: path.join(tmpDir, '..', 'escaped_outside.glb'),
        baseDir: tmpDir,
        runner: stubRunner
      });
    }, /nằm ngoài vùng cho phép/i);

    // Windows npm .cmd shim parsing resolves directly to Node + JS entrypoint (zero shell / EINVAL immunity)
    const fakeWinBinDir = path.join(tmpDir, 'win_npm_bin');
    const fakeJsEntry = path.join(fakeWinBinDir, 'node_modules', 'forma-3d', 'bin', 'forma.js');
    const fakeNpmPrefixEntry = path.join(fakeWinBinDir, 'node_modules', 'npm', 'bin', 'npm-prefix.js');
    const fakeNpxEntry = path.join(fakeWinBinDir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    fs.mkdirSync(path.dirname(fakeJsEntry), { recursive: true });
    fs.mkdirSync(path.dirname(fakeNpxEntry), { recursive: true });
    fs.writeFileSync(fakeJsEntry, '// stub\n', 'utf8');
    fs.writeFileSync(fakeNpmPrefixEntry, '// stub\n', 'utf8');
    fs.writeFileSync(fakeNpxEntry, '// stub\n', 'utf8');

    const fakeCmdShim = path.join(fakeWinBinDir, 'forma-3d.cmd');
    fs.writeFileSync(fakeCmdShim, '@ECHO off\r\n"%dp0%\\node.exe" "%dp0%\\node_modules\\forma-3d\\bin\\forma.js" %*\r\n', 'utf8');
    const resolvedShim = forma.resolveWindowsCmdShim(fakeCmdShim);
    assert.ok(resolvedShim, 'Must resolve %dp0% npm .cmd shim to Node + JS entrypoint');
    assert.strictEqual(resolvedShim.bin, process.execPath);
    assert.deepStrictEqual(resolvedShim.prefixArgs, [fakeJsEntry]);

    const fakeNpxCmd = path.join(fakeWinBinDir, 'npx.cmd');
    fs.writeFileSync(
      fakeNpxCmd,
      [
        '@ECHO OFF',
        'SETLOCAL',
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
        'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
        '  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\npx-cli.js"',
        ')',
        'IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (',
        '  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"',
        ')',
        '"%NODE_EXE%" "%NPX_CLI_JS%" %*'
      ].join('\r\n') + '\r\n',
      'utf8'
    );
    const resolvedNpxShim = forma.resolveWindowsCmdShim(fakeNpxCmd);
    assert.ok(resolvedNpxShim, 'Must resolve %~dp0 npx.cmd shim to Node + npx-cli.js entrypoint');
    assert.strictEqual(resolvedNpxShim.bin, process.execPath);
    assert.deepStrictEqual(resolvedNpxShim.prefixArgs, [fakeNpxEntry], 'Must resolve NPX_CLI_JS (npx-cli.js), not NPM_PREFIX_JS (npm-prefix.js)');

    const brokenNpxCmd = path.join(fakeWinBinDir, 'npx_broken.cmd');
    fs.writeFileSync(
      brokenNpxCmd,
      [
        '@ECHO OFF',
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
        'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\missing-npx-cli.js"',
        '"%NODE_EXE%" "%NPX_CLI_JS%" %*'
      ].join('\r\n') + '\r\n',
      'utf8'
    );
    assert.strictEqual(
      forma.resolveWindowsCmdShim(brokenNpxCmd),
      null,
      'Must return null when invoked NPX_CLI_JS target is missing instead of falling back to npm-prefix.js'
    );

    const unresolvableCmd = path.join(fakeWinBinDir, 'opaque.cmd');
    fs.writeFileSync(unresolvableCmd, '@ECHO OFF\r\necho opaque wrapper\r\n', 'utf8');
    assert.strictEqual(forma.resolveWindowsCmdShim(unresolvableCmd), null, 'Unresolvable .cmd shim must return null');
    assert.strictEqual(
      forma.resolveCandidateForSpawn(unresolvableCmd, { platform: 'win32' }),
      null,
      'resolveCandidateForSpawn must return null instead of falling back to cmd.exe'
    );

    // ensureAssetFromSpec passthrough for non-Forma asset
    const plainAsset = { primitive: 'cube', pos: [0, 0, 1] };
    assert.deepStrictEqual(forma.ensureAssetFromSpec(plainAsset), plainAsset);
    console.log('  [PASS] Offline Forma runner, view/size cache invalidation, dot-ancestor path safety & Windows .cmd shim parsing verified.\n');

    // Test 2: Optional live Forma check (gated on global binary availability so clean CI stays offline & green)
    console.log('Test 2: Optional live Forma check (skipped cleanly when not globally installed)...');
    const liveForma = forma.findFormaRunner({ allowNpxFallback: false });
    if (liveForma) {
      console.log(`  [i] Live global Forma detected: ${liveForma.label} (${liveForma.version})`);
      const liveGlb = path.join(tmpDir, 'live_prop.glb');
      const liveRes = forma.generateAssetFromPipe({
        pipe: pipeExpr,
        outPath: liveGlb,
        preview: true,
        view: 'quad',
        size: 256,
        baseDir: tmpDir,
        runner: liveForma
      });
      assert.strictEqual(liveRes.ok, true);
      assert.ok(fs.existsSync(liveRes.glbPath) && fs.statSync(liveRes.glbPath).size > 500);
      assert.strictEqual(liveRes.stats.parts.base.watertight, true);
      console.log('  [PASS] Live Forma watertight .glb & preview .png verified.\n');
    } else {
      console.log('  [SKIP] Global Forma binary not installed on this host (optional capability).\n');
    }

    // Test 3: previz.findBlenderBinary, config.toWinPath({ forceWin: true }), resolvePrevizConfig & computePrevizHash
    console.log('Test 3: previz.findBlenderBinary, forceWin path conversion, resolvePrevizConfig & computePrevizHash...');
    const liveBlender = previz.findBlenderBinary();
    console.log(`  [i] Live Blender detected: ${liveBlender ? `${liveBlender.version} (${liveBlender.bin})` : 'No (optional)'}`);

    // Mocked env override discovery
    const envBlender = previz.findBlenderBinary({
      env: { BLENDER_BIN: '/custom/blender-4.5' },
      probeFn: (bin) => (bin === '/custom/blender-4.5' ? { bin, version: 'Blender 4.5.0', isWinExe: false } : null)
    });
    assert.strictEqual(envBlender.bin, '/custom/blender-4.5');

    // Explicit forceWin converts /mnt/<drive>/... to Windows path even when IS_FFMPEG_ELF is true
    if (process.platform === 'linux') {
      const forcedWin = config.toWinPath('/mnt/c/Users/TestUser/scene.glb', { forceWin: true });
      assert.strictEqual(forcedWin, 'C:\\Users\\TestUser\\scene.glb', 'toWinPath({ forceWin: true }) must convert WSL /mnt/c paths for Windows blender.exe');
    }

    // resolvePrevizConfig defaults, strict clay|lit|wireframe styles & ratio mapping
    const cfg169 = previz.resolvePrevizConfig({ id: 'shot_01', duration_seconds: 4, previz: {} }, { geometry: { aspect_ratio: '16:9' } });
    assert.strictEqual(cfg169.style, 'clay');
    assert.strictEqual(cfg169.fps, 24);
    assert.strictEqual(cfg169.duration_seconds, 4);
    assert.strictEqual(cfg169.width, 1280);
    assert.strictEqual(cfg169.height, 720);

    const cfg916 = previz.resolvePrevizConfig(
      { id: 'shot_02', previz: { style: 'lit', fps: 12, duration_seconds: 3, export_keyframes: true } },
      { aspect_ratio: '9:16' }
    );
    assert.strictEqual(cfg916.style, 'lit');
    assert.strictEqual(cfg916.fps, 12);
    assert.strictEqual(cfg916.width, 720);
    assert.strictEqual(cfg916.height, 1280);
    assert.strictEqual(cfg916.export_keyframes, true);

    // Unsupported/removed aliases coerce safely to default 'clay'
    const cfgRemovedAlias = previz.resolvePrevizConfig({ id: 'shot_02b', previz: { style: 'eevee_lit' } }, {});
    assert.strictEqual(cfgRemovedAlias.style, 'clay', 'Removed alias eevee_lit must coerce to clay');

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
    console.log('  [PASS] Blender discovery, forceWin path conversion, strict previz styles & MD5 hashing verified.\n');

    // Test 4: doctor.js optional 3D capabilities (single probe, non-fatal when missing, valid shape when present)
    console.log('Test 4: doctor.checkOptional3DCapabilities...');
    let formaProbeCalls = 0;
    const missingCaps = doctor.checkOptional3DCapabilities({
      silent: true,
      previzModule: { findBlenderBinary: () => null },
      formaModule: {
        findFormaRunner: () => {
          formaProbeCalls++;
          return null;
        }
      }
    });
    assert.strictEqual(missingCaps.blender, null);
    assert.strictEqual(missingCaps.forma, null);
    assert.strictEqual(formaProbeCalls, 1, 'checkOptional3DCapabilities must probe findFormaRunner only once');

    const mockedPresentCaps = doctor.checkOptional3DCapabilities({
      silent: true,
      previzModule: { findBlenderBinary: () => ({ bin: 'blender', version: 'Blender 4.5.17 LTS', isWinExe: false }) },
      formaModule: { findFormaRunner: () => ({ bin: 'forma', prefixArgs: [], version: 'forma 0.4.6', label: 'forma', isFallback: false }) }
    });
    assert.strictEqual(mockedPresentCaps.blender.bin, 'blender');
    assert.strictEqual(mockedPresentCaps.forma.bin, 'forma');

    // Test 5: CLI --help documents new commands & flags
    console.log('\nTest 5: CLI --help documentation for asset3d, previz (lookdev/gpu/still/frames/resume), render --with-previz...');
    const cliPath = path.join(config.PROJECT_DIR, 'videogen');
    const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('./videogen asset3d'), 'CLI --help must document asset3d');
    assert.ok(helpOut.includes('./videogen previz'), 'CLI --help must document previz');
    assert.ok(helpOut.includes('lookdev'), 'CLI --help must document lookdev style');
    assert.ok(helpOut.includes('--still='), 'CLI --help must document --still');
    assert.ok(helpOut.includes('--frames='), 'CLI --help must document --frames');
    assert.ok(helpOut.includes('--resume'), 'CLI --help must document --resume');
    assert.ok(helpOut.includes('--with-previz'), 'CLI --help must document render --with-previz');
    console.log('  [PASS] Doctor optional 3D checks & CLI --help verified.\n');

    // Test 6: Lookdev defaults, GPU/OIDN, environments, samples up to 256, strict backdrop_color & grade validation
    console.log('Test 6: Lookdev config defaults, GPU/OIDN, strict backdrop_color & grade injection guards...');
    const cfgLookdev = previz.resolvePrevizConfig(
      { id: 'shot_ld', duration_seconds: 2, previz: { style: 'lookdev', fps: 12 } },
      {}
    );
    assert.strictEqual(cfgLookdev.style, 'lookdev');
    assert.strictEqual(cfgLookdev.device, 'auto', 'lookdev must default device to auto');
    assert.strictEqual(cfgLookdev.denoise, true, 'lookdev must default denoise to true');
    assert.strictEqual(cfgLookdev.samples, 48, 'lookdev must default samples to 48');
    assert.strictEqual(cfgLookdev.environment, 'dark_lookdev', 'lookdev must default environment to dark_lookdev');
    assert.strictEqual(cfgLookdev.seed, 7);
    assert.strictEqual(cfgLookdev.timeout_ms, 600000);
    assert.strictEqual(cfgLookdev.total_frames, 24);

    // Legacy styles keep cpu + denoise=false + samples=12 + environment=default
    const cfgLegacyClay = previz.resolvePrevizConfig({ id: 'shot_clay', previz: { style: 'clay' } }, {});
    assert.strictEqual(cfgLegacyClay.device, 'cpu');
    assert.strictEqual(cfgLegacyClay.denoise, false);
    assert.strictEqual(cfgLegacyClay.samples, 12);
    assert.strictEqual(cfgLegacyClay.environment, 'default');

    // CLI overrides: --gpu -> cuda, --device overrides --gpu, --no-denoise, samples ceiling 256, timeout bounds
    const cfgGpu = previz.resolvePrevizConfig(
      { id: 'shot_gpu', previz: { style: 'lit', samples: 999, timeout_ms: 99999999 } },
      {},
      { gpu: true, denoise: true }
    );
    assert.strictEqual(cfgGpu.device, 'cuda');
    assert.strictEqual(cfgGpu.denoise, true);
    assert.strictEqual(cfgGpu.samples, 256, 'samples ceiling must clamp at 256');
    assert.strictEqual(cfgGpu.timeout_ms, 3600000, 'timeout_ms ceiling must clamp at 3600000');

    const cfgDeviceOverride = previz.resolvePrevizConfig(
      { id: 'shot_optix', previz: { style: 'lookdev' } },
      {},
      { gpu: true, device: 'optix', denoise: false }
    );
    assert.strictEqual(cfgDeviceOverride.device, 'optix', '--device must override --gpu');
    assert.strictEqual(cfgDeviceOverride.denoise, false);

    // Strict backdrop_color hex validation (zero FFmpeg filter injection)
    assert.strictEqual(previz.validateBackdropColor('#f5f6f8'), '#F5F6F8');
    assert.strictEqual(previz.validateBackdropColor(null), null);
    for (const badColor of ['red', '#FFF', '#12345G', '#F5F6F8:s=1x1,drawtext=text=pwn', '0xFFFFFF', 123456]) {
      assert.throws(() => previz.validateBackdropColor(badColor), /Invalid previz backdrop_color/i, `Must reject invalid backdrop_color: ${badColor}`);
    }

    // Strict grade preset & bounded numeric object validation (zero FFmpeg filter injection)
    assert.strictEqual(previz.normalizeGradeConfig('none'), null);
    const neutralGrade = previz.normalizeGradeConfig('neutral_ink');
    assert.strictEqual(neutralGrade.preset, 'neutral_ink');
    const warmGrade = previz.normalizeGradeConfig('warm_studio');
    assert.strictEqual(warmGrade.preset, 'warm_studio');
    const customGrade = previz.normalizeGradeConfig({ rs: 0.05, bs: -0.02, saturation: 1.08, black_lift: 0.02 });
    assert.strictEqual(customGrade.preset, 'custom');
    assert.strictEqual(customGrade.rs, 0.05);
    assert.strictEqual(customGrade.saturation, 1.08);
    assert.strictEqual(customGrade.black_lift, 0.02);

    for (const badGrade of [
      'eq=contrast=2,drawtext=text=injected',
      'custom_unknown_preset',
      { rs: '0.1;evil' },
      { rs: 5.0 },
      { saturation: -1 },
      { black_lift: 0.9 },
      { filter: 'hue=s=0' }
    ]) {
      assert.throws(() => previz.normalizeGradeConfig(badGrade), /Invalid previz grade/i, `Must reject invalid grade: ${JSON.stringify(badGrade)}`);
    }

    // FFmpeg encode & still post-process arg builders
    const encodeArgsBackdrop = previz.buildPrevizEncodeArgs({
      framesPattern: '/tmp/frames/frame_%04d.png',
      outputMp4: '/tmp/out.mp4',
      fps: 24,
      width: 1280,
      height: 720,
      startNumber: 5,
      backdropColor: '#F5F6F8',
      grade: neutralGrade
    });
    assert.ok(encodeArgsBackdrop.includes('color=c=0xF5F6F8:s=1280x720:r=24'), 'Backdrop lavfi color source must use validated 0xRRGGBB');
    assert.ok(encodeArgsBackdrop.includes('-start_number') && encodeArgsBackdrop.includes('5'), 'Slice startNumber must pass -start_number');
    const fcIdx = encodeArgsBackdrop.indexOf('-filter_complex');
    assert.ok(fcIdx !== -1 && encodeArgsBackdrop[fcIdx + 1].includes('overlay=shortest=1:format=auto'), 'Backdrop composite must overlay RGBA frames');
    assert.ok(encodeArgsBackdrop[fcIdx + 1].includes('colorbalance=') && encodeArgsBackdrop[fcIdx + 1].includes('curves='), 'Grade filters must chain safely');

    const stillArgs = previz.buildStillPostProcessArgs({
      inputPng: '/tmp/frame_0001.png',
      outputPng: '/tmp/shot_still_0.png',
      width: 1280,
      height: 720,
      backdropColor: '#F5F6F8',
      grade: warmGrade
    });
    assert.ok(Array.isArray(stillArgs) && stillArgs.includes('-filter_complex'), 'Still post-process must composite backdrop & grade');
    assert.strictEqual(
      previz.buildStillPostProcessArgs({ inputPng: '/tmp/a.png', outputPng: '/tmp/b.png' }),
      null,
      'Still post-process with no backdrop/grade returns null (direct copy)'
    );

    // Still & frames slice strict validation
    assert.strictEqual(previz.parseStillFrame('0', 24), 0);
    assert.strictEqual(previz.parseStillFrame(99, 24), 23, 'still frame clamps to total_frames - 1');
    assert.throws(() => previz.parseStillFrame('-1', 24), /Invalid --still/i);
    assert.throws(() => previz.parseStillFrame('abc', 24), /Invalid --still/i);

    assert.deepStrictEqual(previz.parseFramesSlice('0:12', 24), { start: 0, end: 12 });
    assert.throws(() => previz.parseFramesSlice('12:12', 24), /Invalid --frames/i);
    assert.throws(() => previz.parseFramesSlice('0:25', 24), /Invalid --frames/i);
    assert.throws(() => previz.parseFramesSlice('-1:5', 24), /Invalid --frames/i);
    assert.throws(
      () => previz.resolvePrevizConfig({ id: 's_both', previz: { duration_seconds: 1, fps: 12 } }, {}, { still: 0, frames: '0:6' }),
      /Cannot combine --still and --frames/i
    );
    console.log('  [PASS] Lookdev defaults, GPU/OIDN, strict backdrop/grade guards, FFmpeg builders & still/frames validation verified.\n');

    // Test 7: computePrevizHash v2 determinism, invalidation on visual fields, immunity to volatile flags & camera/reveal serialization
    console.log('Test 7: computePrevizHash v2 invalidation, volatile-flag immunity & camera track / PBR / reveal serialization...');
    const baseShot = {
      id: 's_ld',
      previz: {
        style: 'lookdev',
        environment: 'dark_lookdev',
        denoise: true,
        samples: 32,
        seed: 7,
        backdrop_color: '#0C0F14',
        grade: 'neutral_ink',
        camera: {
          distance: [[0.0, 4.5, 'power3_out'], [0.5, 3.0, 'power2_in_out'], [1.0, 2.5]],
          elevation_deg: [[0.0, 24, 'ease_in_out'], [1.0, 14]],
          angle_deg: [[0.0, -30, 'linear'], [1.0, 30]],
          lens_mm: [[0.0, 35], [1.0, 50]],
          target: [[0.0, [0, 0, 0.5]], [1.0, [0, 0, 0.8]]]
        },
        assets: [
          {
            name: 'HeroProp',
            path: outGlb,
            material: { base_color: '#20242A', metallic: 0.9, roughness: 0.2 },
            part_materials: { body: 'glass', cap: 'brushed_metal' },
            part_in: [['body', 0.1], ['cap', 0.3]],
            build_z: [[0.0, 0.0, 'power2_out'], [0.8, 1.2]]
          }
        ]
      }
    };

    const hBase = previz.computePrevizHash(baseShot, {}, baseShot.previz.assets);
    // Volatile execution flags MUST NOT change the hash
    const hVolatile = previz.computePrevizHash(baseShot, {}, baseShot.previz.assets, {
      device: 'cpu',
      resume: true,
      force: true,
      timeoutMs: 90000
    });
    assert.strictEqual(hBase, hVolatile, 'Volatile flags (device/resume/force/timeoutMs) must not change MD5 hash');

    // Visual-affecting fields MUST invalidate the hash
    const mutations = [
      { label: 'denoise', patch: { denoise: false } },
      { label: 'environment', patch: { environment: 'studio_light' } },
      { label: 'backdrop_color', patch: { backdrop_color: '#F5F6F8' } },
      { label: 'grade', patch: { grade: 'warm_studio' } },
      { label: 'seed', patch: { seed: 42 } },
      { label: 'camera track', patch: { camera: { ...baseShot.previz.camera, lens_mm: [[0.0, 35], [1.0, 85]] } } }
    ];
    for (const m of mutations) {
      const mutated = { id: 's_ld', previz: { ...baseShot.previz, ...m.patch } };
      const hMut = previz.computePrevizHash(mutated, {}, mutated.previz.assets);
      assert.notStrictEqual(hBase, hMut, `Changing ${m.label} must invalidate computePrevizHash`);
    }

    const assetMutations = [
      { label: 'material', patch: { material: 'polished_chrome' } },
      { label: 'part_materials', patch: { part_materials: { body: 'coated_lens', cap: 'brushed_metal' } } },
      { label: 'part_in', patch: { part_in: [['body', 0.25], ['cap', 0.4]] } },
      { label: 'build_z', patch: { build_z: [[0.0, 0.0], [1.0, 2.0]] } }
    ];
    for (const am of assetMutations) {
      const assetsMut = [{ ...baseShot.previz.assets[0], ...am.patch }];
      const hMut = previz.computePrevizHash(baseShot, {}, assetsMut);
      assert.notStrictEqual(hBase, hMut, `Changing asset.${am.label} must invalidate computePrevizHash`);
    }

    // Verify template_3d_lookdev_16x9.json loads cleanly & resolves valid config for every shot
    const lookdevTemplatePath = path.join(config.PROJECT_DIR, 'examples', 'storyboards', 'template_3d_lookdev_16x9.json');
    const lookdevTemplate = JSON.parse(fs.readFileSync(lookdevTemplatePath, 'utf8'));
    assert.ok(Array.isArray(lookdevTemplate.shots) && lookdevTemplate.shots.length >= 2);
    for (const sh of lookdevTemplate.shots) {
      const resolved = previz.resolvePrevizConfig(sh, lookdevTemplate);
      assert.strictEqual(resolved.style, 'lookdev');
      assert.strictEqual(resolved.denoise, true);
    }
    console.log('  [PASS] computePrevizHash v2 invalidation, volatile-flag immunity & template_3d_lookdev_16x9.json verified.\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== ALL 3D PREVIZ, FORMA ADAPTER & DOCTOR TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] 3D previz & Forma test suite failed:', err);
  process.exit(1);
});

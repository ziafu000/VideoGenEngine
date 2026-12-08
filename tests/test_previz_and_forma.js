const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const config = require('../engine/config');
const forma = require('../engine/forma');
const previz = require('../engine/previz');
const board = require('../engine/board');
const doctor = require('../engine/doctor');

console.log('=== RUNNING 3D PREVIZ, FORMA ADAPTER, BOARD A/B & DOCTOR TEST SUITE ===\n');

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
  const boardTestProject = `test_board_previz_${process.pid}_${Date.now()}`;
  const boardSeriesId = `test_series_previz_${process.pid}_${Date.now()}`;
  const boardRenderDir = path.join(config.RENDERS_DIR, boardTestProject);
  const boardSeriesDir = path.join(config.RENDERS_DIR, boardSeriesId);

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

    // Test 4: Director's Board 3D Previz display, series_id lookup, VIDEO fallback & Final/Previz A/B toggle
    console.log('Test 4: board.js 3D previz display, series_id priority lookup, VIDEO fallback & A/B toggle...');
    const previzDir = path.join(boardRenderDir, 'previz');
    fs.mkdirSync(previzDir, { recursive: true });

    // shot_01: previz only (no final render yet)
    fs.writeFileSync(path.join(previzDir, 'shot_01_previz.mp4'), Buffer.alloc(512, 0x01));

    // shot_02: BOTH final render (.mp4) AND previz (.mp4) -> must render A/B toggle
    fs.writeFileSync(path.join(previzDir, 'shot_02_previz.mp4'), Buffer.alloc(512, 0x02));
    fs.writeFileSync(path.join(boardRenderDir, 'shot_02.mp4'), Buffer.alloc(512, 0x03));

    // Also test series_id differing from project_name (matches engine/previz.js & engine/flow.js folder layout)
    const seriesPrevizDir = path.join(boardSeriesDir, 'previz');
    fs.mkdirSync(seriesPrevizDir, { recursive: true });
    fs.writeFileSync(path.join(seriesPrevizDir, 'shot_series_previz.mp4'), Buffer.alloc(512, 0x04));

    const foundPreviz1 = board.findPrevizFile(boardTestProject, boardTestProject, 'shot_01');
    assert.ok(foundPreviz1, 'findPrevizFile must locate shot_01_previz.mp4');
    assert.strictEqual(foundPreviz1.relPath, `renders/${boardTestProject}/previz/shot_01_previz.mp4`);

    const foundSeriesPreviz = board.findPrevizFile(boardTestProject, boardTestProject, 'shot_series', [boardSeriesId]);
    assert.ok(foundSeriesPreviz, 'findPrevizFile must locate previz under series_id even when project_name differs');
    assert.strictEqual(foundSeriesPreviz.relPath, `renders/${boardSeriesId}/previz/shot_series_previz.mp4`);

    const boardOut = path.join(tmpDir, 'previz_board.html');
    board.generateBoard({
      project_name: boardTestProject,
      series_id: boardSeriesId,
      title: 'Previz Board Unit Test',
      shots: [
        { id: 'shot_01', duration: 2, flow_prompt: 'Previz only shot' },
        { id: 'shot_02', duration: 2, flow_prompt: 'Final + Previz A/B shot' },
        { id: 'shot_series', duration: 2, flow_prompt: 'Series ID previz shot' },
        { id: 'shot_03', duration: 2, flow_prompt: 'Queued shot' }
      ]
    }, { out: boardOut });

    const html = fs.readFileSync(boardOut, 'utf8');
    assert.ok(html.includes('3D PREVIZ'), 'Previz-only shot must display 3D PREVIZ badge');
    assert.ok(html.includes(`renders/${boardTestProject}/previz/shot_01_previz.mp4`), 'Board must embed previz <video> src');
    assert.ok(html.includes(`renders/${boardSeriesId}/previz/shot_series_previz.mp4`), 'Board must resolve series_id previz <video> src');
    assert.ok(html.includes('previz-ab-toggle'), 'Shot with both Final & Previz must render A/B toggle');
    assert.ok(html.includes('#4 QUEUED'), 'Shot without final or previz must still show QUEUED');

    // Execute the generated board's inline <script> blocks in a Node vm sandbox to verify runtime behavior
    const inlineScripts = [];
    const scriptRegex = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi;
    let scriptMatch;
    while ((scriptMatch = scriptRegex.exec(html)) !== null) {
      const body = scriptMatch[1].trim();
      if (body) inlineScripts.push(body);
    }
    assert.ok(inlineScripts.length >= 2, 'Generated board must contain head and body inline scripts');

    const errorListeners = [];
    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add(...cls) { cls.forEach(c => set.add(c)); },
        remove(...cls) { cls.forEach(c => set.delete(c)); },
        contains(c) { return set.has(c); },
        toggle(c, force) {
          const shouldAdd = force === undefined ? !set.has(c) : Boolean(force);
          if (shouldAdd) set.add(c);
          else set.delete(c);
          return shouldAdd;
        }
      };
    };
    const makeCard = (shotId) => {
      const attrs = { 'data-shot-id': shotId, 'data-rendered': 'false' };
      const mediaBox = { innerHTML: '' };
      return {
        mediaBox,
        getAttribute(k) { return attrs[k] ?? null; },
        setAttribute(k, v) { attrs[k] = String(v); },
        querySelector(sel) { return sel === '.media-preview-box' ? mediaBox : null; }
      };
    };

    const cardShot01 = makeCard('shot_01');
    const cardShot03 = makeCard('shot_03');
    const pendingCards = [cardShot01, cardShot03];

    class MockImage {
      set src(val) {
        this._src = val;
        queueMicrotask(() => {
          if (val.includes('shot_01.png') || val.includes('shot_03.png')) {
            if (typeof this.onload === 'function') this.onload();
          } else if (typeof this.onerror === 'function') {
            this.onerror();
          }
        });
      }
      get src() { return this._src; }
    }

    const sandbox = {
      window: {
        location: { pathname: '/project/.lavish/previz_board.html' },
        addEventListener(type, fn) {
          if (type === 'error') errorListeners.push(fn);
        }
      },
      document: {
        title: '',
        body: { appendChild() {} },
        createElement() { return { id: '', className: '', innerHTML: '' }; },
        getElementById() { return null; },
        addEventListener() {},
        querySelector() { return null; },
        querySelectorAll(sel) {
          if (sel === '.shot-card[data-rendered="false"]') return pendingCards;
          return [];
        }
      },
      Image: MockImage,
      setInterval() { return 1; },
      clearInterval() {},
      setTimeout,
      clearTimeout,
      console
    };
    vm.createContext(sandbox);
    for (const code of inlineScripts) {
      vm.runInContext(code, sandbox);
    }

    // Behavioral check 1: every registered error fallback listener rewrites /.lavish/renders/ -> /renders/ and reloads VIDEO elements
    assert.ok(errorListeners.length >= 2, 'Both head and body media fallback listeners must be registered');
    for (const listener of errorListeners) {
      const videoTarget = {
        tagName: 'VIDEO',
        src: `file:///repo/.lavish/renders/${boardTestProject}/previz/shot_01_previz.mp4`,
        currentSrc: `file:///repo/.lavish/renders/${boardTestProject}/previz/shot_01_previz.mp4`,
        dataset: {},
        loadCalls: 0,
        load() { this.loadCalls++; }
      };
      listener({ target: videoTarget });
      assert.strictEqual(
        videoTarget.src,
        `file:///repo/renders/${boardTestProject}/previz/shot_01_previz.mp4`,
        'VIDEO error fallback must rewrite /.lavish/renders/ to /renders/'
      );
      assert.strictEqual(videoTarget.loadCalls, 1, 'VIDEO error fallback must call video.load() after rewriting src');
      assert.strictEqual(videoTarget.dataset.triedFallback, 'true');

      const imgTarget = {
        tagName: 'IMG',
        src: `file:///repo/.lavish/renders/${boardTestProject}/shot_02.png`,
        currentSrc: `file:///repo/.lavish/renders/${boardTestProject}/shot_02.png`,
        dataset: {}
      };
      listener({ target: imgTarget });
      assert.strictEqual(imgTarget.src, `file:///repo/renders/${boardTestProject}/shot_02.png`);
    }

    // Behavioral check 2: pollPendingShots preserves .media-previz-el & .previz-ab-toggle when final render lands on a previz shot
    await sandbox.pollPendingShots();
    assert.strictEqual(cardShot01.getAttribute('data-rendered'), 'true');
    assert.ok(
      cardShot01.mediaBox.innerHTML.includes(`../renders/${boardTestProject}/previz/shot_01_previz.mp4`),
      'pollPendingShots must preserve previz <video> src when final render lands'
    );
    assert.ok(cardShot01.mediaBox.innerHTML.includes('media-previz-el'), 'pollPendingShots must keep .media-previz-el');
    assert.ok(cardShot01.mediaBox.innerHTML.includes('previz-ab-toggle'), 'pollPendingShots must render .previz-ab-toggle');
    assert.ok(cardShot01.mediaBox.innerHTML.includes('media-final-el'), 'pollPendingShots must render the new final <img>');
    assert.strictEqual(cardShot03.getAttribute('data-rendered'), 'true');
    assert.strictEqual(cardShot03.mediaBox.innerHTML.includes('previz-ab-toggle'), false, 'Shot without previz must not render A/B toggle');

    // Behavioral check 3: switchShotMediaView toggles visibility & pauses active VIDEO when switching Final <-> 3D Previz
    let finalPaused = 0;
    let previzPaused = 0;
    const mockFinalEl = { tagName: 'VIDEO', paused: false, pause() { finalPaused++; this.paused = true; }, classList: makeClassList([]) };
    const mockPrevizEl = { tagName: 'VIDEO', paused: false, pause() { previzPaused++; this.paused = true; }, classList: makeClassList(['hidden']) };
    const mockFinalBtn = { classList: makeClassList(['bg-amber-500', 'text-[#1c1917]']) };
    const mockPrevizBtn = { classList: makeClassList(['text-cyan-300']) };
    const mockToggleBox = {
      querySelector(sel) {
        if (sel === '.media-final-el') return mockFinalEl;
        if (sel === '.media-previz-el') return mockPrevizEl;
        if (sel === '.ab-btn-final') return mockFinalBtn;
        if (sel === '.ab-btn-previz') return mockPrevizBtn;
        return null;
      }
    };
    const mockBtn = { closest(sel) { return sel === '.media-preview-box' ? mockToggleBox : null; } };
    sandbox.switchShotMediaView(mockBtn, 'previz');
    assert.strictEqual(mockFinalEl.classList.contains('hidden'), true);
    assert.strictEqual(mockPrevizEl.classList.contains('hidden'), false);
    assert.strictEqual(finalPaused, 1);
    mockPrevizEl.paused = false;
    sandbox.switchShotMediaView(mockBtn, 'final');
    assert.strictEqual(mockFinalEl.classList.contains('hidden'), false);
    assert.strictEqual(mockPrevizEl.classList.contains('hidden'), true);
    assert.strictEqual(previzPaused, 1);

    console.log('  [PASS] Director\'s Board 3D previz badge, series_id lookup, VIDEO fallback & A/B toggle runtime behavior verified.\n');

    // Test 5: doctor.js optional 3D capabilities (single probe, non-fatal when missing, valid shape when present)
    console.log('Test 5: doctor.checkOptional3DCapabilities...');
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
    if (fs.existsSync(boardSeriesDir)) {
      fs.rmSync(boardSeriesDir, { recursive: true, force: true });
    }
  }

  console.log('=== ALL 3D PREVIZ, FORMA ADAPTER, BOARD A/B & DOCTOR TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] 3D previz & Forma test suite failed:', err);
  process.exit(1);
});

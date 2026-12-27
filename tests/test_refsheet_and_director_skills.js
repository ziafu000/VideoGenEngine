'use strict';

/**
 * PR-8 Verification Suite:
 *   1. 0-Dependency FFmpeg Multi-Reference Contact Sheet Builder (`engine/refsheet.js` & `./videogen refsheet`)
 *      - 2, 3, 4, 5, and 9 synthetic FFmpeg PNGs -> 16:9 (1920x1080) & 9:16 (1080x1920)
 *      - Positional args, --images CSV, --labels (including empty interior slots), --aspect, --out, default --out, --json & human output
 *      - Transparent RGBA PNG alpha-flattening onto opaque #808080 neutral gray (verified by RGB pixel sampling)
 *      - Workspace-relative POSIX output/source paths inside workspace + home-path masking outside workspace
 *   2. Fail-closed error handling (<2, >9, missing file, directory input, invalid --aspect, unsafe path traversal, unknown flag)
 *   3. Strict validation & real runtime preflight (`planStoryboard` + `gemini.validateRequest`) of `examples/storyboards/template_anime_fight_16x9.json`
 *   4. Structural skill frontmatter, relative markdown link resolution, `doctor.runSecurityChecks()` Zero-Leak audit, and AGENTS.md §0 <= 1,200 token budget
 *   5. 0 npm runtime deps & npm pack --dry-run --json inclusion/exclusion checks
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const capabilities = require('../engine/capabilities');
const refsheet = require('../engine/refsheet');
const plan = require('../engine/plan');
const geminiProvider = require('../engine/providers/gemini');
const doctor = require('../engine/doctor');

const REPO_DIR = config.PACKAGE_DIR;
const VIDEOGEN_BIN = path.join(REPO_DIR, 'videogen');

console.log('=== RUNNING PR-8 REFSHEET, DIRECTOR SKILLS & ANIME TEMPLATE TEST SUITE ===\n');

function runCli(args, { cwd = REPO_DIR, env = {} } = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...env }
  });
}

function createSyntheticPng(outPath, { color = '#336699', size = '320x240' } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${size}:d=1`,
    '-frames:v', '1',
    outPath
  ], { stdio: 'ignore' });
}

function createTransparentRgbaPng(outPath, { width = 200, height = 200 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const splitX = Math.floor(width / 2);
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi',
    '-i', `color=c=#FF0000:s=${width}x${height}:d=1,format=rgba,geq=r='if(lt(X,${splitX}),0,255)':g='0':b='0':a='if(lt(X,${splitX}),0,255)'`,
    '-frames:v', '1',
    '-c:v', 'png',
    outPath
  ], { stdio: 'ignore' });
}

function decodeRgb24Buffer(imagePath) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error',
    '-i', imagePath,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-'
  ], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
}

function sampleRgb(buf, width, x, y) {
  const offset = (y * width + x) * 3;
  return [buf[offset], buf[offset + 1], buf[offset + 2]];
}

function ffprobeDims(imagePath) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    imagePath
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const parsed = JSON.parse(raw);
  const stream = parsed.streams && parsed.streams[0];
  assert.ok(stream, `ffprobe returned no video stream for ${imagePath}`);
  return { width: Number(stream.width), height: Number(stream.height) };
}

function parseYamlFrontmatter(mdText, relFile) {
  const match = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, `${relFile} must start with YAML frontmatter delimited by ---`);
  const fields = {};
  const lines = match[1].split(/\r?\n/);
  let currentKey = null;
  for (const line of lines) {
    const keyMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      const val = keyMatch[2].trim();
      fields[currentKey] = val === '|' || val === '>' ? '' : val.replace(/^['"]|['"]$/g, '');
    } else if (currentKey && /^\s+/.test(line)) {
      fields[currentKey] = (fields[currentKey] ? `${fields[currentKey]} ` : '') + line.trim();
    }
  }
  assert.ok(fields.name, `${relFile} frontmatter must define "name"`);
  assert.ok(fields.description, `${relFile} frontmatter must define "description"`);
  return { name: fields.name, description: fields.description };
}

function extractRelativeMarkdownLinks(mdText) {
  const links = [];
  const regex = /\[[^\]]+\]\(([^)\s]+)\)/g;
  let m;
  while ((m = regex.exec(mdText)) !== null) {
    const rawTarget = m[1].trim();
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
    const cleanTarget = rawTarget.split('#')[0];
    if (cleanTarget) links.push(cleanTarget);
  }
  return links;
}

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-pr8-refsheet-'));

  try {
    // =========================================================================
    // Test 1: Synthetic PNGs (2, 3, 4, 5, 9) across 16:9 & 9:16, paths, labels & RGBA
    // =========================================================================
    console.log('Test 1: ./videogen refsheet grids, path contracts, interior empty labels & RGBA flattening...');
    const imgColors = [
      { color: '#1E3A5F', size: '300x400', name: 'kurohane.png' },
      { color: '#8C4A1C', size: '400x200', name: 'tetsuro.png' },
      { color: '#2E6B4E', size: '320x320', name: 'rain_bridge.png' },
      { color: '#6E2B4C', size: '480x270', name: 'lantern_courtyard.png' },
      { color: '#3B4252', size: '240x360', name: 'courier_blade.png' },
      { color: '#B48EAD', size: '360x240', name: 'obsidian_gauntlet.png' },
      { color: '#A3BE8C', size: '320x180', name: 'archway.png' },
      { color: '#EBCB8B', size: '180x320', name: 'lantern_chain.png' },
      { color: '#BF616A', size: '256x256', name: 'storm_sky.png' }
    ];
    const imgs = imgColors.map((spec) => {
      const p = path.join(tmpRoot, 'inputs', spec.name);
      createSyntheticPng(p, spec);
      return p;
    });

    const expectedCases = [
      { count: 2, aspect: '16:9', w: 1920, h: 1080, rows: 1, cols: 2, positions: ['left', 'right'], useImagesFlag: false },
      { count: 3, aspect: '16:9', w: 1920, h: 1080, rows: 1, cols: 3, positions: ['left', 'center', 'right'], useImagesFlag: true },
      { count: 4, aspect: '16:9', w: 1920, h: 1080, rows: 2, cols: 2, positions: ['top-left', 'top-right', 'bottom-left', 'bottom-right'], useImagesFlag: false },
      { count: 5, aspect: '16:9', w: 1920, h: 1080, rows: 2, cols: 3, positions: ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center'], useImagesFlag: true },
      { count: 9, aspect: '16:9', w: 1920, h: 1080, rows: 3, cols: 3, positions: ['top-left', 'top-center', 'top-right', 'middle-left', 'center', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'], useImagesFlag: false },
      { count: 2, aspect: '9:16', w: 1080, h: 1920, rows: 2, cols: 1, positions: ['top', 'bottom'], useImagesFlag: false },
      { count: 3, aspect: '9:16', w: 1080, h: 1920, rows: 3, cols: 1, positions: ['top', 'middle', 'bottom'], useImagesFlag: true },
      { count: 4, aspect: '9:16', w: 1080, h: 1920, rows: 2, cols: 2, positions: ['top-left', 'top-right', 'bottom-left', 'bottom-right'], useImagesFlag: false },
      { count: 5, aspect: '9:16', w: 1080, h: 1920, rows: 3, cols: 2, positions: ['top-left', 'top-right', 'middle-left', 'middle-right', 'bottom-left'], useImagesFlag: true },
      { count: 9, aspect: '9:16', w: 1080, h: 1920, rows: 3, cols: 3, positions: ['top-left', 'top-center', 'top-right', 'middle-left', 'center', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'], useImagesFlag: false }
    ];

    for (const tc of expectedCases) {
      const subset = imgs.slice(0, tc.count);
      const labels = subset.map((_, idx) => `SlotLabel_${idx + 1}`);
      const outPath = path.join(tmpRoot, 'out', `sheet_${tc.count}_${tc.aspect.replace(':', 'x')}.png`);
      const cliArgs = ['refsheet'];
      if (tc.useImagesFlag) {
        cliArgs.push('--images', subset.join(','));
      } else {
        cliArgs.push(...subset);
      }
      cliArgs.push('--labels', labels.join(','), '--aspect', tc.aspect, '--out', outPath, '--json');

      const res = runCli(cliArgs);
      assert.strictEqual(res.status, 0, `refsheet (${tc.count} imgs, ${tc.aspect}) must exit 0:\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      assert.strictEqual(res.stdout.trim().split('\n').length, 1, 'refsheet --json must emit compact single-line JSON');

      const json = JSON.parse(res.stdout);
      assert.strictEqual(json.ok, true);
      assert.strictEqual(json.code, 'REFSHEET_OK');
      assert.strictEqual(json.aspect, tc.aspect);
      assert.strictEqual(json.width, tc.w);
      assert.strictEqual(json.height, tc.h);
      assert.deepStrictEqual(json.grid, { rows: tc.rows, cols: tc.cols });
      assert.ok(fs.existsSync(outPath), `Output PNG must exist at ${outPath}`);

      const dims = ffprobeDims(outPath);
      assert.deepStrictEqual(dims, { width: tc.w, height: tc.h }, `ffprobe dims mismatch for ${tc.count} imgs (${tc.aspect})`);

      assert.strictEqual(json.slots.length, tc.count);
      for (let i = 0; i < tc.count; i++) {
        const slot = json.slots[i];
        assert.strictEqual(slot.index, i + 1);
        assert.strictEqual(slot.row, Math.floor(i / tc.cols));
        assert.strictEqual(slot.col, i % tc.cols);
        assert.strictEqual(slot.position_label, tc.positions[i]);
        assert.strictEqual(slot.label, labels[i]);
        assert.strictEqual(slot.x, slot.col * (tc.w / tc.cols));
        assert.strictEqual(slot.y, slot.row * (tc.h / tc.rows));
        assert.strictEqual(slot.width, tc.w / tc.cols);
        assert.strictEqual(slot.height, tc.h / tc.rows);
        assert.ok(typeof slot.source_path === 'string' && slot.source_path.length > 0);
        assert.ok(
          json.prompt_binding_snippet.includes(`${tc.positions[i]} = ${labels[i]}`),
          `prompt_binding_snippet missing "${tc.positions[i]} = ${labels[i]}"`
        );
      }
      assert.ok(
        json.prompt_binding_snippet.includes('do NOT render any grid, panel borders, or split-screen layout'),
        'prompt_binding_snippet must include anti-grid guardrail'
      );
    }

    // In-workspace relative POSIX output_path & slots[].source_path (directly usable via path.resolve(cwd, p))
    const isoWs = path.join(tmpRoot, 'iso_refsheet_ws');
    const wsImgA = path.join(isoWs, 'assets', 'refs', 'kurohane.png');
    const wsImgB = path.join(isoWs, 'assets', 'refs', 'tetsuro.png');
    createSyntheticPng(wsImgA, { color: '#1E3A5F', size: '300x400' });
    createSyntheticPng(wsImgB, { color: '#8C4A1C', size: '400x200' });

    const defaultOutRes = runCli(['refsheet', 'assets/refs/kurohane.png', 'assets/refs/tetsuro.png', '--json'], { cwd: isoWs });
    assert.strictEqual(defaultOutRes.status, 0, `default --out refsheet failed: ${defaultOutRes.stderr}`);
    const defaultOutJson = JSON.parse(defaultOutRes.stdout);
    assert.strictEqual(defaultOutJson.ok, true);
    assert.strictEqual(defaultOutJson.aspect, '16:9');
    assert.match(defaultOutJson.output_path, /^renders\/refsheets\/refsheet_[a-f0-9]{12}\.png$/);
    assert.strictEqual(defaultOutJson.slots[0].source_path, 'assets/refs/kurohane.png');
    assert.strictEqual(defaultOutJson.slots[1].source_path, 'assets/refs/tetsuro.png');
    assert.strictEqual(defaultOutJson.slots[0].label, 'kurohane');
    const resolvedDefaultOut = path.resolve(isoWs, defaultOutJson.output_path);
    assert.ok(fs.existsSync(resolvedDefaultOut), 'workspace-relative output_path must resolve directly to created PNG');
    assert.deepStrictEqual(ffprobeDims(resolvedDefaultOut), { width: 1920, height: 1080 });

    // Out-of-workspace path handling & home-directory masking contract
    const extInputRes = runCli(['refsheet', imgs[0], imgs[1], '--json'], { cwd: isoWs });
    assert.strictEqual(extInputRes.status, 0, `out-of-workspace input refsheet failed: ${extInputRes.stderr}`);
    const extInputJson = JSON.parse(extInputRes.stdout);
    assert.match(extInputJson.output_path, /^renders\/refsheets\/refsheet_[a-f0-9]{12}\.png$/);
    assert.strictEqual(extInputJson.slots[0].source_path, capabilities.maskPathValue(imgs[0]));
    assert.ok(!extInputJson.slots[0].source_path.startsWith('..'), 'out-of-workspace source_path must not emit relative .. traversal');

    const homeMaskErrRes = runCli(['refsheet', '/home/alice/refs/a.png', imgs[1], '--json'], { cwd: isoWs });
    assert.notStrictEqual(homeMaskErrRes.status, 0);
    assert.ok(!homeMaskErrRes.stdout.includes('/home/alice/'), 'error output must mask /home/<user>/ username');
    assert.ok(homeMaskErrRes.stdout.includes('/home/<user>/refs/a.png'), 'error output must preserve masked /home/<user>/ path');

    assert.strictEqual(
      refsheet.formatDisplayPath('/home/alice/project/renders/refsheets/sheet.png', '/home/alice/project'),
      'renders/refsheets/sheet.png',
      'in-workspace home path must emit workspace-relative POSIX path without username'
    );
    assert.strictEqual(
      refsheet.formatDisplayPath('/home/alice/external/plate.png', '/tmp/other_workspace'),
      '/home/<user>/external/plate.png',
      'out-of-workspace /home/<user> path must be masked'
    );
    assert.strictEqual(
      refsheet.formatDisplayPath('/Users/bob/external/plate.png', '/tmp/other_workspace'),
      '/Users/<user>/external/plate.png',
      'out-of-workspace /Users/<user> path must be masked'
    );

    // Interior empty --labels CSV & array slots preserve positional alignment without shifting
    const sparseOut = path.join(tmpRoot, 'out', 'sparse_labels.png');
    const sparseCliRes = runCli(['refsheet', imgs[0], imgs[1], imgs[2], '--labels', 'Hero,,Hall', '--out', sparseOut, '--json']);
    assert.strictEqual(sparseCliRes.status, 0, `sparse --labels refsheet failed: ${sparseCliRes.stderr}`);
    const sparseJson = JSON.parse(sparseCliRes.stdout);
    assert.strictEqual(sparseJson.slots[0].label, 'Hero');
    assert.strictEqual(sparseJson.slots[1].label, 'tetsuro', 'blank interior CSV label must fall back to slot 2 filename stem');
    assert.strictEqual(sparseJson.slots[2].label, 'Hall', 'label after blank interior slot must stay on slot 3');
    assert.ok(
      sparseJson.prompt_binding_snippet.includes('left = Hero; center = tetsuro; right = Hall'),
      `unexpected snippet for sparse CSV labels: ${sparseJson.prompt_binding_snippet}`
    );

    const sparseArrRes = refsheet.buildRefsheet({
      images: [imgs[0], imgs[1], imgs[2]],
      labels: ['', 'Rival', ''],
      out: path.join(tmpRoot, 'out', 'sparse_array.png'),
      workspaceDir: tmpRoot
    });
    assert.strictEqual(sparseArrRes.slots[0].label, 'kurohane');
    assert.strictEqual(sparseArrRes.slots[1].label, 'Rival');
    assert.strictEqual(sparseArrRes.slots[2].label, 'rain bridge');

    // Transparent RGBA PNG cutout composites onto opaque #808080 neutral gray (never black)
    const rgbaInput = path.join(tmpRoot, 'inputs', 'transparent_cutout.png');
    createTransparentRgbaPng(rgbaInput, { width: 200, height: 200 });
    const rgbaSheetOut = path.join(tmpRoot, 'out', 'rgba_sheet.png');
    const rgbaRes = runCli(['refsheet', rgbaInput, imgs[1], '--aspect', '16:9', '--out', rgbaSheetOut, '--json']);
    assert.strictEqual(rgbaRes.status, 0, `RGBA refsheet failed: ${rgbaRes.stderr}`);
    assert.deepStrictEqual(ffprobeDims(rgbaSheetOut), { width: 1920, height: 1080 });
    const rgbBuf = decodeRgb24Buffer(rgbaSheetOut);
    assert.strictEqual(rgbBuf.length, 1920 * 1080 * 3);
    // Slot 0 is 960x1080; 200x200 scales to 960x960 centered at y=60..1019.
    // Left half (x=0..479, y=60..1019) was transparent rgba(0,0,0,0) -> must flatten to #808080 (128,128,128).
    assert.deepStrictEqual(sampleRgb(rgbBuf, 1920, 200, 540), [128, 128, 128], 'transparent RGBA region must composite to #808080 gray, not black');
    // Right half (x=480..959, y=60..1019) was opaque #FF0000 -> must remain red (255,0,0).
    assert.deepStrictEqual(sampleRgb(rgbBuf, 1920, 700, 540), [255, 0, 0], 'opaque foreground region must preserve RGB color');
    // Top letterbox margin (x=200, y=10) -> must be #808080 (128,128,128).
    assert.deepStrictEqual(sampleRgb(rgbBuf, 1920, 200, 10), [128, 128, 128], 'letterbox margin must be #808080 gray');

    const humanRes = runCli(['refsheet', imgs[0], imgs[1], '--labels', 'Hero,Rival', '--out', path.join(tmpRoot, 'out', 'human.png')]);
    assert.strictEqual(humanRes.status, 0, `human refsheet failed: ${humanRes.stderr}`);
    assert.ok(humanRes.stdout.includes('1920x1080') && humanRes.stdout.includes('Prompt binding:'));

    const helpRes = runCli(['--help']);
    assert.strictEqual(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('./videogen refsheet'), '--help must document ./videogen refsheet');
    console.log('  [PASS] All 10 grids, workspace-relative/masked paths, sparse labels, RGBA #808080 flattening & CLI verified.\n');

    // =========================================================================
    // Test 2: Fail-closed error handling & path safety
    // =========================================================================
    console.log('Test 2: ./videogen refsheet fail-closed error handling & path traversal guards...');
    const zeroImgs = runCli(['refsheet', '--json']);
    assert.notStrictEqual(zeroImgs.status, 0);
    assert.strictEqual(JSON.parse(zeroImgs.stdout).code, 'REFSHEET_INVALID_COUNT');

    const oneImg = runCli(['refsheet', imgs[0], '--json']);
    assert.notStrictEqual(oneImg.status, 0);
    assert.strictEqual(JSON.parse(oneImg.stdout).code, 'REFSHEET_INVALID_COUNT');

    const tenImgs = runCli(['refsheet', ...imgs, imgs[0], '--json']);
    assert.notStrictEqual(tenImgs.status, 0);
    assert.strictEqual(JSON.parse(tenImgs.stdout).code, 'REFSHEET_INVALID_COUNT');

    const missingFile = runCli(['refsheet', imgs[0], path.join(tmpRoot, 'does_not_exist.png'), '--json']);
    assert.notStrictEqual(missingFile.status, 0);
    assert.strictEqual(JSON.parse(missingFile.stdout).code, 'REFSHEET_INPUT_NOT_FOUND');

    const dirInput = runCli(['refsheet', imgs[0], tmpRoot, '--json']);
    assert.notStrictEqual(dirInput.status, 0);
    assert.strictEqual(JSON.parse(dirInput.stdout).code, 'REFSHEET_INVALID_INPUT');

    const badAspect = runCli(['refsheet', imgs[0], imgs[1], '--aspect', '4:3', '--json']);
    assert.notStrictEqual(badAspect.status, 0);
    assert.strictEqual(JSON.parse(badAspect.stdout).code, 'REFSHEET_INVALID_ASPECT');

    const unsafeOut = runCli(['refsheet', imgs[0], imgs[1], '--out', '../escape.png', '--json']);
    assert.notStrictEqual(unsafeOut.status, 0);
    assert.strictEqual(JSON.parse(unsafeOut.stdout).code, 'REFSHEET_UNSAFE_PATH');

    const unsafeInput = runCli(['refsheet', '../escape.png', imgs[1], '--json']);
    assert.notStrictEqual(unsafeInput.status, 0);
    assert.strictEqual(JSON.parse(unsafeInput.stdout).code, 'REFSHEET_UNSAFE_PATH');

    const unknownFlag = runCli(['refsheet', imgs[0], imgs[1], '--bogus-flag']);
    assert.notStrictEqual(unknownFlag.status, 0);
    assert.match(unknownFlag.stderr, /Unknown flag/i);
    console.log('  [PASS] All fail-closed error codes and path safety guards verified.\n');

    // =========================================================================
    // Test 3: Strict validation & runtime preflight of template_anime_fight_16x9.json
    // =========================================================================
    console.log('Test 3: Strict validate, planStoryboard & gemini.validateRequest on template_anime_fight_16x9.json...');
    const animeSbRel = 'examples/storyboards/template_anime_fight_16x9.json';
    const animeSbAbs = path.join(REPO_DIR, animeSbRel);
    assert.ok(fs.existsSync(animeSbAbs), `${animeSbRel} must exist`);

    const valRes = runCli(['validate', animeSbRel, '--json']);
    assert.strictEqual(valRes.status, 0, `Strict validate on ${animeSbRel} must exit 0:\nstdout=${valRes.stdout}\nstderr=${valRes.stderr}`);
    const valJson = JSON.parse(valRes.stdout);
    assert.strictEqual(valJson.ok, true);
    assert.strictEqual(valJson.valid, true);
    assert.strictEqual(valJson.errors.length, 0, `Expected 0 errors, got: ${JSON.stringify(valJson.errors)}`);
    assert.strictEqual(valJson.warnings.length, 0, `Expected 0 warnings, got: ${JSON.stringify(valJson.warnings)}`);

    const animeSb = JSON.parse(fs.readFileSync(animeSbAbs, 'utf8'));
    assert.strictEqual(animeSb.version, '2.0');
    assert.strictEqual(animeSb.visuals.provider, 'gemini');
    assert.strictEqual(animeSb.geometry.aspect_ratio, '16:9');
    assert.strictEqual(animeSb.geometry.resolution, '1080p');
    assert.strictEqual(animeSb.mode, 'cinema_silent');
    assert.strictEqual(animeSb.tts, false);
    assert.strictEqual(animeSb.audio_mix.bgm_volume, 0);
    assert.strictEqual(animeSb.distribution.mode, 'stage_only');
    assert.ok(!animeSb.characters || animeSb.characters.length === 0, 'headless gemini template must not require unsupported character_sheet creation');
    assert.ok(Array.isArray(animeSb.shots) && animeSb.shots.length >= 4, 'template_anime_fight_16x9.json must contain >= 4 chained shots');

    // Exercise real runtime preflight consumer: planStoryboard
    const planRes = await plan.planStoryboard(animeSbAbs, {
      projectDir: REPO_DIR,
      stageOnly: true,
      env: { ...process.env, GEMINI_API_KEY: 'example-preflight-key' }
    });
    assert.strictEqual(planRes.ok, true, `planStoryboard must succeed: ${JSON.stringify(planRes)}`);
    assert.strictEqual(planRes.readiness, 'ready', `planStoryboard must report ready: ${JSON.stringify(planRes.requirements)}`);
    assert.strictEqual(planRes.validation.ok, true);
    assert.strictEqual(planRes.validation.error_count, 0);
    assert.strictEqual(planRes.validation.warning_count, 0);
    assert.deepStrictEqual(planRes.summary.visual_providers, ['gemini']);
    assert.strictEqual(planRes.summary.requires_cdp_render, false);
    assert.strictEqual(planRes.summary.requires_cdp_publish, false);

    // Exercise real Gemini provider contract validator on every shot
    for (const shot of animeSb.shots) {
      assert.strictEqual(
        geminiProvider.validateRequest({
          apiKey: 'example-preflight-key',
          modality: 'video',
          shot,
          ratio: animeSb.geometry.aspect_ratio,
          resolution: animeSb.geometry.resolution,
          ingredients: shot.ingredients
        }),
        true,
        `geminiProvider.validateRequest must pass for ${shot.id}`
      );
    }
    console.log('  [PASS] template_anime_fight_16x9.json passes strict validate, planStoryboard & gemini.validateRequest.\n');

    // =========================================================================
    // Test 4: Skill frontmatter, relative link resolution, Zero-Leak & AGENTS.md §0 budget
    // =========================================================================
    console.log('Test 4: Skill frontmatter, relative link integrity, doctor Zero-Leak & AGENTS.md §0 token budget...');
    const skillSpecs = [
      { file: 'skills/film-director.md', expectedName: 'film-director' },
      { file: 'skills/action-anime-director.md', expectedName: 'action-anime-director' },
      { file: 'skills/visual-assets-refsheet.md', expectedName: 'visual-assets-refsheet' },
      { file: 'skills/omni-video-prompts.md', expectedName: 'omni-video-prompts' },
      { file: 'skills/agent-onboarding.md', expectedName: 'agent-onboarding' }
    ];

    for (const spec of skillSpecs) {
      const abs = path.join(REPO_DIR, spec.file);
      assert.ok(fs.existsSync(abs), `${spec.file} must exist`);
      const text = fs.readFileSync(abs, 'utf8');
      const fm = parseYamlFrontmatter(text, spec.file);
      assert.strictEqual(fm.name, spec.expectedName, `${spec.file} frontmatter name mismatch`);
      assert.ok(fm.description.length >= 20, `${spec.file} frontmatter description must be non-empty`);

      const relLinks = extractRelativeMarkdownLinks(text);
      for (const linkTarget of relLinks) {
        const resolvedLink = path.resolve(path.dirname(abs), linkTarget);
        assert.ok(
          fs.existsSync(resolvedLink) && fs.statSync(resolvedLink).isFile(),
          `Broken relative markdown link "${linkTarget}" in ${spec.file} (resolved: ${resolvedLink})`
        );
      }
    }

    // AGENTS.md Section 0 explicit <= 1,200 token budget contract + relative link target verification
    const agentsMd = fs.readFileSync(path.join(REPO_DIR, 'AGENTS.md'), 'utf8');
    const sec0Match = agentsMd.match(/## 0\.[\s\S]*?(?=\n---\n\n## 1\.)/);
    assert.ok(sec0Match, 'AGENTS.md must contain Section 0 bounded before Section 1');
    const sec0 = sec0Match[0];
    const estTokensByChars = Math.ceil(sec0.length / 4);
    const estTokensByWords = Math.ceil(sec0.trim().split(/\s+/).length * 1.35);
    assert.ok(
      estTokensByChars <= 1200 && estTokensByWords <= 1200,
      `AGENTS.md Section 0 must stay <= 1,200 tokens (char/4=${estTokensByChars}, words*1.35=${estTokensByWords})`
    );
    const sec0Links = extractRelativeMarkdownLinks(sec0);
    for (const linkTarget of sec0Links) {
      const resolvedLink = path.resolve(REPO_DIR, linkTarget);
      assert.ok(
        fs.existsSync(resolvedLink) && fs.statSync(resolvedLink).isFile(),
        `Broken relative markdown link "${linkTarget}" in AGENTS.md Section 0`
      );
    }
    const requiredIndexedTargets = [
      'skills/film-director.md',
      'skills/action-anime-director.md',
      'skills/visual-assets-refsheet.md',
      'skills/omni-video-prompts.md',
      'examples/storyboards/template_anime_fight_16x9.json'
    ];
    for (const target of requiredIndexedTargets) {
      assert.ok(sec0Links.includes(target), `AGENTS.md Section 0 must link to "${target}"`);
    }

    // Real Zero-Leak security audit via engine/doctor.js
    const secReport = await doctor.runSecurityChecks(REPO_DIR, { silent: true, returnDetails: true });
    assert.strictEqual(secReport.ok, true, `doctor.runSecurityChecks failed: ${JSON.stringify(secReport.issues)}`);
    assert.strictEqual(secReport.leaks_count, 0, `doctor.runSecurityChecks reported leaks: ${JSON.stringify(secReport.issues)}`);
    console.log(`  [PASS] Frontmatter, relative links, doctor Zero-Leak & AGENTS.md §0 budget (${Math.max(estTokensByChars, estTokensByWords)} <= 1,200) verified.\n`);

    // =========================================================================
    // Test 5: 0 npm runtime deps & npm pack --dry-run allowlist
    // =========================================================================
    console.log('Test 5: 0 npm runtime deps & npm pack --dry-run allowlist coverage...');
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must maintain 0 runtime dependencies');

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const packRaw = execFileSync(npmCmd, ['pack', '--dry-run', '--json'], {
      cwd: REPO_DIR,
      encoding: 'utf8',
      timeout: 30000
    });
    const packParsed = JSON.parse(packRaw);
    const packEntry = Array.isArray(packParsed)
      ? packParsed[0]
      : (packParsed && Array.isArray(packParsed.files) ? packParsed : Object.values(packParsed || {})[0]);
    assert.ok(packEntry && Array.isArray(packEntry.files), 'npm pack --dry-run --json must return files[]');
    const packedFiles = packEntry.files.map(f => String(f.path || '').replace(/\\/g, '/'));

    const pr8RequiredPacked = [
      'engine/refsheet.js',
      'skills/film-director.md',
      'skills/action-anime-director.md',
      'skills/visual-assets-refsheet.md',
      'skills/omni-video-prompts.md',
      'examples/storyboards/template_anime_fight_16x9.json'
    ];
    for (const f of pr8RequiredPacked) {
      assert.ok(packedFiles.includes(f), `npm pack tarball must include "${f}"`);
    }
    assert.ok(!packedFiles.some(f => f.startsWith('tests/') || f.startsWith('storyboards/') || f.startsWith('assets/')), 'npm pack must exclude tests/ and private dirs');
    console.log('  [PASS] 0 runtime deps & npm pack --dry-run verified.\n');

    console.log('=== ALL PR-8 REFSHEET & DIRECTOR SKILLS TESTS PASSED ===\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

'use strict';

/**
 * PR-8 Verification Suite:
 *   1. 0-Dependency FFmpeg Multi-Reference Contact Sheet Builder (`engine/refsheet.js` & `./videogen refsheet`)
 *      - 2, 3, 4, 5, and 9 synthetic FFmpeg PNGs -> 16:9 (1920x1080) & 9:16 (1080x1920)
 *      - Positional args, --images CSV, --labels, --aspect, --out, default --out, --json & human output
 *      - Verified ffprobe dimensions, grid rows/cols, slots[], position_label, prompt_binding_snippet & home path masking
 *   2. Fail-closed error handling (<2, >9, missing file, directory input, invalid --aspect, unsafe path traversal, unknown flag)
 *   3. Strict validation of examples/storyboards/template_anime_fight_16x9.json (no --allow-placeholders, 0 errors, 0 warnings)
 *   4. Clean-room English MIT director/anime/refsheet skills, omni-video-prompts cross-links, and AGENTS.md §0 <= 1,200 token budget
 *   5. 0 npm runtime deps & npm pack --dry-run --json inclusion/exclusion checks
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const refsheet = require('../engine/refsheet');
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

function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-pr8-refsheet-'));

  try {
    // =========================================================================
    // Test 1: Synthetic PNGs (2, 3, 4, 5, 9) across 16:9 & 9:16 via CLI & API
    // =========================================================================
    console.log('Test 1: ./videogen refsheet across 2, 3, 4, 5, 9 synthetic PNGs (16:9 & 9:16)...');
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

    // Default --out (omitted) writes inside isolated CWD workspace renders/refsheets/refsheet_<hash>.png
    // and human-readable CLI output works without --json
    const isoWs = path.join(tmpRoot, 'iso_refsheet_ws');
    fs.mkdirSync(isoWs, { recursive: true });
    const defaultOutRes = runCli(['refsheet', imgs[0], imgs[1], '--json'], { cwd: isoWs });
    assert.strictEqual(defaultOutRes.status, 0, `default --out refsheet failed: ${defaultOutRes.stderr}`);
    const defaultOutJson = JSON.parse(defaultOutRes.stdout);
    assert.strictEqual(defaultOutJson.ok, true);
    assert.strictEqual(defaultOutJson.aspect, '16:9');
    assert.match(defaultOutJson.output_path, /renders[\\/]refsheets[\\/]refsheet_[a-f0-9]{12}\.png$/);
    const expectedDefaultAbs = path.join(isoWs, 'renders', 'refsheets', path.basename(defaultOutJson.output_path));
    assert.ok(fs.existsSync(expectedDefaultAbs), 'default refsheet output must be created inside workspace renders/refsheets/');
    assert.strictEqual(defaultOutJson.slots[0].label, 'kurohane', 'default label should fall back to cleaned filename stem');

    // Verify home-path masking in JSON output when running inside a user home directory
    const rawUser = os.userInfo().username;
    if (rawUser && rawUser.length >= 3 && !['user', 'root', 'test'].includes(rawUser.toLowerCase())) {
      assert.ok(!defaultOutRes.stdout.includes(`/home/${rawUser}/`), 'refsheet --json must mask /home/<user>/ paths');
      assert.ok(!defaultOutRes.stdout.includes(`/Users/${rawUser}/`), 'refsheet --json must mask /Users/<user>/ paths');
    }

    const humanRes = runCli(['refsheet', imgs[0], imgs[1], '--labels', 'Hero,Rival', '--out', path.join(tmpRoot, 'out', 'human.png')]);
    assert.strictEqual(humanRes.status, 0, `human refsheet failed: ${humanRes.stderr}`);
    assert.ok(humanRes.stdout.includes('1920x1080') && humanRes.stdout.includes('Prompt binding:'));

    const helpRes = runCli(['--help']);
    assert.strictEqual(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('./videogen refsheet'), '--help must document ./videogen refsheet');
    console.log('  [PASS] All 10 grid/aspect combinations, ffprobe dims, default --out, human output & --help verified.\n');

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
    // Test 3: Strict validation of template_anime_fight_16x9.json
    // =========================================================================
    console.log('Test 3: Strict validation of examples/storyboards/template_anime_fight_16x9.json...');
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
    assert.strictEqual(animeSb.geometry.aspect_ratio, '16:9');
    assert.strictEqual(animeSb.geometry.resolution, '1080p');
    assert.strictEqual(animeSb.mode, 'cinema_silent');
    assert.strictEqual(animeSb.tts, false);
    assert.strictEqual(animeSb.audio_mix.bgm_volume, 0);
    assert.strictEqual(animeSb.distribution.mode, 'stage_only');
    assert.ok(Array.isArray(animeSb.shots) && animeSb.shots.length >= 4, 'template_anime_fight_16x9.json must contain >= 4 chained shots');
    for (const shot of animeSb.shots) {
      assert.ok(shot.prompt.includes('Reference sheet layout'), `${shot.id} must demonstrate refsheet binding`);
      assert.ok(shot.prompt.includes('AUDIO: SFX ONLY') && shot.prompt.includes('CLEAN FOOTAGE ONLY'), `${shot.id} must keep audio/visual guardrails`);
    }

    const leakPatterns = doctor.buildLeakPatterns(REPO_DIR);
    const animeRaw = fs.readFileSync(animeSbAbs, 'utf8');
    for (const lp of leakPatterns) {
      assert.strictEqual(lp.regex.test(animeRaw), false, `${animeSbRel} must not trigger Zero-Leak pattern "${lp.name}"`);
    }
    console.log('  [PASS] template_anime_fight_16x9.json passes strict validate (0 errors, 0 warnings) & Zero-Leak.\n');

    // =========================================================================
    // Test 4: Clean-room skills & AGENTS.md §0 token budget (<= 1,200 tokens)
    // =========================================================================
    console.log('Test 4: Director/Anime/Refsheet skills & AGENTS.md Section 0 token budget...');
    const requiredSkills = [
      {
        file: 'skills/film-director.md',
        mustContain: ['Beat Breakdown', 'Multi-Location', 'Continuity', '--720p']
      },
      {
        file: 'skills/action-anime-director.md',
        mustContain: ['Simultaneous Action', '3-Beat Flurry', '4-Beat Impact Weight', 'Rule of Three', 'Arm-Pullback', 'Fall-First', 'Bullet-Time Orbit', 'Impact Frames', 'SFX Taxonomy']
      },
      {
        file: 'skills/visual-assets-refsheet.md',
        mustContain: ['#808080', './videogen refsheet', 'prompt_binding_snippet', 'Empty Location Plate', 'Carryover']
      },
      {
        file: 'skills/omni-video-prompts.md',
        mustContain: ['./videogen refsheet', 'Single-First-Frame', 'Manga / Comic Reading-Order', 'film-director.md', 'action-anime-director.md', 'visual-assets-refsheet.md']
      },
      {
        file: 'skills/agent-onboarding.md',
        mustContain: ['Creative & Anime Director Skill Index', 'film-director.md', 'action-anime-director.md', 'visual-assets-refsheet.md', 'template_anime_fight_16x9.json']
      }
    ];

    for (const spec of requiredSkills) {
      const abs = path.join(REPO_DIR, spec.file);
      assert.ok(fs.existsSync(abs), `${spec.file} must exist`);
      const text = fs.readFileSync(abs, 'utf8');
      for (const token of spec.mustContain) {
        assert.ok(text.includes(token), `${spec.file} must mention "${token}"`);
      }
      for (const lp of leakPatterns) {
        assert.strictEqual(lp.regex.test(text), false, `${spec.file} must not trigger Zero-Leak pattern "${lp.name}"`);
      }
    }

    // Check AGENTS.md Section 0 stays strictly <= 1,200 tokens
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
    assert.ok(sec0.includes('Creative & Anime Director Skill Index'), 'AGENTS.md Section 0 must include the Director Skill Index');
    assert.ok(sec0.includes('skills/film-director.md') && sec0.includes('skills/action-anime-director.md') && sec0.includes('skills/visual-assets-refsheet.md'));
    console.log(`  [PASS] All skills verified; AGENTS.md §0 token estimate = ${Math.max(estTokensByChars, estTokensByWords)} <= 1,200.\n`);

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

run();

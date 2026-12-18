/**
 * Unit & Integration Tests for Wave 1 P0 Zero-Leak & RCE Remediation:
 * - explainer.js JSON-only custom scene loading (RCE elimination)
 * - Purged residual channel art recipes & private transcripts
 * - Zero-Leak guard parity across engine/doctor.js and .githooks/pre-commit
 * - Binary safety & regex-metacharacter escaping
 * - Meta ID redaction in tests/test_facebook_uploader.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const doctor = require('../engine/doctor');
const explainer = require('../engine/explainer');
const thumbnail = require('../engine/thumbnail');
const tts = require('../engine/tts');
const flow = require('../engine/flow');

console.log('=== RUNNING ZERO-LEAK PARITY & EXPLAINER RCE SECURITY TEST SUITE ===\n');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-zero-leak-test-'));

try {
  // ---------------------------------------------------------------------------
  // 1. P0 RCE Elimination in engine/explainer.js (JSON-only custom scenes)
  // ---------------------------------------------------------------------------
  console.log('Test 1: explainer.js JSON-only custom scene loading & RCE rejection...');

  // 1a. Valid JSON array loads cleanly and drives 1:1 storyboard creation
  const validArrayPath = path.join(tmpRoot, 'valid_scenes.json');
  fs.writeFileSync(validArrayPath, JSON.stringify([
    { scene: 'A clean diagram of solar panels converting light into current', palette: 'clean_diagram' },
    { scene: 'An overview of grid storage balancing peak demand', palette: 'dark_vignette' }
  ]), 'utf8');

  const loadedArr = explainer.loadCustomScenes(validArrayPath, 'test_series', 'ep01');
  assert.strictEqual(Array.isArray(loadedArr), true);
  assert.strictEqual(loadedArr.length, 2);

  const sbFromJson = explainer.createExplainerStoryboard({
    title: 'Solar Basics',
    seriesId: 'solar_demo',
    episodeId: 'ep01',
    transcriptText: 'Sunlight hits photovoltaic cells.\nBatteries store surplus power.',
    scenesPath: validArrayPath
  });
  assert.strictEqual(sbFromJson.clauses_count, 2);
  assert.ok(sbFromJson.shots[0].image_prompt.includes('solar panels converting light into current'));

  // 1b. Valid JSON object wrapper { scenes: [...] } loads cleanly
  const validObjPath = path.join(tmpRoot, 'wrapped_scenes.json');
  fs.writeFileSync(validObjPath, JSON.stringify({
    scenes: [{ scene: 'A neutral schematic showing data packets', palette: 'clean_card' }]
  }), 'utf8');
  const loadedObj = explainer.loadCustomScenes(validObjPath, 'test_series', 'ep01');
  assert.strictEqual(loadedObj.length, 1);

  // 1c. Passing a .js file MUST be refused cleanly and NEVER execute JS code
  const rceMarker = path.join(tmpRoot, 'rce_executed.txt');
  const maliciousJs = path.join(tmpRoot, 'evil_scenes.js');
  fs.writeFileSync(
    maliciousJs,
    `require('fs').writeFileSync(${JSON.stringify(rceMarker)}, 'PWNED'); module.exports = [{ scene: 'x' }];\n`,
    'utf8'
  );

  assert.throws(
    () => explainer.loadCustomScenes(maliciousJs, 'test_series', 'ep01'),
    /only \.json scene files are supported/i,
    '.js scene file must be refused with clear security error'
  );
  assert.strictEqual(fs.existsSync(rceMarker), false, 'Malicious .js scene file must NEVER execute');

  assert.throws(
    () => explainer.createExplainerStoryboard({
      transcriptText: 'Hello world.',
      scenesPath: maliciousJs
    }),
    /only \.json scene files are supported/i,
    'createExplainerStoryboard must reject .js --scenes path'
  );
  assert.strictEqual(fs.existsSync(rceMarker), false, 'createExplainerStoryboard must NEVER execute .js');

  const cliHelp = execFileSync(process.execPath, [path.join(config.PROJECT_DIR, 'videogen'), '--help'], {
    encoding: 'utf8'
  });
  assert.ok(cliHelp.includes('--scenes=scenes.json'), 'videogen --help must advertise --scenes=scenes.json');
  assert.ok(!/--scenes=scenes\.js\b/.test(cliHelp), 'videogen --help must not advertise --scenes=scenes.js');

  // 1d. Malformed JSON, missing file, directory, and invalid JSON schema fail cleanly
  const badJsonPath = path.join(tmpRoot, 'malformed.json');
  fs.writeFileSync(badJsonPath, '{ invalid json :::', 'utf8');
  assert.throws(
    () => explainer.loadCustomScenes(badJsonPath, 'test_series', 'ep01'),
    /Invalid JSON in custom scenes file/i,
    'Malformed JSON must throw explicit error'
  );

  const missingJsonPath = path.join(tmpRoot, 'does_not_exist.json');
  assert.throws(
    () => explainer.loadCustomScenes(missingJsonPath, 'test_series', 'ep01'),
    /Custom scenes file not found/i,
    'Missing JSON file must throw explicit error'
  );

  const dirAsJson = path.join(tmpRoot, 'dir_scenes.json');
  fs.mkdirSync(dirAsJson);
  assert.throws(
    () => explainer.loadCustomScenes(dirAsJson, 'test_series', 'ep01'),
    /not a readable file/i,
    'Directory passed as scenesPath must fail cleanly'
  );

  const badSchemaJson = path.join(tmpRoot, 'bad_schema.json');
  fs.writeFileSync(badSchemaJson, JSON.stringify({ notScenes: 42 }), 'utf8');
  assert.throws(
    () => explainer.loadCustomScenes(badSchemaJson, 'test_series', 'ep01'),
    /expected a JSON array/i,
    'Non-array JSON payload must fail cleanly'
  );

  // 1e. Auto-discovered storyboards/*_scenes.js must be completely ignored (never required)
  const autoSeries = `rce_auto_${process.pid}_${Date.now()}`;
  const autoEp = 'ep01';
  const autoJsPath = path.join(config.STORYBOARDS_DIR, `${autoSeries}_${autoEp}_scenes.js`);
  const autoMarker = path.join(tmpRoot, 'auto_rce_executed.txt');
  fs.mkdirSync(config.STORYBOARDS_DIR, { recursive: true });
  try {
    fs.writeFileSync(
      autoJsPath,
      `require('fs').writeFileSync(${JSON.stringify(autoMarker)}, 'AUTO_PWNED'); module.exports = [{ scene: 'x' }];\n`,
      'utf8'
    );
    const autoLoaded = explainer.loadCustomScenes(null, autoSeries, autoEp);
    assert.strictEqual(autoLoaded, null, 'Auto-discovery must ignore *_scenes.js files');
    assert.strictEqual(fs.existsSync(autoMarker), false, 'Auto-discovered .js file must NEVER execute');
  } finally {
    try { if (fs.existsSync(autoJsPath)) fs.unlinkSync(autoJsPath); } catch {}
  }

  console.log('  [PASS] explainer.js strictly enforces JSON-only scenes and blocks RCE.\n');

  // ---------------------------------------------------------------------------
  // 2. Neutral Parameter-Driven Defaults
  // ---------------------------------------------------------------------------
  console.log('Test 2: Neutral parameter-driven templates across engine modules...');

  // Verify explainer generates neutral topic-faithful prompts and honors style/character overrides
  const prevF5RefAudio = process.env.F5_REF_AUDIO;
  const prevF5RefText = process.env.F5_REF_TEXT;
  delete process.env.F5_REF_AUDIO;
  delete process.env.F5_REF_TEXT;
  let neutralSb;
  try {
    neutralSb = explainer.createExplainerStoryboard({
      title: 'Compiler Optimization Basics',
      seriesId: 'tech_demo',
      episodeId: 'ep01',
      transcriptText: 'Compilers transform loops into vectorized instructions for faster execution.',
      characterDesc: 'Minimalist geometric avatar',
      styleDesc: 'Flat vector editorial blueprint'
    });
  } finally {
    if (prevF5RefAudio !== undefined) process.env.F5_REF_AUDIO = prevF5RefAudio;
    if (prevF5RefText !== undefined) process.env.F5_REF_TEXT = prevF5RefText;
  }
  assert.strictEqual(neutralSb.voice.profile, 'default');
  assert.strictEqual(neutralSb.voice.ref_audio, 'assets/voices/reference_voice.wav');
  assert.strictEqual(neutralSb.voice.ref_text, 'The quick brown fox jumps over the lazy dog.');
  assert.ok(neutralSb.shots[0].image_prompt.includes('Minimalist geometric avatar'));
  assert.ok(neutralSb.shots[0].image_prompt.includes('Flat vector editorial blueprint'));
  assert.ok(neutralSb.shots[0].image_prompt.includes('vectorized instructions'));

  // Verify f5_engine.py runtime defaults when F5_REF_AUDIO/F5_REF_TEXT are unset
  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
  const f5EnginePath = path.join(config.PROJECT_DIR, 'engine', 'f5_engine.py');
  const f5PyScript = [
    'import importlib.util, json, sys, types',
    'engine_path = sys.argv[1]',
    'for mod_name in ("numpy", "soundfile"):',
    '    sys.modules[mod_name] = types.ModuleType(mod_name)',
    'torch_mod = types.ModuleType("torch")',
    'torch_mod.cuda = types.SimpleNamespace(is_available=lambda: False)',
    'sys.modules["torch"] = torch_mod',
    'spec = importlib.util.spec_from_file_location("f5_engine", engine_path)',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print(json.dumps({"default_ref_audio": mod.DEFAULT_REF_AUDIO, "default_ref_text": mod.DEFAULT_REF_TEXT}))'
  ].join('\n');
  const f5Env = { ...process.env };
  delete f5Env.F5_REF_AUDIO;
  delete f5Env.F5_REF_TEXT;
  const f5Raw = execFileSync(pythonBin, ['-c', f5PyScript, f5EnginePath], {
    encoding: 'utf8',
    env: f5Env
  }).trim();
  const f5Defaults = JSON.parse(f5Raw.split(/\r?\n/).pop());
  const expectedPrimaryRef = path.resolve(config.PROJECT_DIR, 'assets', 'voices', 'reference_voice.wav');
  const expectedSampleRef = path.resolve(config.PROJECT_DIR, 'examples', 'voices', 'sample_ref.wav');
  const expectedF5RefAudio = (!fs.existsSync(expectedPrimaryRef) && fs.existsSync(expectedSampleRef))
    ? expectedSampleRef
    : expectedPrimaryRef;
  assert.strictEqual(
    path.resolve(f5Defaults.default_ref_audio),
    expectedF5RefAudio,
    `f5_engine.py runtime DEFAULT_REF_AUDIO must resolve to neutral placeholder, got: ${f5Defaults.default_ref_audio}`
  );
  assert.strictEqual(
    f5Defaults.default_ref_text,
    'The quick brown fox jumps over the lazy dog.',
    'f5_engine.py runtime DEFAULT_REF_TEXT must match neutral placeholder contract'
  );

  // Verify parameter-driven thumbnail crafting
  const defaultThumbPrompt = thumbnail.craftThumbnailPrompt({
    project: { title: 'How Compilers Optimize Code', episode: 3 },
    thumbnail: {
      hook: 'FASTER CODE',
      subject: 'a glowing abstract pipeline diagram',
      style: 'Clean vector diagram art',
      mood: 'deep midnight blue backdrop'
    }
  });
  assert.ok(defaultThumbPrompt.includes('FASTER CODE'), 'craftThumbnailPrompt must include custom hook');
  assert.ok(defaultThumbPrompt.includes('glowing abstract pipeline diagram'), 'craftThumbnailPrompt must include custom subject');
  assert.ok(defaultThumbPrompt.includes('Clean vector diagram art'), 'craftThumbnailPrompt must include custom style');
  assert.ok(defaultThumbPrompt.includes('deep midnight blue backdrop'), 'craftThumbnailPrompt must include custom mood');

  // Verify neutral TTS profile lookup, defaults & non-spoken marker helper
  assert.deepStrictEqual(
    Object.keys(tts.DEFAULT_PROFILES).sort(),
    ['CoHost', 'Dual_Voice', 'Hero', 'Narrator', 'System', 'narrator', 'narrator_fresh']
  );
  assert.ok(tts.DEFAULT_F5_REF_AUDIO.endsWith(path.join('voices', 'reference_voice.wav')));
  assert.strictEqual(tts.DEFAULT_F5_REF_TEXT, 'The quick brown fox jumps over the lazy dog.');
  assert.strictEqual(tts.isNonSpokenMarker('End of Episode'), true);
  assert.strictEqual(tts.isNonSpokenMarker('[Outro]'), true);
  assert.strictEqual(tts.isNonSpokenMarker('In this episode we explore renewable energy.'), false);
  assert.strictEqual(tts.isNonSpokenMarker('Custom closing card', { voice: { skip_markers: ['closing card'] } }), true);

  // Verify generic policy retry rewrite helper in flow.js
  const rewritten = flow.sanitizePromptForPolicyRetry('A violent explosion hits the destroyed bridge.');
  assert.ok(!/violent|explosion|destroyed/i.test(rewritten), `Expected generic rewrite, got: ${rewritten}`);

  console.log('  [PASS] All 5 engine modules use neutral parameter-driven defaults.\n');

  // ---------------------------------------------------------------------------
  // 3. Zero-Leak Parity in engine/doctor.js
  // ---------------------------------------------------------------------------
  console.log('Test 3: Zero-Leak guard rules, binary safety, and regex escaping in engine/doctor.js...');

  // 3a. Blocked env & private dir paths
  for (const p of ['.env', '.env.local', '.env.production', 'nested/.env.test', 'prod.env']) {
    assert.strictEqual(doctor.isBlockedEnvFile(p), true, `Expected env file to be blocked: ${p}`);
  }
  assert.strictEqual(doctor.isBlockedEnvFile('.env.example'), false, '.env.example must be allowed');
  assert.strictEqual(doctor.isBlockedEnvFile('README.md'), false);

  for (const p of [
    'assets/foo.png',
    'assets/voices/private.wav',
    'audio/ep01/voice.mp3',
    'output/master.mp4',
    'renders/ep01/shot_01.mp4',
    'storyboards/ep01.json',
    'storyboards/sub/a.txt'
  ]) {
    assert.strictEqual(doctor.isBlockedPrivateDirPath(p), true, `Expected private path to be blocked: ${p}`);
  }
  for (const p of [
    'audio/.gitkeep',
    'output/.gitkeep',
    'renders/.gitkeep',
    'examples/storyboards/universal_template.json',
    'promo/why_videogen/assets/bgm.mp3'
  ]) {
    assert.strictEqual(doctor.isBlockedPrivateDirPath(p), false, `Expected public/gitkeep path to be allowed: ${p}`);
  }

  // 3b. Binary file detection (extension + null-byte probe)
  const binNullFile = path.join(tmpRoot, 'opaque.txt');
  fs.writeFileSync(binNullFile, Buffer.from([0x48, 0x65, 0x6c, 0x00, 0x6f]));
  const plainTextFile = path.join(tmpRoot, 'clean.txt');
  fs.writeFileSync(plainTextFile, 'Normal UTF-8 text content\n', 'utf8');
  assert.strictEqual(doctor.isBinaryFile('video.mp4'), true);
  assert.strictEqual(doctor.isBinaryFile('frame.png'), true);
  assert.strictEqual(doctor.isBinaryFile('model.glb'), true);
  assert.strictEqual(doctor.isBinaryFile(binNullFile), true, 'Null-byte file must be detected as binary');
  assert.strictEqual(doctor.isBinaryFile(plainTextFile), false, 'Plain text file must not be treated as binary');

  // 3c. Secret, PEM, home-path, and regex-escaped .env token patterns in buildLeakPatterns
  const mockEnvDir = path.join(tmpRoot, 'mock_env_repo');
  fs.mkdirSync(mockEnvDir, { recursive: true });
  fs.writeFileSync(
    path.join(mockEnvDir, '.env'),
    [
      'ZERO_LEAK_BLOCKLIST=chan+secret.v2?[1](alpha)',
      'YOUTUBE_CHANNELS_JSON={"my+alias.1":"' + 'UC' + '9876543210987654321098"}'
    ].join('\n') + '\n',
    'utf8'
  );

  const leakPatterns = doctor.buildLeakPatterns(mockEnvDir);
  const matchesAny = (sample) => leakPatterns.some(p => p.regex.test(sample));

  // Synthetic secrets (constructed dynamically so this test file itself stays clean)
  const secretSamples = [
    ['sk', 'ant', 'api03', '1234567890abcdefghij'].join('-'),
    ['sk', '1234567890abcdefghijkl'].join('-'),
    ['AI', 'za', 'SyA1234567890abcdefghijklmno'].join(''),
    ['ghp', '1234567890abcdefghij1234567890'].join('_'),
    ['github', 'pat', '11ABCDEFG_1234567890abcdef'].join('_'),
    ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join(''),
    '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----',
    '/ho' + 'me/realdeveloper/workspace',
    '/Us' + 'ers/realdeveloper/Desktop',
    'C:\\Us' + 'ers\\realdeveloper\\Downloads',
    'C:\\\\Us' + 'ers\\\\realdeveloper\\\\Downloads',
    'chan+secret.v2?[1](alpha)',
    'CHAN+SECRET.V2?[1](ALPHA)',
    'my+alias.1',
    'MY+ALIAS.1',
    'uc' + '9876543210987654321098'
  ];
  for (const s of secretSamples) {
    assert.strictEqual(matchesAny(s), true, `doctor.buildLeakPatterns must detect sensitive pattern: ${s}`);
  }

  // Generic placeholders & non-matching literal strings (verify regex escaping & case sensitivity!)
  const safeSamples = [
    '/home/user/clip.mp4',
    '/Users/alice/Downloads',
    '/mnt/c/Users/TestUser/scene.glb',
    'C:\\Users\\demo\\master.mp4',
    '/home/YOUR_USERNAME/project',
    '/home/example/docs',
    '/path/to/your/venv/bin/python',
    'YOUR_API_KEY',
    'chanXsecretYv2X1Xalpha', // must NOT match escaped chan+secret.v2?[1](alpha)
    ['ak', 'ia', 'iosfodnn7example'].join(''),
    ['SK', '1234567890abcdefghijkl'].join('-'),
    ['ai', 'za', 'SyA1234567890abcdefghijklmno'].join(''),
    '-----begin ' + 'rsa private key-----'
  ];
  for (const s of safeSamples) {
    assert.strictEqual(matchesAny(s), false, `doctor.buildLeakPatterns must allow generic/safe string: ${s}`);
  }

  console.log('  [PASS] engine/doctor.js parity, binary safety, and regex escaping verified.\n');

  // ---------------------------------------------------------------------------
  // 4. End-to-End .githooks/pre-commit Execution in Isolated Temp Git Repo
  // ---------------------------------------------------------------------------
  console.log('Test 4: End-to-end .githooks/pre-commit verification in isolated temp git repo...');

  const hookRepo = path.join(tmpRoot, 'hook_repo');
  fs.mkdirSync(path.join(hookRepo, '.githooks'), { recursive: true });
  const hookDest = path.join(hookRepo, '.githooks', 'pre-commit');
  fs.copyFileSync(path.join(config.PROJECT_DIR, '.githooks', 'pre-commit'), hookDest);
  fs.chmodSync(hookDest, 0o755);

  execFileSync('git', ['init', '-q'], { cwd: hookRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: hookRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: hookRepo });
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: hookRepo });

  // Local .env with regex metacharacters + YOUTUBE_CHANNELS_JSON
  fs.writeFileSync(
    path.join(hookRepo, '.env'),
    [
      'ZERO_LEAK_BLOCKLIST=chan+secret.v2?[1](alpha)',
      'YOUTUBE_CHANNELS_JSON={"my+alias.1":"' + 'UC' + '1111222233334444555566"}'
    ].join('\n') + '\n',
    'utf8'
  );

  function runPreCommitOnStaged(relPath, content) {
    const full = path.join(hookRepo, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    execFileSync('git', ['add', '-f', '--', relPath], { cwd: hookRepo });
    const res = spawnSync('sh', [hookDest], { cwd: hookRepo, encoding: 'utf8' });
    execFileSync('git', ['reset', '-q', '--', relPath], { cwd: hookRepo });
    try { fs.unlinkSync(full); } catch {}
    return res;
  }

  // Clean file with placeholders + non-matching metacharacter lookalike -> MUST PASS
  const cleanRes = runPreCommitOnStaged(
    'clean_doc.txt',
    [
      'Placeholder path: /home/user/clip.mp4',
      'Placeholder mac: /Users/alice/Downloads',
      'Placeholder win: C:\\Users\\demo\\master.mp4',
      'Generic venv: /path/to/your/venv/bin/python',
      'Not matching escaped regex: chanXsecretYv2X1Xalpha',
      'Wrong-case key lookalikes: ' + ['ak', 'ia', 'iosfodnn7example'].join('') + ' ' + ['SK', '1234567890abcdefghijkl'].join('-') + ' ' + ['ai', 'za', 'SyA1234567890abcdefghijklmno'].join(''),
      'Wrong-case PEM lookalike: -----begin ' + 'rsa private key-----'
    ].join('\n') + '\n'
  );
  assert.strictEqual(cleanRes.status, 0, `Clean file should pass pre-commit, got stderr=${cleanRes.stderr} stdout=${cleanRes.stdout}`);

  // Blocked paths (nested non-JSON storyboard, binary asset, .env.local) -> MUST FAIL
  for (const [blockedPath, data] of [
    ['storyboards/sub/a.txt', 'private notes\n'],
    ['assets/foo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])],
    ['audio/ep01/clip.mp3', Buffer.from([0x49, 0x44, 0x33, 0x00, 0x01])],
    ['output/final.mp4', Buffer.from([0x00, 0x00, 0x00, 0x18])],
    ['.env.local', 'FOO=bar\n']
  ]) {
    const res = runPreCommitOnStaged(blockedPath, data);
    assert.strictEqual(res.status, 1, `Pre-commit must block private/env path: ${blockedPath}`);
  }

  // Blocked content (escaped .env token, YOUTUBE_CHANNELS_JSON alias, secrets, PEM, real home path) -> MUST FAIL
  for (const [label, line] of [
    ['escaped .env token', 'value = chan+secret.v2?[1](alpha)\n'],
    ['escaped .env token (case-insensitive)', 'value = CHAN+SECRET.V2?[1](ALPHA)\n'],
    ['YOUTUBE_CHANNELS_JSON alias', 'channel = my+alias.1\n'],
    ['YouTube Channel ID (lowercase)', 'cid = ' + 'uc' + '9876543210987654321098\n'],
    ['Anthropic key', 'key = ' + ['sk', 'ant', 'api03', '1234567890abcdefghij'].join('-') + '\n'],
    ['Google API key', 'key = ' + ['AI', 'za', 'SyA1234567890abcdefghijklmno'].join('') + '\n'],
    ['GitHub PAT', 'tok = ' + ['ghp', '1234567890abcdefghij1234567890'].join('_') + '\n'],
    ['AWS Access Key', 'aws = ' + ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join('') + '\n'],
    ['PEM Private Key', '-----BEGIN ' + 'EC PRIVATE KEY-----\n'],
    ['Real Linux home path', 'dir = "/ho' + 'me/realdeveloper/app"\n'],
    ['Real Windows home path', 'dir = "C:\\\\Us' + 'ers\\\\realdeveloper\\\\Desktop"\n']
  ]) {
    const res = runPreCommitOnStaged('leak_check.txt', line);
    assert.strictEqual(res.status, 1, `Pre-commit must block ${label}`);
  }

  // Staged deletions (git rm / git rm --cached) of previously leaked private/env files -> MUST PASS
  fs.writeFileSync(path.join(hookRepo, '.env.local'), 'SECRET=1\n', 'utf8');
  fs.mkdirSync(path.join(hookRepo, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(hookRepo, 'assets', 'leaked.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  fs.mkdirSync(path.join(hookRepo, 'storyboards'), { recursive: true });
  fs.writeFileSync(path.join(hookRepo, 'storyboards', 'leaked.json'), '{"title":"private"}\n', 'utf8');
  execFileSync('git', ['add', '-f', '--', '.env.local', 'assets/leaked.png', 'storyboards/leaked.json'], { cwd: hookRepo });
  execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'seed leaked files'], { cwd: hookRepo });

  execFileSync('git', ['rm', '-q', '--', '.env.local', 'assets/leaked.png'], { cwd: hookRepo });
  execFileSync('git', ['rm', '-q', '--cached', '--', 'storyboards/leaked.json'], { cwd: hookRepo });
  const rmOnlyRes = spawnSync('sh', [hookDest], { cwd: hookRepo, encoding: 'utf8' });
  assert.strictEqual(
    rmOnlyRes.status,
    0,
    `Staged deletions of leaked files must pass pre-commit, got stderr=${rmOnlyRes.stderr} stdout=${rmOnlyRes.stdout}`
  );

  // Staged deletion paired with a leaking addition -> MUST STILL FAIL
  fs.writeFileSync(path.join(hookRepo, 'with_leak.txt'), 'aws = ' + ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join('') + '\n', 'utf8');
  execFileSync('git', ['add', '--', 'with_leak.txt'], { cwd: hookRepo });
  const rmPlusLeakRes = spawnSync('sh', [hookDest], { cwd: hookRepo, encoding: 'utf8' });
  assert.strictEqual(rmPlusLeakRes.status, 1, 'Staged deletion paired with a leaking addition must still be blocked');
  execFileSync('git', ['reset', '-q', '--', 'with_leak.txt'], { cwd: hookRepo });
  try { fs.unlinkSync(path.join(hookRepo, 'with_leak.txt')); } catch {}

  // Pure-POSIX fallback (no node on PATH) with URL values and short keys in YOUTUBE_CHANNELS_JSON
  const posixBinDir = path.join(tmpRoot, 'posix_bin');
  fs.mkdirSync(posixBinDir, { recursive: true });
  for (const tool of ['sh', 'git', 'grep', 'sed', 'tr', 'awk', 'xargs']) {
    const resolved = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (resolved && fs.existsSync(resolved)) {
      fs.symlinkSync(resolved, path.join(posixBinDir, tool));
    }
  }
  fs.writeFileSync(
    path.join(hookRepo, '.env'),
    [
      'ZERO_LEAK_BLOCKLIST=chan+secret.v2?[1](alpha)',
      'YOUTUBE_CHANNELS_JSON={"en" : "https://studio.youtube.com/channel/custom_en_handle", "my+alias.1" : "https://studio.youtube.com/channel/custom_handle_99"}'
    ].join('\n') + '\n',
    'utf8'
  );
  function runPosixPreCommitOnStaged(relPath, content) {
    const full = path.join(hookRepo, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    execFileSync('git', ['add', '-f', '--', relPath], { cwd: hookRepo });
    const res = spawnSync(path.join(posixBinDir, 'sh'), [hookDest], {
      cwd: hookRepo,
      encoding: 'utf8',
      env: { ...process.env, PATH: posixBinDir }
    });
    execFileSync('git', ['reset', '-q', '--', relPath], { cwd: hookRepo });
    try { fs.unlinkSync(full); } catch {}
    return res;
  }
  const posixHttpsRes = runPosixPreCommitOnStaged('docs_link.txt', 'Docs at https://example.com/guide\n');
  assert.strictEqual(
    posixHttpsRes.status,
    0,
    `POSIX fallback must not split URL colons into an https blocklist token, got stderr=${posixHttpsRes.stderr} stdout=${posixHttpsRes.stdout}`
  );
  const posixAliasRes = runPosixPreCommitOnStaged('alias_leak.txt', 'channel = my+alias.1\n');
  assert.strictEqual(posixAliasRes.status, 1, 'POSIX fallback must still block YOUTUBE_CHANNELS_JSON aliases');
  const posixUrlRes = runPosixPreCommitOnStaged('url_leak.txt', 'studio = https://studio.youtube.com/channel/custom_en_handle\n');
  assert.strictEqual(posixUrlRes.status, 1, 'POSIX fallback must extract full YOUTUBE_CHANNELS_JSON channel URLs intact');

  console.log('  [PASS] .githooks/pre-commit verified end-to-end against private paths, binaries, escaped tokens, secrets, and home paths.\n');

  // ---------------------------------------------------------------------------
  // 5. Facebook Uploader Test Redacts Private Meta IDs
  // ---------------------------------------------------------------------------
  console.log('Test 5: tests/test_facebook_uploader.js redacts FACEBOOK_ASSET_ID & FACEBOOK_BUSINESS_ID...');
  const syntheticAssetId = '9876543210987654';
  const syntheticBusinessId = '1234567890123456';
  const fbOut = execFileSync(process.execPath, [path.join(config.PROJECT_DIR, 'tests', 'test_facebook_uploader.js')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FACEBOOK_ASSET_ID: syntheticAssetId,
      FACEBOOK_BUSINESS_ID: syntheticBusinessId,
      FACEBOOK_REELS_URL: `https://business.facebook.com/latest/reels_composer/?asset_id=${syntheticAssetId}&business_id=${syntheticBusinessId}`
    }
  });
  assert.ok(!fbOut.includes(syntheticAssetId), 'test_facebook_uploader.js stdout must never print FACEBOOK_ASSET_ID');
  assert.ok(!fbOut.includes(syntheticBusinessId), 'test_facebook_uploader.js stdout must never print FACEBOOK_BUSINESS_ID');
  assert.ok(fbOut.includes('REDACTED'), 'test_facebook_uploader.js stdout should show redacted URL');
  console.log('  [PASS] Meta/Facebook IDs are redacted in test_facebook_uploader.js output.\n');

  console.log('=== ALL ZERO-LEAK PARITY & EXPLAINER RCE SECURITY TESTS PASSED ===');
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

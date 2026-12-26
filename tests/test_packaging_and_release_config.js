'use strict';

/**
 * Offline packaging, release workflow, and contributor onboarding verification test.
 * Verifies:
 *  - package.json metadata, 0 runtime deps, bin entries, files allowlist, prepublishOnly
 *  - npm pack --dry-run --json includes required public files & excludes private/test/promo/hook files
 *  - .github/workflows/publish-npm.yml OIDC Trusted Publishing & release-only trigger rules
 *  - .github/ISSUE_TEMPLATE/new-provider-adapter.yml structure & CONTRIBUTING.md adapter guide
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECT_DIR = path.resolve(__dirname, '..');

function run() {
  console.log('\n=== Packaging, OIDC Release Workflow & Contributor Onboarding Tests ===\n');

  // Test 1: package.json contract
  console.log('Test 1: package.json name, 0 deps, bin, files allowlist, keywords, prepublishOnly...');
  const pkgPath = path.join(PROJECT_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  assert.strictEqual(pkg.name, 'videogen-engine', 'package.json name must be videogen-engine');
  assert.strictEqual(pkg.license, 'MIT', 'package.json license must be MIT');
  assert.strictEqual(pkg.dependencies, undefined, 'package.json must have 0 runtime dependencies');
  assert.strictEqual(pkg.engines && pkg.engines.node, '>=20.0.0', 'package.json engines.node must be >=20.0.0');
  assert.ok(pkg.bin && typeof pkg.bin === 'object', 'package.json must declare bin object');
  assert.strictEqual(pkg.bin['videogen-engine'], './videogen', 'bin["videogen-engine"] must point to ./videogen');
  assert.strictEqual(pkg.bin.videogen, './videogen', 'bin.videogen must point to ./videogen');
  assert.ok(Array.isArray(pkg.files) && pkg.files.length >= 10, 'package.json must define a strict files allowlist');
  assert.ok(pkg.scripts && typeof pkg.scripts.prepublishOnly === 'string', 'package.json must define prepublishOnly');
  assert.ok(
    pkg.scripts.prepublishOnly.includes('runSecurityChecks') && pkg.scripts.prepublishOnly.includes('npm test'),
    'prepublishOnly must run Zero-Leak security checks and npm test'
  );
  assert.ok(pkg.repository && pkg.repository.url && pkg.repository.url.includes('VideoGenEngine'), 'repository.url must be set');
  assert.ok(pkg.homepage && pkg.homepage.includes('VideoGenEngine'), 'homepage must be set');
  assert.ok(pkg.bugs && pkg.bugs.url && pkg.bugs.url.includes('VideoGenEngine/issues'), 'bugs.url must be set');
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('ai-coding-agents'), 'keywords must include ai-coding-agents');
  assert.ok(!pkg.keywords.includes('anime-series-engine'), 'keywords must not include legacy anime-series-engine');
  console.log('  [PASS] package.json metadata, bin, files allowlist, and prepublishOnly verified.\n');

  // Test 2: npm pack --dry-run --json tarball contents
  console.log('Test 2: npm pack --dry-run --json includes clean public files and excludes private/test/promo files...');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packStdout = execFileSync(npmCmd, ['pack', '--dry-run', '--json'], {
    cwd: PROJECT_DIR,
    encoding: 'utf8',
    timeout: 30000
  });
  const packJson = JSON.parse(packStdout);
  const packEntry = Array.isArray(packJson)
    ? packJson[0]
    : (packJson && Array.isArray(packJson.files) ? packJson : Object.values(packJson || {})[0]);
  assert.ok(packEntry && Array.isArray(packEntry.files), 'npm pack --dry-run --json must return a package entry with files[]');
  const packedFiles = packEntry.files.map(f => String(f.path || '').replace(/\\/g, '/'));
  assert.ok(packedFiles.length > 0, 'npm tarball must not be empty');

  const requiredFiles = [
    'videogen',
    'engine/providers/index.js',
    'engine/tts_providers/index.js',
    'examples/storyboards/hello_world_offline.json',
    'skills/agent-onboarding.md',
    'README.md',
    'VISION.md',
    'LICENSE',
    'CONTRIBUTING.md',
    'package.json'
  ];
  for (const reqFile of requiredFiles) {
    assert.ok(packedFiles.includes(reqFile), `npm tarball must include "${reqFile}"`);
  }

  const forbiddenPrefixes = [
    'tests/',
    'storyboards/',
    'assets/',
    'renders/',
    'audio/',
    'output/',
    'promo/',
    '.github/',
    '.githooks/'
  ];
  for (const filePath of packedFiles) {
    for (const prefix of forbiddenPrefixes) {
      assert.ok(!filePath.startsWith(prefix), `npm tarball must NOT include "${filePath}" (matches forbidden "${prefix}")`);
    }
    assert.ok(
      filePath !== '.env' && !(filePath.startsWith('.env.') && filePath !== '.env.example'),
      `npm tarball must NOT include secret env file "${filePath}"`
    );
    assert.ok(
      filePath !== 'engine/voice_profiles.json' && filePath !== 'engine/voice_profiles.local.json',
      `npm tarball must NOT include private voice profile file "${filePath}"`
    );
  }
  console.log(`  [PASS] npm pack --dry-run verified (${packedFiles.length} clean public files, 0 forbidden files).\n`);

  // Test 3: .github/workflows/publish-npm.yml OIDC Trusted Publishing workflow
  console.log('Test 3: .github/workflows/publish-npm.yml trigger, permissions, Node 22, npm >= 11.5.1, OIDC publish...');
  const workflowPath = path.join(PROJECT_DIR, '.github', 'workflows', 'publish-npm.yml');
  assert.ok(fs.existsSync(workflowPath), '.github/workflows/publish-npm.yml must exist');
  const workflowText = fs.readFileSync(workflowPath, 'utf8');

  assert.match(workflowText, /^on:\s*\n\s+release:\s*\n\s+types:\s*\[published\]/m, 'Workflow must trigger ONLY on release: types: [published]');
  assert.ok(!/^\s+(push|pull_request|workflow_dispatch):/m.test(workflowText), 'Workflow must not trigger on push, pull_request, or workflow_dispatch');
  assert.match(workflowText, /permissions:\s*\n[\s\S]*?contents:\s*read/, 'Workflow must declare contents: read');
  assert.match(workflowText, /permissions:\s*\n[\s\S]*?id-token:\s*write/, 'Workflow must declare id-token: write');
  assert.match(workflowText, /node-version:\s*['"]?22['"]?/, 'Workflow must use Node.js 22');
  assert.ok(workflowText.includes('11.5.1'), 'Workflow must enforce npm >= 11.5.1 for OIDC Trusted Publishing');
  assert.ok(workflowText.includes('doctor') && workflowText.includes('zero_leak'), 'Workflow must run Zero-Leak preflight');
  assert.ok(workflowText.includes('npm test'), 'Workflow must run npm test');
  assert.ok(workflowText.includes('npm pack --dry-run'), 'Workflow must run npm pack --dry-run');
  assert.ok(workflowText.includes('npm publish --provenance --access public'), 'Workflow must run npm publish --provenance --access public');
  assert.ok(!workflowText.includes('NODE_AUTH_TOKEN'), 'OIDC Trusted Publishing workflow must not require NODE_AUTH_TOKEN');
  console.log('  [PASS] .github/workflows/publish-npm.yml verified.\n');

  // Test 4: Contributor onboarding template & CONTRIBUTING.md guide
  console.log('Test 4: .github/ISSUE_TEMPLATE/new-provider-adapter.yml & CONTRIBUTING.md adapter guide...');
  const templatePath = path.join(PROJECT_DIR, '.github', 'ISSUE_TEMPLATE', 'new-provider-adapter.yml');
  assert.ok(fs.existsSync(templatePath), '.github/ISSUE_TEMPLATE/new-provider-adapter.yml must exist');
  const templateText = fs.readFileSync(templatePath, 'utf8');
  assert.match(templateText, /^name:\s*.+/m, 'Issue template must define name');
  assert.match(templateText, /^description:\s*.+/m, 'Issue template must define description');
  assert.match(templateText, /^body:\s*$/m, 'Issue template must define body');
  assert.ok(templateText.includes('engine/providers/'), 'Issue template must cover visual providers');
  assert.ok(templateText.includes('engine/tts_providers/'), 'Issue template must cover TTS providers');
  assert.ok(templateText.includes('registerProvider') && templateText.includes('registerTtsProvider'), 'Issue template must reference registry contracts');

  const contribText = fs.readFileSync(path.join(PROJECT_DIR, 'CONTRIBUTING.md'), 'utf8');
  assert.ok(contribText.includes('registerProvider'), 'CONTRIBUTING.md must document registerProvider()');
  assert.ok(contribText.includes('registerTtsProvider'), 'CONTRIBUTING.md must document registerTtsProvider()');
  assert.ok(contribText.includes('new-provider-adapter.yml'), 'CONTRIBUTING.md must link to new-provider-adapter.yml');

  const readmeText = fs.readFileSync(path.join(PROJECT_DIR, 'README.md'), 'utf8');
  assert.ok(readmeText.includes('hello_world_offline.json'), 'README.md must include hello_world_offline.json quickstart');
  assert.ok(readmeText.includes('npx videogen-engine'), 'README.md must document npx videogen-engine');
  assert.ok(readmeText.includes('35B'), 'README.md must include the 3-second agent-native hook');
  console.log('  [PASS] Issue template, CONTRIBUTING.md adapter guide, and README.md hero/quickstart verified.\n');

  console.log('=== ALL PACKAGING & RELEASE CONFIG TESTS PASSED ===\n');
}

run();

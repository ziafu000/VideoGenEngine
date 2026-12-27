'use strict';

/**
 * Offline packaging, release workflow, and contributor issue-form verification test.
 * Verifies:
 *  - package.json metadata, 0 runtime deps, bin entries, files allowlist, and behavioral prepublishOnly gating
 *  - npm pack --dry-run --json includes required public files & excludes private/test/promo/hook files
 *  - .github/workflows/publish-npm.yml parsed YAML structure, OIDC Trusted Publishing config, and executable step behavior
 *  - .github/ISSUE_TEMPLATE/new-provider-adapter.yml parsed YAML schema and absolute GitHub links
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const PROJECT_DIR = path.resolve(__dirname, '..');

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseYamlScalar(rawValue) {
  const trimmed = stripInlineComment(rawValue).trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && inner[i - 1] !== '\\') inDouble = !inDouble;
      if (ch === ',' && !inSingle && !inDouble) {
        items.push(parseYamlScalar(cur));
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim() !== '') items.push(parseYamlScalar(cur));
    return items;
  }
  return trimmed;
}

function splitKeyValue(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      const key = parseYamlScalar(line.slice(0, i).trim());
      const rest = line.slice(i + 1).trim();
      return { key: String(key), rest };
    }
  }
  return null;
}

function parseYamlDocument(text) {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let pos = 0;

  function peekContentIndex(startPos) {
    for (let i = startPos; i < rawLines.length; i++) {
      const stripped = rawLines[i].trim();
      if (!stripped || stripped.startsWith('#')) continue;
      const indent = rawLines[i].length - rawLines[i].trimStart().length;
      return { index: i, indent, content: rawLines[i].trimStart() };
    }
    return null;
  }

  function readBlockScalar(parentIndent) {
    let blockIndent = null;
    const collected = [];
    while (pos < rawLines.length) {
      const line = rawLines[pos];
      if (line.trim() === '') {
        collected.push('');
        pos++;
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = indent;
      if (indent < blockIndent) break;
      collected.push(line.slice(blockIndent));
      pos++;
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
    }
    return collected.join('\n') + '\n';
  }

  function parseBlock(minIndent) {
    const next = peekContentIndex(pos);
    if (!next || next.indent < minIndent) return null;
    if (next.content.startsWith('- ') || next.content === '-') {
      return parseSequence(next.indent);
    }
    return parseMapping(next.indent);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (true) {
      const next = peekContentIndex(pos);
      if (!next || next.indent !== seqIndent) break;
      if (!(next.content.startsWith('- ') || next.content === '-')) break;
      pos = next.index + 1;
      const afterDash = next.content.length > 1 ? next.content.slice(2).trimStart() : '';
      if (!afterDash || afterDash.startsWith('#')) {
        arr.push(parseBlock(seqIndent + 1));
        continue;
      }
      const kv = splitKeyValue(afterDash);
      if (kv) {
        const obj = {};
        const itemKeyIndent = seqIndent + 2;
        if (kv.rest === '|' || kv.rest === '|-') {
          obj[kv.key] = readBlockScalar(seqIndent);
        } else if (kv.rest === '') {
          obj[kv.key] = parseBlock(itemKeyIndent + 1);
        } else {
          obj[kv.key] = parseYamlScalar(kv.rest);
        }
        while (true) {
          const cont = peekContentIndex(pos);
          if (!cont || cont.indent !== itemKeyIndent) break;
          if (cont.content.startsWith('- ') || cont.content === '-') break;
          const contKv = splitKeyValue(cont.content);
          if (!contKv) break;
          pos = cont.index + 1;
          if (contKv.rest === '|' || contKv.rest === '|-') {
            obj[contKv.key] = readBlockScalar(itemKeyIndent);
          } else if (contKv.rest === '') {
            obj[contKv.key] = parseBlock(itemKeyIndent + 1);
          } else {
            obj[contKv.key] = parseYamlScalar(contKv.rest);
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(afterDash));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (true) {
      const next = peekContentIndex(pos);
      if (!next || next.indent !== mapIndent) break;
      if (next.content.startsWith('- ') || next.content === '-') break;
      const kv = splitKeyValue(next.content);
      if (!kv) {
        throw new Error(`Invalid YAML mapping line ${next.index + 1}: ${next.content}`);
      }
      pos = next.index + 1;
      if (kv.rest === '|' || kv.rest === '|-') {
        obj[kv.key] = readBlockScalar(mapIndent);
      } else if (kv.rest === '') {
        obj[kv.key] = parseBlock(mapIndent + 1);
      } else {
        obj[kv.key] = parseYamlScalar(kv.rest);
      }
    }
    return obj;
  }

  const root = parseBlock(0);
  const trailing = peekContentIndex(pos);
  if (trailing) {
    throw new Error(`Unparsed trailing YAML at line ${trailing.index + 1}: ${trailing.content}`);
  }
  return root;
}

function writeNpmShim(binDir, bodyScript) {
  const shimPath = path.join(binDir, 'npm');
  fs.writeFileSync(shimPath, `#!/usr/bin/env node\n${bodyScript}\n`, { mode: 0o755 });
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'npm.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\nnode "${shimPath}" %*\r\n`, 'utf8');
  }
  return shimPath;
}

function buildEnvWithPrependedPath(binDir, extraEnv = {}) {
  const env = {};
  let existingPath = '';
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path') {
      if (!existingPath && typeof v === 'string') existingPath = v;
      continue;
    }
    env[k] = v;
  }
  env.PATH = existingPath ? `${binDir}${path.delimiter}${existingPath}` : binDir;
  return { ...env, ...extraEnv };
}

function runShellCommand(command, env) {
  if (process.platform === 'win32') {
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
      cwd: PROJECT_DIR,
      env,
      encoding: 'utf8',
      timeout: 30000
    });
  }
  return spawnSync('sh', ['-e', '-c', command], {
    cwd: PROJECT_DIR,
    env,
    encoding: 'utf8',
    timeout: 30000
  });
}

function run() {
  console.log('\n=== Packaging, OIDC Release Workflow & Contributor Onboarding Tests ===\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-packaging-test-'));
  try {
    // Test 1: package.json contract and behavioral prepublishOnly verification
    console.log('Test 1: package.json metadata, 0 deps, bin, files allowlist, and behavioral prepublishOnly...');
    const pkgPath = path.join(PROJECT_DIR, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

    assert.strictEqual(pkg.name, 'videogen-engine', 'package.json name must be videogen-engine');
    assert.strictEqual(pkg.license, 'Apache-2.0', 'package.json license must be Apache-2.0');
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must have 0 runtime dependencies');
    assert.strictEqual(pkg.engines && pkg.engines.node, '>=20.0.0', 'package.json engines.node must be >=20.0.0');
    assert.ok(pkg.bin && typeof pkg.bin === 'object', 'package.json must declare bin object');
    assert.strictEqual(pkg.bin['videogen-engine'], './videogen', 'bin["videogen-engine"] must point to ./videogen');
    assert.strictEqual(pkg.bin.videogen, './videogen', 'bin.videogen must point to ./videogen');
    assert.ok(Array.isArray(pkg.files) && pkg.files.length >= 10, 'package.json must define a strict files allowlist');
    assert.ok(pkg.files.includes('LICENSE'), 'package.json files allowlist must include LICENSE');
    assert.ok(pkg.files.includes('NOTICE'), 'package.json files allowlist must include NOTICE');

    const licensePath = path.join(PROJECT_DIR, 'LICENSE');
    assert.ok(fs.existsSync(licensePath), 'Root LICENSE file must exist');
    const licenseText = fs.readFileSync(licensePath, 'utf8');
    const licenseLines = licenseText.replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
    assert.strictEqual(licenseLines[0], 'Apache License', 'LICENSE must start with "Apache License"');
    assert.strictEqual(licenseLines[1], 'Version 2.0, January 2004', 'LICENSE second line must be "Version 2.0, January 2004"');
    assert.ok(licenseText.includes('http://www.apache.org/licenses/LICENSE-2.0'), 'LICENSE must include Apache 2.0 URL');
    assert.ok(licenseText.includes('END OF TERMS AND CONDITIONS'), 'LICENSE must contain full terms through END OF TERMS AND CONDITIONS');
    assert.ok(licenseText.includes('Copyright 2026 ZIAFU'), 'LICENSE appendix must carry Copyright 2026 ZIAFU');

    const noticePath = path.join(PROJECT_DIR, 'NOTICE');
    assert.ok(fs.existsSync(noticePath), 'Root NOTICE file must exist');
    const noticeText = fs.readFileSync(noticePath, 'utf8');
    assert.ok(noticeText.includes('VideoGenEngine'), 'NOTICE must name VideoGenEngine');
    assert.ok(noticeText.includes('Copyright 2026 ZIAFU (https://github.com/ziafu000/VideoGenEngine)'), 'NOTICE must include ZIAFU copyright and repo URL');
    assert.ok(noticeText.includes('This product includes software developed by ZIAFU.'), 'NOTICE must include attribution line');
    assert.ok(pkg.scripts && typeof pkg.scripts.prepublishOnly === 'string', 'package.json must define prepublishOnly');
    assert.ok(pkg.repository && pkg.repository.url === 'git+https://github.com/ziafu000/VideoGenEngine.git', 'repository.url must be set');
    assert.strictEqual(pkg.homepage, 'https://github.com/ziafu000/VideoGenEngine#readme', 'homepage must be set');
    assert.strictEqual(pkg.bugs && pkg.bugs.url, 'https://github.com/ziafu000/VideoGenEngine/issues', 'bugs.url must be set');
    assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('ai-coding-agents'), 'keywords must include ai-coding-agents');
    assert.ok(!pkg.keywords.includes('anime-series-engine'), 'keywords must not include legacy anime-series-engine');

    const prepubBinDir = path.join(tmpRoot, 'prepub-bin');
    fs.mkdirSync(prepubBinDir, { recursive: true });
    const npmMarkerFile = path.join(tmpRoot, 'prepub-npm-args.txt');
    writeNpmShim(
      prepubBinDir,
      `const fs = require('fs');\nfs.writeFileSync(${JSON.stringify(npmMarkerFile)}, process.argv.slice(2).join(' '), 'utf8');\nprocess.exit(0);`
    );

    const prepubEnv = buildEnvWithPrependedPath(prepubBinDir);
    const prepubOk = runShellCommand(pkg.scripts.prepublishOnly, prepubEnv);
    assert.strictEqual(
      prepubOk.status,
      0,
      `prepublishOnly must succeed on a clean repo (stderr=${prepubOk.stderr})`
    );
    assert.ok(fs.existsSync(npmMarkerFile), 'prepublishOnly must invoke npm test after Zero-Leak preflight passes');
    assert.strictEqual(fs.readFileSync(npmMarkerFile, 'utf8').trim(), 'test', 'prepublishOnly must run "npm test"');

    fs.unlinkSync(npmMarkerFile);
    const failHookPath = path.join(tmpRoot, 'fail_leak_hook.js');
    const doctorAbsPath = path.join(PROJECT_DIR, 'engine', 'doctor.js');
    fs.writeFileSync(
      failHookPath,
      `'use strict';\nconst doctor = require(${JSON.stringify(doctorAbsPath)});\ndoctor.runSecurityChecks = async () => ({ ok: false, issues: ['Simulated Zero-Leak violation'] });\n`,
      'utf8'
    );
    const normalizedHookPath = failHookPath.replace(/\\/g, '/');
    const failNodeOpts = [process.env.NODE_OPTIONS, `--require="${normalizedHookPath}"`].filter(Boolean).join(' ');
    const prepubFail = runShellCommand(
      pkg.scripts.prepublishOnly,
      buildEnvWithPrependedPath(prepubBinDir, { NODE_OPTIONS: failNodeOpts })
    );
    assert.notStrictEqual(prepubFail.status, 0, 'prepublishOnly must fail closed when Zero-Leak preflight reports leaks');
    assert.ok(
      String(prepubFail.stderr || '').includes('[prepublishOnly] Zero-Leak preflight failed') &&
      String(prepubFail.stderr || '').includes('Simulated Zero-Leak violation'),
      `prepublishOnly must report Zero-Leak preflight failure in stderr (got: ${prepubFail.stderr})`
    );
    assert.ok(!fs.existsSync(npmMarkerFile), 'prepublishOnly must not invoke npm test when Zero-Leak preflight fails');
    console.log('  [PASS] package.json metadata, bin, files allowlist, and behavioral prepublishOnly verified.\n');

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
      '.env.example',
      'engine/providers/index.js',
      'engine/tts_providers/index.js',
      'engine/voice_profiles.example.json',
      'examples/storyboards/hello_world_offline.json',
      'skills/agent-onboarding.md',
      'README.md',
      'VISION.md',
      'LICENSE',
      'NOTICE',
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
    assert.ok(
      fs.existsSync(path.join(PROJECT_DIR, 'promo', 'hero_banner.webp')),
      'promo/hero_banner.webp must exist on disk for GitHub/npm raw README rendering'
    );
    assert.ok(
      !packedFiles.includes('promo/hero_banner.webp'),
      'npm tarball must NOT include promo/hero_banner.webp'
    );
    for (const filePath of packedFiles) {
      for (const prefix of forbiddenPrefixes) {
        assert.ok(!filePath.startsWith(prefix), `npm tarball must NOT include "${filePath}" (matches forbidden "${prefix}")`);
      }
      assert.ok(
        filePath !== '.env' && !(filePath.startsWith('.env.') && filePath !== '.env.example') && !/(?:^|\/)[^/]+\.env$/.test(filePath),
        `npm tarball must NOT include secret env file "${filePath}"`
      );
      assert.ok(
        filePath !== 'engine/voice_profiles.json' && filePath !== 'engine/voice_profiles.local.json',
        `npm tarball must NOT include private voice profile file "${filePath}"`
      );
      assert.ok(
        !/^engine\/(?:.+\/)?local_[^/]+\.(?:js|py)$/.test(filePath) && !/^engine\/.+\.local\.[^/]+$/.test(filePath),
        `npm tarball must NOT include private local engine file "${filePath}"`
      );
    }
    console.log(`  [PASS] npm pack --dry-run verified (${packedFiles.length} clean public files, 0 forbidden files).\n`);

    // Test 3: .github/workflows/publish-npm.yml parsed YAML & executable verification
    console.log('Test 3: .github/workflows/publish-npm.yml parsed YAML triggers, permissions, OIDC config & step execution...');
    const workflowPath = path.join(PROJECT_DIR, '.github', 'workflows', 'publish-npm.yml');
    assert.ok(fs.existsSync(workflowPath), '.github/workflows/publish-npm.yml must exist');
    const workflow = parseYamlDocument(fs.readFileSync(workflowPath, 'utf8'));

    assert.deepStrictEqual(Object.keys(workflow.on || {}), ['release'], 'Workflow must trigger ONLY on release');
    assert.deepStrictEqual(workflow.on.release && workflow.on.release.types, ['published'], 'Workflow release trigger must be types: [published]');
    assert.deepStrictEqual(
      workflow.permissions,
      { contents: 'read', 'id-token': 'write' },
      'Workflow permissions must be exactly contents: read and id-token: write'
    );
    assert.strictEqual(workflow.env && workflow.env.NODE_AUTH_TOKEN, undefined, 'OIDC workflow must not set NODE_AUTH_TOKEN');

    const publishJob = workflow.jobs && workflow.jobs.publish;
    assert.ok(publishJob && Array.isArray(publishJob.steps), 'Workflow must define jobs.publish.steps');
    assert.strictEqual(publishJob.env && publishJob.env.NODE_AUTH_TOKEN, undefined, 'Publish job must not set NODE_AUTH_TOKEN');

    const steps = publishJob.steps;
    for (const step of steps) {
      assert.strictEqual(step.env && step.env.NODE_AUTH_TOKEN, undefined, `Step "${step.name}" must not set NODE_AUTH_TOKEN`);
    }

    const checkoutIdx = steps.findIndex(s => typeof s.uses === 'string' && s.uses.startsWith('actions/checkout@'));
    const setupNodeIdx = steps.findIndex(s => typeof s.uses === 'string' && s.uses.startsWith('actions/setup-node@'));
    const npmVerIdx = steps.findIndex(s => s.name === 'Ensure npm >= 11.5.1 for OIDC Trusted Publishing');
    const zeroLeakIdx = steps.findIndex(s => s.name === 'Zero-Leak preflight');
    const testIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.trim() === 'npm test');
    const packIdx = steps.findIndex(s => s.name === 'Verify npm pack tarball allowlist');
    const publishIdx = steps.findIndex(s => typeof s.run === 'string' && s.run.trim() === 'npm publish --provenance --access public');

    assert.ok(checkoutIdx >= 0, 'Workflow must have a checkout step');
    assert.ok(setupNodeIdx > checkoutIdx, 'setup-node must follow checkout');
    assert.strictEqual(String(steps[setupNodeIdx].with && steps[setupNodeIdx].with['node-version']), '22', 'setup-node must use Node.js 22');
    assert.strictEqual(
      steps[setupNodeIdx].with && steps[setupNodeIdx].with['registry-url'],
      undefined,
      'setup-node must NOT set registry-url for OIDC Trusted Publishing (avoids _authToken=${NODE_AUTH_TOKEN})'
    );
    assert.ok(npmVerIdx > setupNodeIdx, 'npm >= 11.5.1 check step must follow setup-node');
    assert.ok(zeroLeakIdx > npmVerIdx, 'Zero-Leak preflight step must follow npm version check');
    assert.ok(testIdx > zeroLeakIdx, 'npm test step must follow Zero-Leak preflight');
    assert.ok(packIdx > testIdx, 'tarball allowlist verification step must follow npm test');
    assert.ok(publishIdx > packIdx, 'npm publish --provenance --access public must run last after all verification gates');

    // Execute the parsed tarball allowlist step against the REAL repo tarball (includes .env.example)
    if (process.platform !== 'win32') {
      const realPackCheck = runShellCommand(steps[packIdx].run, process.env);
      assert.strictEqual(
        realPackCheck.status,
        0,
        `Workflow tarball allowlist step must pass on real repo (including .env.example); stderr=${realPackCheck.stderr}`
      );

      // Exercise the parsed tarball allowlist step against synthetic allowed & forbidden paths
      const packShimBin = path.join(tmpRoot, 'pack-shim-bin');
      fs.mkdirSync(packShimBin, { recursive: true });
      writeNpmShim(
        packShimBin,
        `const args = process.argv.slice(2);
if (args.includes('--json')) {
  const files = JSON.parse(process.env.TEST_PACK_FILES_JSON || '[]').map(p => ({ path: p }));
  process.stdout.write(JSON.stringify([{ files }]));
  process.exit(0);
}
process.exit(0);`
      );
      const allowedPayload = [
        'package.json',
        'videogen',
        '.env.example',
        'engine/voice_profiles.example.json',
        'engine/providers/index.js',
        'examples/storyboards/hello_world_offline.json'
      ];
      const allowedRes = runShellCommand(
        steps[packIdx].run,
        buildEnvWithPrependedPath(packShimBin, { TEST_PACK_FILES_JSON: JSON.stringify(allowedPayload) })
      );
      assert.strictEqual(allowedRes.status, 0, `Tarball allowlist must allow public files including .env.example (stderr=${allowedRes.stderr})`);

      const forbiddenCases = [
        '.env',
        '.env.local',
        '.env.production',
        '.env.example.bak',
        'sub/.env',
        'sub/.env.example',
        'secrets.env',
        'engine/prod.env',
        'engine/voice_profiles.json',
        'engine/voice_profiles.local.json',
        'engine/providers/local_debug.js',
        'engine/tts_providers/local_helper.py',
        'engine/config.local.js',
        'engine/__pycache__/a.pyc',
        'engine/tts_providers/kokoro_engine.pyc',
        'tests/test_packaging_and_release_config.js',
        'storyboards/ep1.json',
        'assets/voice.wav',
        'promo/index.html',
        'promo/hero_banner.webp',
        '.github/workflows/publish-npm.yml',
        '.githooks/pre-commit'
      ];
      for (const badFile of forbiddenCases) {
        const res = runShellCommand(
          steps[packIdx].run,
          buildEnvWithPrependedPath(packShimBin, { TEST_PACK_FILES_JSON: JSON.stringify(['package.json', badFile]) })
        );
        assert.notStrictEqual(res.status, 0, `Tarball allowlist must reject forbidden file "${badFile}"`);
        assert.ok(
          String(res.stderr || '').includes('Forbidden files in npm tarball:') && String(res.stderr || '').includes(badFile),
          `Tarball allowlist must report "${badFile}" in stderr (got: ${res.stderr})`
        );
      }

      // Exercise the parsed npm >= 11.5.1 check step against 11.5.1 (pass) and 11.5.0 (fail closed when upgrade stays 11.5.0)
      const npmVerShimBin = path.join(tmpRoot, 'npmver-shim-bin');
      fs.mkdirSync(npmVerShimBin, { recursive: true });
      const upgradeLogFile = path.join(tmpRoot, 'npm-upgrade.log');
      writeNpmShim(
        npmVerShimBin,
        `const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write((process.env.TEST_NPM_VERSION || '11.5.1') + '\\n');
  process.exit(0);
}
if (args[0] === 'install') {
  fs.writeFileSync(${JSON.stringify(upgradeLogFile)}, args.join(' '), 'utf8');
  process.exit(0);
}
process.exit(1);`
      );
      const okVerRes = runShellCommand(
        steps[npmVerIdx].run,
        buildEnvWithPrependedPath(npmVerShimBin, { TEST_NPM_VERSION: '11.5.1' })
      );
      assert.strictEqual(okVerRes.status, 0, 'npm version step must accept npm 11.5.1');
      assert.ok(!fs.existsSync(upgradeLogFile), 'npm 11.5.1 must not trigger global npm upgrade');

      const oldVerRes = runShellCommand(
        steps[npmVerIdx].run,
        buildEnvWithPrependedPath(npmVerShimBin, { TEST_NPM_VERSION: '11.5.0' })
      );
      assert.notStrictEqual(oldVerRes.status, 0, 'npm version step must fail closed if npm remains < 11.5.1');
      assert.ok(
        String(oldVerRes.stderr || '').includes('npm >= 11.5.1 is required for OIDC Trusted Publishing'),
        `npm version step must report version requirement failure (got: ${oldVerRes.stderr})`
      );
      assert.ok(fs.existsSync(upgradeLogFile), 'npm 11.5.0 must attempt npm install -g npm@latest');
    }
    console.log('  [PASS] .github/workflows/publish-npm.yml parsed model & executable steps verified.\n');

    // Test 4: .github/ISSUE_TEMPLATE/new-provider-adapter.yml parsed YAML form schema
    console.log('Test 4: .github/ISSUE_TEMPLATE/new-provider-adapter.yml parsed form schema & links...');
    const templatePath = path.join(PROJECT_DIR, '.github', 'ISSUE_TEMPLATE', 'new-provider-adapter.yml');
    assert.ok(fs.existsSync(templatePath), '.github/ISSUE_TEMPLATE/new-provider-adapter.yml must exist');
    const template = parseYamlDocument(fs.readFileSync(templatePath, 'utf8'));

    assert.strictEqual(typeof template.name, 'string', 'Issue template must define name');
    assert.ok(template.name.trim().length > 0, 'Issue template name must be non-empty');
    assert.strictEqual(typeof template.description, 'string', 'Issue template must define description');
    assert.ok(Array.isArray(template.labels) && template.labels.includes('provider'), 'Issue template must include provider label');
    assert.ok(Array.isArray(template.body) && template.body.length >= 6, 'Issue template must define structured body items');

    const introBlock = template.body.find(item => item && item.type === 'markdown');
    assert.ok(introBlock && introBlock.attributes && typeof introBlock.attributes.value === 'string', 'Issue template must include markdown intro block');
    const mdLinks = [];
    const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g;
    let m;
    while ((m = linkRe.exec(introBlock.attributes.value)) !== null) {
      mdLinks.push({ label: m[1], href: m[2] });
    }
    assert.ok(mdLinks.length >= 2, 'Issue template intro must link to VISION.md and CONTRIBUTING.md');
    for (const link of mdLinks) {
      assert.ok(
        link.href.startsWith('https://github.com/ziafu000/VideoGenEngine/blob/main/'),
        `Issue template link "${link.label}" must use an absolute GitHub repo URL (got "${link.href}")`
      );
    }
    assert.ok(mdLinks.some(l => l.href.endsWith('/VISION.md')), 'Issue template must link to VISION.md');
    assert.ok(mdLinks.some(l => l.href.endsWith('/CONTRIBUTING.md')), 'Issue template must link to CONTRIBUTING.md');

    const byId = new Map(template.body.filter(i => i && i.id).map(i => [i.id, i]));
    const category = byId.get('category');
    assert.ok(category && category.type === 'dropdown' && category.validations && category.validations.required === true, 'category dropdown must be required');
    assert.ok(Array.isArray(category.attributes.options) && category.attributes.options.some(o => o.includes('engine/providers/')), 'category must include visual providers');
    assert.ok(category.attributes.options.some(o => o.includes('engine/tts_providers/')), 'category must include TTS providers');

    const providerName = byId.get('provider_name');
    assert.ok(providerName && providerName.type === 'input' && providerName.validations && providerName.validations.required === true, 'provider_name input must be required');

    const mode = byId.get('mode');
    assert.ok(mode && mode.type === 'dropdown' && mode.validations && mode.validations.required === true, 'mode dropdown must be required');
    assert.ok(Array.isArray(mode.attributes.options) && mode.attributes.options.length >= 4, 'mode dropdown must list headless, local-gpu, local-cpu, and cdp-browser options');

    const requirements = byId.get('requirements');
    assert.ok(requirements && requirements.type === 'textarea' && requirements.validations && requirements.validations.required === true, 'requirements textarea must be required');

    const checklist = byId.get('checklist');
    assert.ok(checklist && checklist.type === 'checkboxes' && Array.isArray(checklist.attributes.options), 'checklist must be a checkboxes field');
    const requiredCheckLabels = checklist.attributes.options.filter(o => o && o.required === true).map(o => o.label);
    assert.ok(requiredCheckLabels.length >= 3, 'checklist must require zero-deps, registry contract, and offline tests');
    console.log('  [PASS] .github/ISSUE_TEMPLATE/new-provider-adapter.yml parsed form schema & links verified.\n');

    console.log('=== ALL PACKAGING & RELEASE CONFIG TESTS PASSED ===\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run();

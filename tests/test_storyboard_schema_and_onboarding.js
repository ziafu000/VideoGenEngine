'use strict';

/**
 * Wave 4 Verification Suite:
 * - Canonical examples/storyboards/schema_v2.json (Draft 2020-12) & runtime engine/storyboard_validator.js
 * - .env quote stripping (config.parseEnvLine)
 * - SSOT synchronization (shots[].dialogue & voice_profiles.*.voice across tts, subtitles, compositor)
 * - Uniform path containment & traversal rejection
 * - Unknown CLI flag rejection & English-first public CLI/tooling surface (VG-Q3)
 * - promo/ binary media cleanup (< 500 KB, zero dangling README links) (VG-Q1)
 * - Offline E2E assembly & idempotent re-run of examples/storyboards/hello_world_offline.json
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const doctor = require('../engine/doctor');
const validator = require('../engine/storyboard_validator');
const tts = require('../engine/tts');
const subtitles = require('../engine/subtitles');
const compositor = require('../engine/compositor');
const shorts = require('../engine/shorts');
const podcastClipper = require('../engine/podcast_clipper');
const archive = require('../engine/archive');
const pipelineLoop = require('../engine/pipeline_loop');

const PROJECT_DIR = config.PROJECT_DIR;
const VIDEOGEN_BIN = path.join(PROJECT_DIR, 'videogen');

console.log('=== RUNNING WAVE 4 SCHEMA, VALIDATOR & ONBOARDING TEST SUITE ===\n');

function makeSolidPng(r, g, b, width = 64, height = 36) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = (r + x) & 0xff;
      row[2 + x * 3] = (g + y) & 0xff;
      row[3 + x * 3] = b & 0xff;
    }
    rows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rows));
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * Lightweight JSON Schema Draft 2020-12 structural validator for verifying
 * concrete storyboards directly against examples/storyboards/schema_v2.json.
 */
function checkAgainstJsonSchema(value, schemaNode, rootSchema, jsonPath = '$', errors = []) {
  if (!schemaNode || typeof schemaNode !== 'object') return errors;
  let node = schemaNode;
  if (node.$ref) {
    const refPath = String(node.$ref).replace(/^#\//, '').split('/');
    let resolved = rootSchema;
    for (const seg of refPath) resolved = resolved && resolved[seg];
    assert.ok(resolved, `Unresolved $ref in schema_v2.json: ${node.$ref}`);
    node = resolved;
  }

  if (node.oneOf) {
    const anyOk = node.oneOf.some(branch => checkAgainstJsonSchema(value, branch, rootSchema, jsonPath, []).length === 0);
    if (!anyOk) errors.push(`${jsonPath}: value did not match any oneOf branch`);
    return errors;
  }

  if (node.type) {
    const allowedTypes = Array.isArray(node.type) ? node.type : [node.type];
    const jsType = value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : typeof value === 'number'
          ? (Number.isInteger(value) ? 'integer' : 'number')
          : typeof value;
    const typeOk = allowedTypes.includes(jsType) || (jsType === 'integer' && allowedTypes.includes('number'));
    if (!typeOk) {
      errors.push(`${jsonPath}: expected type ${allowedTypes.join('|')}, got ${jsType}`);
      return errors;
    }
  }

  if (Array.isArray(node.enum) && !node.enum.includes(value)) {
    errors.push(`${jsonPath}: value "${value}" not in enum [${node.enum.join(', ')}]`);
  }

  if (typeof value === 'string') {
    if (typeof node.minLength === 'number' && value.length < node.minLength) {
      errors.push(`${jsonPath}: string shorter than minLength ${node.minLength}`);
    }
    if (typeof node.pattern === 'string' && !new RegExp(node.pattern).test(value)) {
      errors.push(`${jsonPath}: string "${value}" failed pattern ${node.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof node.minimum === 'number' && value < node.minimum) {
      errors.push(`${jsonPath}: ${value} < minimum ${node.minimum}`);
    }
    if (typeof node.exclusiveMinimum === 'number' && value <= node.exclusiveMinimum) {
      errors.push(`${jsonPath}: ${value} <= exclusiveMinimum ${node.exclusiveMinimum}`);
    }
    if (typeof node.maximum === 'number' && value > node.maximum) {
      errors.push(`${jsonPath}: ${value} > maximum ${node.maximum}`);
    }
  }

  if (Array.isArray(value) && node.items) {
    for (let i = 0; i < value.length; i++) {
      checkAgainstJsonSchema(value[i], node.items, rootSchema, `${jsonPath}[${i}]`, errors);
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(node.required)) {
      for (const req of node.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req)) {
          errors.push(`${jsonPath}: missing required property "${req}"`);
        }
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (node.properties && Object.prototype.hasOwnProperty.call(node.properties, k)) {
        checkAgainstJsonSchema(v, node.properties[k], rootSchema, `${jsonPath}.${k}`, errors);
      } else if (node.additionalProperties === false) {
        errors.push(`${jsonPath}.${k}: additionalProperties not allowed`);
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        checkAgainstJsonSchema(v, node.additionalProperties, rootSchema, `${jsonPath}.${k}`, errors);
      }
    }
  }

  return errors;
}

function extractDocLinks(markdownText) {
  const withoutFences = String(markdownText || '').replace(/```[\s\S]*?```/g, '');
  const links = [];

  const mdRegex = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = mdRegex.exec(withoutFences)) !== null) {
    links.push({ kind: 'markdown', target: m[1].trim() });
  }

  const htmlRegex = /<(video|a|img|source)\b[^>]*?\b(src|href)\s*=\s*"([^"]+)"/gi;
  while ((m = htmlRegex.exec(withoutFences)) !== null) {
    links.push({ kind: m[1].toLowerCase(), attr: m[2].toLowerCase(), target: m[3].trim() });
  }

  return links;
}

function assertDocLinkIntegrity(docRelPath) {
  const docAbs = path.join(PROJECT_DIR, docRelPath);
  const docDir = path.dirname(docAbs);
  const content = fs.readFileSync(docAbs, 'utf8');
  const links = extractDocLinks(content);
  assert.ok(links.length > 0, `${docRelPath} must contain parsed links`);

  const repoPrefixRe = /^https:\/\/github\.com\/ziafu000\/VideoGenEngine\/(?:blob|tree)\/main\/(.+)$/;
  for (const link of links) {
    const cleanTarget = link.target.split('#')[0].split('?')[0];
    if (!cleanTarget) continue;

    const repoMatch = cleanTarget.match(repoPrefixRe);
    if (repoMatch) {
      const targetAbs = path.resolve(PROJECT_DIR, repoMatch[1]);
      assert.ok(
        fs.existsSync(targetAbs),
        `${docRelPath} repo link "${link.target}" does not exist on disk (${targetAbs})`
      );
      continue;
    }

    if (/^(?:https?:|mailto:|tel:)/i.test(cleanTarget)) continue;

    const localAbs = path.resolve(docDir, cleanTarget);
    assert.ok(
      fs.existsSync(localAbs),
      `${docRelPath} relative link "${link.target}" does not exist on disk (${localAbs})`
    );
  }
  return links;
}
function substituteTemplatePlaceholders(obj) {
  const clone = JSON.parse(JSON.stringify(obj));
  const replaceNode = (node, key = '') => {
    if (typeof node === 'string' && validator.PLACEHOLDER_REGEX.test(node)) {
      if (key === 'aspect_ratio' || key === 'ratio') return '16:9';
      if (key === 'resolution') return '1080p';
      if (key === 'provider') return node.includes('gateway') ? 'gateway' : 'vieneu';
      if (key === 'shots_count') return 4;
      if (key === 'duration_per_shot_sec' || key === 'duration_sec' || key === 'duration' || key === 'duration_seconds') return 10;
      if (key === 'total_duration_sec') return 40;
      if (key === 'target_density_wps') return 2.5;
      return 'sample_concrete_value';
    }
    if (Array.isArray(node)) return node.map(item => replaceNode(item, key));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = k === '$schema' ? v : replaceNode(v, k);
      }
      return out;
    }
    return node;
  };
  return replaceNode(clone);
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-wave4-test-'));

  try {
    // =========================================================================
    // Test 1: schema_v2.json & all examples/storyboards/*.json validation
    // =========================================================================
    console.log('Test 1: schema_v2.json Draft 2020-12 & examples/storyboards/*.json validation...');
    const schemaPath = path.join(PROJECT_DIR, 'examples', 'storyboards', 'schema_v2.json');
    assert.ok(fs.existsSync(schemaPath), 'examples/storyboards/schema_v2.json must exist');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    assert.strictEqual(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.strictEqual(schema.$id, 'https://raw.githubusercontent.com/ziafu000/VideoGenEngine/main/examples/storyboards/schema_v2.json');
    assert.strictEqual(schema.additionalProperties, true, 'schema_v2.json must allow forward extensibility');

    const expectedSections = [
      'project', 'geometry', 'timeline', 'voice', 'voice_profiles', 'visuals',
      'subtitles', 'audio_mix', 'previz', 'characters', 'title_card', 'closing_card',
      'youtube', 'facebook', 'tiktok', 'shorts', 'shots'
    ];
    for (const sec of expectedSections) {
      assert.ok(schema.properties[sec], `schema_v2.json must define "${sec}"`);
    }

    const examplesDir = path.join(PROJECT_DIR, 'examples', 'storyboards');
    const exampleFiles = fs.readdirSync(examplesDir).filter(f => f.endsWith('.json') && f !== 'schema_v2.json').sort();
    assert.ok(exampleFiles.includes('hello_world_offline.json'), 'hello_world_offline.json must exist');

    for (const file of exampleFiles) {
      const full = path.join(examplesDir, file);
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (file === 'podcast_short_template.json') {
        assert.ok(Array.isArray(parsed.scenes), 'podcast_short_template.json must parse as valid clip spec');
        continue;
      }

      assert.strictEqual(parsed.$schema, schema.$id, `${file} must point $schema to canonical schema_v2.json`);
      const templateCheck = validator.validateStoryboard(parsed, { allowPlaceholders: true });
      assert.strictEqual(templateCheck.valid, true, `${file} failed validator with allowPlaceholders: ${templateCheck.errors.join('; ')}`);

      const rawText = fs.readFileSync(full, 'utf8');
      const hasPlaceholders = validator.PLACEHOLDER_REGEX.test(rawText);

      if (!hasPlaceholders) {
        const strictCheck = validator.validateStoryboard(parsed);
        assert.strictEqual(strictCheck.valid, true, `${file} must pass strict validation: ${strictCheck.errors.join('; ')}`);
        assert.strictEqual(strictCheck.warnings.length, 0, `${file} must have 0 warnings: ${strictCheck.warnings.join('; ')}`);
        const schemaErrors = checkAgainstJsonSchema(parsed, schema, schema);
        assert.deepStrictEqual(schemaErrors, [], `${file} failed schema_v2.json check: ${schemaErrors.join('; ')}`);
      } else {
        // Templates contain ${...} placeholders: strict runtime validation must reject them,
        // and once placeholders are filled they must satisfy both schema_v2.json and strict validator.
        const strictCheck = validator.validateStoryboard(parsed);
        assert.strictEqual(strictCheck.valid, false, `Template ${file} with placeholders must be rejected by strict runtime validator`);
        assert.ok(strictCheck.errors.some(e => e.includes('unresolved template placeholder')), `${file} strict check must report unresolved placeholder`);

        const concreted = substituteTemplatePlaceholders(parsed);
        const concreteSchemaErrs = checkAgainstJsonSchema(concreted, schema, schema);
        assert.deepStrictEqual(concreteSchemaErrs, [], `Concreted ${file} failed schema_v2.json: ${concreteSchemaErrs.join('; ')}`);
        const concreteVal = validator.validateStoryboard(concreted);
        assert.strictEqual(concreteVal.valid, true, `Concreted ${file} failed strict validator: ${concreteVal.errors.join('; ')}`);
      }
    }

    // Negative validator checks (field-level JSON paths)
    const badSb = {
      project: { id: '../escape' },
      output_resolution: { width: 1280 },
      geometry: { aspect_ratio: '21:9', resolution: '480p', output_resolution: { height: 720 } },
      voice: { provider: 'unknown-tts' },
      voice_profiles: {
        Hero: { voice: '', voiceName: '   ', searchKey: '' }
      },
      previz: {
        environment: 'invalid_env',
        timeout_ms: 500,
        assets: [{ path: '../../evil.glb', forma_file: '../evil.pipe' }]
      },
      title_card: { font_path: '../../evil.ttf', subtitle_font_path: '../sub.ttf' },
      closing_card: { font_path: '../../close.ttf', position: 'left', max_chars_per_line: 4 },
      audio_mix: { voice_volume: -1, bgm_path: '../../etc/passwd', normalize: { target_lufs: 10 } },
      shots: [
        {
          id: 'shot/../../evil',
          duration: -3,
          prompt: 'Use ${UNFILLED_TOKEN}\0',
          clause_id: '../bad_clause',
          subtitle_layer: 'sideways',
          audio: { clause_id: 'a/b', file: '../../audio.mp3', sub_layer: 'invalid' },
          previz: { assets: [{ path: '../shot.glb', forma_file: '../../shot.pipe' }] }
        }
      ]
    };
    const badRes = validator.validateStoryboard(badSb);
    assert.strictEqual(badRes.valid, false);
    for (const expectedPath of [
      '$.project.id',
      '$.output_resolution.height',
      '$.geometry.aspect_ratio',
      '$.geometry.resolution',
      '$.geometry.output_resolution.width',
      '$.voice.provider',
      '$.voice_profiles.Hero.voice',
      '$.voice_profiles.Hero.voiceName',
      '$.voice_profiles.Hero.searchKey',
      '$.previz.environment',
      '$.previz.timeout_ms',
      '$.previz.assets[0].path',
      '$.previz.assets[0].forma_file',
      '$.title_card.font_path',
      '$.title_card.subtitle_font_path',
      '$.closing_card.font_path',
      '$.closing_card.position',
      '$.closing_card.max_chars_per_line',
      '$.audio_mix.voice_volume',
      '$.audio_mix.bgm_path',
      '$.audio_mix.normalize.target_lufs',
      '$.shots[0].id',
      '$.shots[0].duration',
      '$.shots[0].clause_id',
      '$.shots[0].subtitle_layer',
      '$.shots[0].audio.clause_id',
      '$.shots[0].audio.file',
      '$.shots[0].audio.sub_layer',
      '$.shots[0].previz.assets[0].path',
      '$.shots[0].previz.assets[0].forma_file'
    ]) {
      assert.ok(badRes.errors.some(e => e.includes(expectedPath)), `Must report ${expectedPath}`);
    }
    assert.ok(badRes.errors.some(e => e.includes('$.shots[0].prompt') && e.includes('null byte')), 'Must report null byte');
    assert.ok(badRes.errors.some(e => e.includes('$.shots[0].prompt') && e.includes('unresolved template placeholder')), 'Must report unresolved placeholder');
    assert.throws(() => validator.assertValidStoryboard(badSb, 'bad.json'), /Invalid storyboard \(bad\.json\)/);

    const placeholderTraversal = validator.validateStoryboard({
      project_name: '${ID}/../../evil',
      bgm_path: '${DIR}/../../secret.mp3',
      shots: [{ id: 'shot_01' }]
    }, { allowPlaceholders: true });
    assert.strictEqual(placeholderTraversal.valid, false, 'allowPlaceholders must not bypass traversal checks');
    assert.ok(placeholderTraversal.errors.some(e => e.includes('$.project_name')));
    assert.ok(placeholderTraversal.errors.some(e => e.includes('$.bgm_path')));
    console.log('  [PASS] schema_v2.json and storyboard_validator.js verified across valid, template, and invalid inputs.\n');

    // =========================================================================
    // Test 2: .env quote stripping (config.parseEnvLine) & Zero-Leak .env parity
    // =========================================================================
    console.log('Test 2: config.parseEnvLine() quote stripping, escaped backslashes & Zero-Leak .env parity...');
    assert.strictEqual(config.parseEnvLine(''), null);
    assert.strictEqual(config.parseEnvLine('   # comment line'), null);
    assert.deepStrictEqual(
      config.parseEnvLine('F5_REF_TEXT="Transcript of the reference voice sample here"\r'),
      { key: 'F5_REF_TEXT', value: 'Transcript of the reference voice sample here' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('export VIDEOGEN_GATEWAY_URL="https://gateway.example.com/v1" # inline comment'),
      { key: 'VIDEOGEN_GATEWAY_URL', value: 'https://gateway.example.com/v1' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine("YOUTUBE_CHANNELS_JSON='{\"main\":\"UC123\"}'"),
      { key: 'YOUTUBE_CHANNELS_JSON', value: '{"main":"UC123"}' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('VIDEOGEN_GATEWAY_URL=https://gateway.example.com/v1'),
      { key: 'VIDEOGEN_GATEWAY_URL', value: 'https://gateway.example.com/v1' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('VIDEOGEN_GATEWAY_URL="https://gateway.example.com/v1"'),
      { key: 'VIDEOGEN_GATEWAY_URL', value: 'https://gateway.example.com/v1' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('WIN_DIR="D:\\\\Videos\\\\"'),
      { key: 'WIN_DIR', value: 'D:\\Videos\\' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('F5_REF_TEXT="foo\\\\" # trailing comment'),
      { key: 'F5_REF_TEXT', value: 'foo\\' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('QUOTED_MIX="a\\\\\\"b"'),
      { key: 'QUOTED_MIX', value: 'a\\"b' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('COLOR_HEX=#F5C518 # accent color'),
      { key: 'COLOR_HEX', value: '#F5C518' }
    );
    assert.deepStrictEqual(
      config.parseEnvLine('EMPTY_QUOTED=""'),
      { key: 'EMPTY_QUOTED', value: '' }
    );

    const leakEnvRepo = path.join(tmpDir, 'leak_env_parity_repo');
    fs.mkdirSync(path.join(leakEnvRepo, '.githooks'), { recursive: true });
    const hookCopy = path.join(leakEnvRepo, '.githooks', 'pre-commit');
    fs.copyFileSync(path.join(PROJECT_DIR, '.githooks', 'pre-commit'), hookCopy);
    fs.chmodSync(hookCopy, 0o755);
    execFileSync('git', ['init', '-q'], { cwd: leakEnvRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: leakEnvRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: leakEnvRepo });
    fs.writeFileSync(
      path.join(leakEnvRepo, '.env'),
      [
        'export ZERO_LEAK_BLOCKLIST = "ExportedSecretBrand" # private channel',
        'export YOUTUBE_CHANNELS_JSON = \'{"my_secret_alias":"' + 'UC' + '7777888899990000111122"}\' # main'
      ].join('\n') + '\n',
      'utf8'
    );

    const doctorPatterns = doctor.buildLeakPatterns(leakEnvRepo);
    assert.ok(doctorPatterns.some(p => p.regex.test('ExportedSecretBrand')), 'doctor must extract exported quoted ZERO_LEAK_BLOCKLIST with inline comment');
    assert.ok(doctorPatterns.some(p => p.regex.test('my_secret_alias')), 'doctor must extract exported single-quoted YOUTUBE_CHANNELS_JSON alias with inline comment');

    const posixBinDir = path.join(tmpDir, 'posix_bin_parity');
    fs.mkdirSync(posixBinDir, { recursive: true });
    for (const tool of ['sh', 'git', 'grep', 'sed', 'tr', 'awk', 'xargs']) {
      const resolvedTool = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (resolvedTool && fs.existsSync(resolvedTool)) {
        fs.symlinkSync(resolvedTool, path.join(posixBinDir, tool));
      }
    }
    for (const [modeLabel, envOverride] of [
      ['node', process.env],
      ['posix', { ...process.env, PATH: posixBinDir }]
    ]) {
      for (const secretText of ['ExportedSecretBrand\n', 'my_secret_alias\n']) {
        const leakFile = path.join(leakEnvRepo, 'staged_leak.txt');
        fs.writeFileSync(leakFile, secretText, 'utf8');
        execFileSync('git', ['add', '--', 'staged_leak.txt'], { cwd: leakEnvRepo });
        const hookRes = spawnSync(modeLabel === 'posix' ? path.join(posixBinDir, 'sh') : 'sh', [hookCopy], {
          cwd: leakEnvRepo,
          encoding: 'utf8',
          env: envOverride
        });
        execFileSync('git', ['reset', '-q', '--', 'staged_leak.txt'], { cwd: leakEnvRepo });
        fs.unlinkSync(leakFile);
        assert.strictEqual(hookRes.status, 1, `pre-commit (${modeLabel}) must block ${secretText.trim()}`);
      }
    }
    console.log('  [PASS] parseEnvLine() and Zero-Leak .env parser parity verified.\n');

    // =========================================================================
    // Test 3: SSOT field sync (shots[].dialogue & voice_profiles.*.voice)
    // =========================================================================
    console.log('Test 3: SSOT sync for shots[].dialogue and voice_profiles.*.voice...');
    const dialogueShot = { id: 'shot_01', speaker: 'Hero', dialogue: 'Hello from canonical dialogue field.' };
    assert.strictEqual(tts.getShotVoiceoverText(dialogueShot, 0, [dialogueShot], true), 'Hello from canonical dialogue field.');
    assert.strictEqual(tts.getShotVoiceoverText(dialogueShot, 0, [dialogueShot], false), 'Hello from canonical dialogue field.');

    // Legacy compatibility preserved
    const legacyShot = { id: 'shot_02', audio: { voiceover: 'Legacy audio voiceover.' } };
    assert.strictEqual(tts.getShotVoiceoverText(legacyShot, 0, [legacyShot], true), 'Legacy audio voiceover.');
    const voiceTextShot = { id: 'shot_03', voice: { text: 'Voice text wins.' }, dialogue: 'Fallback dialogue.' };
    assert.strictEqual(tts.getShotVoiceoverText(voiceTextShot, 0, [voiceTextShot], true), 'Voice text wins.');

    // voice_profiles.*.voice resolution + searchKey derivation + legacy compatibility
    const profFromVoice = tts.resolveElevenLabsProfile({ voice: 'Rachel - Calm Narrator', speed: 1.0 });
    assert.strictEqual(profFromVoice.voiceName, 'Rachel - Calm Narrator');
    assert.strictEqual(profFromVoice.searchKey, 'Rachel');
    const profLegacyCamel = tts.resolveElevenLabsProfile({ voiceName: 'Adam', searchKey: 'AdamKey' });
    assert.strictEqual(profLegacyCamel.voiceName, 'Adam');
    assert.strictEqual(profLegacyCamel.searchKey, 'AdamKey');
    const profLegacySnake = tts.resolveElevenLabsProfile({ voice_name: 'Marcus - Robotic' });
    assert.strictEqual(profLegacySnake.voiceName, 'Marcus - Robotic');
    assert.strictEqual(profLegacySnake.searchKey, 'Marcus');
    const profWhitespace = tts.resolveElevenLabsProfile({ voiceName: '   ', voice: '   ', searchKey: '  ' });
    assert.strictEqual(profWhitespace.voiceName, 'Brian - Relatable Everyman');
    assert.strictEqual(profWhitespace.searchKey, 'Brian');
    const profWhitespaceFallback = tts.resolveElevenLabsProfile({ voiceName: '   ', voice: 'Clara - Crisp', searchKey: '  ' });
    assert.strictEqual(profWhitespaceFallback.voiceName, 'Clara - Crisp');
    assert.strictEqual(profWhitespaceFallback.searchKey, 'Clara');

    // VieNeu-TTS honors storyboard.project_name identically to sibling TTS engines
    const vieneuSlug = `vieneu_proj_parity_${process.pid}_${Date.now()}`;
    const expectedVieNeuDir = path.resolve(config.AUDIO_DIR, vieneuSlug);
    try {
      const actualVieNeuDir = await tts.generateAllVoicesVieNeu({
        project_name: vieneuSlug,
        shots: [{ id: 'shot_01', dialogue: '' }]
      });
      assert.strictEqual(actualVieNeuDir, expectedVieNeuDir);
    } finally {
      try { if (fs.existsSync(expectedVieNeuDir)) fs.rmSync(expectedVieNeuDir, { recursive: true, force: true }); } catch {}
    }

    // Subtitles ASS + SRT both read shot.dialogue
    const subOutAss = path.join(tmpDir, 'dialogue_test.ass');
    const subOutSrt = path.join(tmpDir, 'dialogue_test.srt');
    subtitles.generateSubtitles(
      { aspect_ratio: '16:9', shots: [dialogueShot] },
      [{ shotId: 'shot_01', duration: 4.0, audioDuration: 2.5 }],
      subOutAss
    );
    assert.ok(fs.readFileSync(subOutAss, 'utf8').includes('Hello from canonical dialogue field.'), 'ASS subtitles must include shots[].dialogue');
    assert.ok(fs.readFileSync(subOutSrt, 'utf8').includes('Hello from canonical dialogue field.'), 'SRT subtitles must include shots[].dialogue');
    console.log('  [PASS] shots[].dialogue and voice_profiles.*.voice synchronized with full legacy compatibility.\n');

    // =========================================================================
    // Test 4: Uniform path traversal rejection
    // =========================================================================
    console.log('Test 4: Uniform path traversal rejection across shorts, podcast_clipper, validator & archive...');
    const dummyVideo = path.join(tmpDir, 'dummy_master.mp4');
    fs.writeFileSync(dummyVideo, Buffer.alloc(64));

    await assert.rejects(
      () => shorts.generateAllShorts({
        storyboard: { shorts: [{ id: '../../escape_short', start_time: '00:00:00', duration: 2 }] },
        masterVideoPath: dummyVideo,
        outputDir: path.join(tmpDir, 'shorts_out')
      }),
      /Unsafe short id rejected/i
    );

    for (const badOut of ['../../evil_clean.mp4', '.', '..', '   ']) {
      await assert.rejects(
        () => podcastClipper.buildPodcastShorts({
          project_id: 'safe_clip',
          clean_output_filename: badOut,
          style: 'clean',
          source_video: dummyVideo
        }, { outDir: path.join(tmpDir, 'clips_out') }),
        /Unsafe output filename rejected/i
      );
      await assert.rejects(
        () => podcastClipper.buildPodcastShorts({
          project_id: 'safe_clip',
          motion_output_filename: badOut,
          style: 'motion',
          source_video: dummyVideo
        }, { outDir: path.join(tmpDir, 'clips_out') }),
        /Unsafe output filename rejected/i
      );
    }

    await assert.rejects(
      () => podcastClipper.buildPodcastShorts({
        project_id: '../evil_project',
        style: 'clean',
        source_video: dummyVideo
      }, { outDir: path.join(tmpDir, 'clips_out') }),
      /Unsafe project_id rejected/i
    );

    assert.throws(
      () => pipelineLoop.resolveStoryboard({ project_name: '../escape', shots: [{ id: 'shot_01' }] }),
      /Invalid storyboard/i
    );

    // archiveProject gracefully skips when DEST_ORIGINAL / DEST_FINAL are null/unset
    const origDestOrig = config.DEST_ORIGINAL;
    const origDestFinal = config.DEST_FINAL;
    try {
      config.DEST_ORIGINAL = null;
      config.DEST_FINAL = null;
      const archRes = await archive.archiveProject({ storyboardPath: null });
      assert.strictEqual(archRes, false);
    } finally {
      config.DEST_ORIGINAL = origDestOrig;
      config.DEST_FINAL = origDestFinal;
    }
    console.log('  [PASS] Path traversal and unsafe identifier rejections verified.\n');

    // =========================================================================
    // Test 5: Unknown CLI flag rejection & English-first public CLI surface
    // =========================================================================
    console.log('Test 5: Unknown CLI flag rejection & English-first CLI/doctor output...');
    const allCliCommands = [
      'bridge', 'doctor', 'check', 'providers', 'explainer', 'character', 'characters',
      'asset3d', 'previz', 'render', 'voice', 'subs', 'assemble', 'verify', 'shorts',
      'podcast-short', 'podcast', 'tiktok', 'thumb', 'thumbnail', 'archive', 'upload',
      'facebook', 'run', 'loop'
    ];
    for (const cmd of allCliCommands) {
      for (const bogusFlag of ['--bogus-unknown-flag', '-x']) {
        const res = spawnSync(process.execPath, [VIDEOGEN_BIN, cmd, 'examples/storyboards/hello_world_offline.json', bogusFlag], {
          encoding: 'utf8',
          timeout: 10000
        });
        assert.strictEqual(res.status, 1, `Command "${cmd}" must exit 1 on unknown flag ${bogusFlag}, got ${res.status}`);
        assert.match(res.stderr, /Unknown flag/i, `Command "${cmd}" must report unknown flag ${bogusFlag}`);
        assert.match(res.stderr, /--help/, `Command "${cmd}" must include --help hint`);
      }
    }

    for (const [cmd, emptyFlag] of [
      ['render', '--provider='],
      ['upload', '--channel='],
      ['previz', '--style='],
      ['facebook', '--schedule=']
    ]) {
      const emptyRes = spawnSync(process.execPath, [VIDEOGEN_BIN, cmd, 'examples/storyboards/hello_world_offline.json', emptyFlag], {
        encoding: 'utf8',
        timeout: 10000
      });
      assert.strictEqual(emptyRes.status, 1, `Command "${cmd}" must exit 1 on empty value ${emptyFlag}`);
      assert.match(emptyRes.stderr, /Missing value/i, `Command "${cmd}" must report missing value for ${emptyFlag}`);
    }

    // Legacy nonexistent fallback removed from upload and archive
    for (const cmd of ['upload', 'archive']) {
      const missingRes = spawnSync(process.execPath, [VIDEOGEN_BIN, cmd], { encoding: 'utf8', timeout: 10000 });
      assert.strictEqual(missingRes.status, 1, `Command "${cmd}" with no args must exit 1`);
      assert.ok(!missingRes.stderr.includes('example_anime_series.json'), `${cmd} must not reference legacy example_anime_series.json`);
    }

    // English-first --help output
    const helpRes = spawnSync(process.execPath, [VIDEOGEN_BIN, '--help'], { encoding: 'utf8', timeout: 10000 });
    assert.strictEqual(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('Commands:'), '--help must be in English');
    for (const legacyPhrase of ['Lệnh điều phối', 'Anime Series', 'ổ D:', 'Radix UI']) {
      assert.ok(!helpRes.stdout.includes(legacyPhrase), `--help must not contain legacy phrase "${legacyPhrase}"`);
    }

    // English-first doctor output
    const doctorRes = spawnSync(process.execPath, [VIDEOGEN_BIN, 'doctor'], { encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(doctorRes.status, 0, `doctor must exit 0, got stdout=${doctorRes.stdout} stderr=${doctorRes.stderr}`);
    assert.ok(doctorRes.stdout.includes('OPEN-SOURCE SECURITY & ZERO-LEAK AUDIT'), 'doctor must use English security audit heading');
    assert.ok(doctorRes.stdout.includes('SYSTEM HEALTH & ZERO-LEAK PREFLIGHT PASSED'), 'doctor must print English pass banner');
    assert.ok(!doctorRes.stdout.includes('KIỂM TRA BẢO MẬT'), 'doctor must not print legacy Vietnamese headings');

    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.ok(!pkg.keywords.includes('anime-series-engine'), 'package.json must not include legacy anime-series-engine keyword');
    console.log('  [PASS] Unknown flag rejection, empty flag rejection, and English-first CLI/doctor output verified.\n');

    // =========================================================================
    // Test 6: promo/ binary cleanup (< 500 KB) & doc link integrity
    // =========================================================================
    console.log('Test 6: promo/ binary media removal & README/CONTRIBUTING link integrity...');
    const promoDir = path.join(PROJECT_DIR, 'promo');
    let promoTotalBytes = 0;
    const promoFiles = [];
    function walkDir(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkDir(full);
        else {
          promoFiles.push(path.relative(PROJECT_DIR, full).replace(/\\/g, '/'));
          promoTotalBytes += fs.statSync(full).size;
        }
      }
    }
    walkDir(promoDir);
    assert.ok(promoTotalBytes < 500 * 1024, `promo/ must be < 500 KB, got ${(promoTotalBytes / 1024).toFixed(1)} KB`);
    const forbiddenExts = ['.mp4', '.gif', '.webp', '.png', '.mp3'];
    const allowedPromoBinaries = new Set(['promo/hero_banner.webp']);
    const leftoverBinaries = promoFiles.filter(
      f => forbiddenExts.includes(path.extname(f).toLowerCase()) && !allowedPromoBinaries.has(f)
    );
    assert.deepStrictEqual(leftoverBinaries, [], `Unexpected binary media files must be removed from promo/: ${leftoverBinaries.join(', ')}`);
    assert.ok(promoFiles.includes('promo/hero_banner.webp'), 'promo/hero_banner.webp must exist');
    const heroBannerBytes = fs.statSync(path.join(PROJECT_DIR, 'promo', 'hero_banner.webp')).size;
    assert.ok(
      heroBannerBytes > 0 && heroBannerBytes <= 200 * 1024,
      `promo/hero_banner.webp must be > 0 and <= 200 KB, got ${(heroBannerBytes / 1024).toFixed(1)} KB`
    );
    assert.ok(promoFiles.includes('promo/why_videogen/hyperframes.json'), 'promo/why_videogen/hyperframes.json must be preserved');
    assert.ok(promoFiles.includes('promo/why_videogen/index.html'), 'promo/why_videogen/index.html must be preserved');
    assert.ok(promoFiles.includes('promo/why_videogen/index_vi.html'), 'promo/why_videogen/index_vi.html must be preserved');

    const contribLinks = assertDocLinkIntegrity('CONTRIBUTING.md');
    assert.ok(
      contribLinks.some(l => l.target === 'VISION.md'),
      'CONTRIBUTING.md must include a valid link to VISION.md'
    );
    const readmeLinks = assertDocLinkIntegrity('README.md');
    const readmeText = fs.readFileSync(path.join(PROJECT_DIR, 'README.md'), 'utf8');
    const videoSources = readmeLinks.filter(l => l.kind === 'video' && l.attr === 'src').map(l => l.target);
    assert.ok(
      videoSources.includes('https://github.com/user-attachments/assets/5e32ded1-0eff-4d76-964b-97b15659e193'),
      'README.md <video src> must embed the 40s Agent-Native Meta-Demo GitHub asset URL'
    );
    const imgSources = readmeLinks.filter(l => l.kind === 'img' && l.attr === 'src').map(l => l.target);
    assert.ok(
      imgSources.includes('https://raw.githubusercontent.com/ziafu000/VideoGenEngine/main/promo/hero_banner.webp'),
      'README.md <img> must reference promo/hero_banner.webp via full raw GitHub URL'
    );
    assert.ok(
      readmeText.includes('https://www.npmjs.com/package/videogen-engine'),
      'README.md must include the npm package badge URL'
    );
    assert.ok(
      !readmeText.includes('Agent-Native Meta-Demo (Coming Soon)'),
      'README.md must not retain the removed Coming Soon meta-demo placeholder'
    );
    assert.ok(
      readmeText.includes('## ⚡ 10-Second Quickstart (Zero API Keys)') &&
      readmeText.includes('## 🛠️ Full Local Setup & Optional Engines (Windows, macOS, Linux & WSL2)') &&
      !readmeText.includes('## 🚀 Quick Start'),
      'README.md must have one deduplicated Quickstart heading and Full Local Setup section'
    );
    assert.ok(
      readmeText.includes('[10-Second Quickstart (Zero API Keys)](#-10-second-quickstart-zero-api-keys)'),
      'README.md internal Quickstart anchor link must match the Quickstart heading slug'
    );
    assert.ok(
      readmeText.includes('npm install -g videogen-engine'),
      'README.md Quickstart must document global npm install -g videogen-engine'
    );
    assert.ok(
      readmeText.includes('### 🤖 Use with Any AI Coding Agent (1-Prompt Setup)'),
      'README.md Quickstart must include the agent-agnostic 1-Prompt Setup block'
    );
    assert.ok(
      !readmeText.includes('npx videogen-engine') && !/\bnpx\b/i.test(readmeText),
      'README.md must not contain npx videogen-engine or standalone npx mentions'
    );
    console.log(`  [PASS] promo/ is ${(promoTotalBytes / 1024).toFixed(1)} KB (< 500 KB) and README/CONTRIBUTING links resolve cleanly.\n`);

    // =========================================================================
    // Test 7: Offline E2E assembly & idempotent re-run of hello_world_offline.json
    // =========================================================================
    console.log('Test 7: Offline E2E assembly & idempotent re-run of examples/storyboards/hello_world_offline.json...');
    const hwRenderDir = path.join(config.RENDERS_DIR, 'hello_world_offline');
    const hwMasterOut = path.join(config.OUTPUT_DIR, 'hello_world_offline_Master.mp4');
    const hwMasterAlias = path.join(config.OUTPUT_DIR, 'hello_world_offline_master.mp4');

    try {
      fs.mkdirSync(hwRenderDir, { recursive: true });
      fs.writeFileSync(path.join(hwRenderDir, 'shot_01.png'), makeSolidPng(30, 58, 95, 320, 180));
      fs.writeFileSync(path.join(hwRenderDir, 'shot_02.png'), makeSolidPng(140, 74, 28, 320, 180));

      // First run
      const run1 = spawnSync(process.execPath, [VIDEOGEN_BIN, 'assemble', 'examples/storyboards/hello_world_offline.json'], {
        encoding: 'utf8',
        timeout: 60000
      });
      assert.strictEqual(run1.status, 0, `hello_world_offline first assemble failed: ${run1.stderr}\n${run1.stdout}`);
      assert.ok(fs.existsSync(hwMasterOut), 'hello_world_offline_Master.mp4 must be generated');
      const probe1 = compositor.probeVideoStream(hwMasterOut);
      assert.strictEqual(probe1.valid, true, `Generated MP4 must pass ffprobe: ${probe1.reason}`);
      assert.strictEqual(probe1.width, 1280);
      assert.strictEqual(probe1.height, 720);
      assert.ok(probe1.duration > 2.5, `Expected combined duration > 2.5s, got ${probe1.duration}`);

      // Second run (idempotency check)
      const run2 = spawnSync(process.execPath, [VIDEOGEN_BIN, 'assemble', 'examples/storyboards/hello_world_offline.json'], {
        encoding: 'utf8',
        timeout: 60000
      });
      assert.strictEqual(run2.status, 0, `hello_world_offline second assemble failed: ${run2.stderr}\n${run2.stdout}`);
      const probe2 = compositor.probeVideoStream(hwMasterOut);
      assert.strictEqual(probe2.valid, true);
      assert.strictEqual(probe2.width, probe1.width);
      assert.strictEqual(probe2.height, probe1.height);
      assert.ok(Math.abs(probe2.duration - probe1.duration) < 0.1, 'Re-running assembly must produce deterministic duration');
      console.log(`  [PASS] Offline E2E hello_world_offline.json assembled cleanly (${probe2.width}x${probe2.height}, ${probe2.duration.toFixed(2)}s).\n`);
    } finally {
      for (const p of [hwRenderDir, hwMasterOut, hwMasterAlias]) {
        try {
          if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
        } catch {}
      }
    }

    console.log('=== ALL WAVE 4 SCHEMA, VALIDATOR & ONBOARDING TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] Wave 4 test suite failed:', err);
  process.exit(1);
});

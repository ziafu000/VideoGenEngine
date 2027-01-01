const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { lintStoryboard } = require('../engine/storyboard_validator');

function fixture(total) {
  const sb = structuredClone(require('../examples/storyboards/hello_world_offline.json'));
  sb.timeline.total_duration_sec = total;
  return sb;
}

test('timeline includes overlap, respects tolerance and handles short sequences', () => {
  const drift = sb => lintStoryboard(sb).warnings.find(w => w.code === 'TIMELINE_DRIFT');
  assert.equal(drift(fixture(3.75)), undefined);
  assert.equal(drift(fixture(2.25)), undefined);
  assert.equal(drift(fixture(6)).delta_sec, -2.25);
  const sb = fixture(4);
  sb.timeline.drift_tolerance_sec = 0;
  assert.equal(drift(sb).delta_sec, -0.25);
  sb.xfade_duration = 0;
  assert.equal(drift(sb), undefined);
});

for (const command of ['validate', 'plan']) {
  test(command + ' reports the first over-budget shot without changing files', t => {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'drift-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const file = path.join(dir, 'sb.json');
    const sb = fixture(2.1);
    sb.shots[1].scene_id = 'second';
    sb.timeline.probe_audio = true;
    sb.audio_master = 'missing.wav';
    fs.writeFileSync(file, JSON.stringify(sb));
    const result = JSON.parse(execFileSync(process.execPath,
      [path.resolve(__dirname, '../videogen'), command, file, '--json'], { cwd: dir }));
    const warnings = (result.validation || result).warnings;
    const w = warnings.find(item => item.code === 'TIMELINE_DRIFT');
    assert.equal(w.jsonPath, '$.shots[1]');
    assert.equal(w.scene_id, 'second');
    assert.equal(w.delta_sec, 1.65);
    assert.match(w.fix_hint, /1.65/);
    assert.deepEqual(fs.readdirSync(dir), ['sb.json']);
  });
}

test('local audio checks are opt-in for both master and individual shots', t => {
  const { spawnSync } = require('node:child_process');
  if (spawnSync('ffprobe', ['-version']).error) return t.skip('ffprobe unavailable');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'audio-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  // 250 ms of silence, unsigned 8-bit mono PCM at 8 kHz.
  const wav = Buffer.alloc(2044, 128);
  wav.write('RIFF');
  wav.writeUInt32LE(2036, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(2000, 40);
  fs.writeFileSync(path.join(dir, 'short.wav'), wav);
  const sb = fixture(3.75);
  sb.audio_master = 'short.wav';
  sb.shots[1].audio = { file: 'short.wav' };
  const check = () => lintStoryboard(sb, { projectDir: dir }).warnings
    .filter(w => w.code === 'AUDIO_DRIFT').map(w => [w.shot_index, w.delta_sec]);
  assert.deepEqual(check(), []);
  sb.timeline.probe_audio = true;
  assert.deepEqual(check(), [[0, 3.5], [1, 1.75]]);
});

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-skills-'));
const cli = path.resolve(__dirname, '..', 'videogen');
const run = (...args) => spawnSync(process.execPath, [cli, 'skills', ...args], { cwd, encoding: 'utf8' });

try {
  const list = run();
  assert.equal(list.status, 0, list.stderr);
  const json = run('--json');
  assert.equal(json.status, 0, json.stderr);
  const skills = JSON.parse(json.stdout);
  assert.ok(skills.some(skill => skill.name === 'agent-onboarding'));
  for (const skill of skills) {
    assert.ok(list.stdout.includes(skill.name));
    assert.ok(skill.description.length > 1);
    assert.equal(skill.path, path.resolve(__dirname, '..', 'skills', skill.name + '.md'));
  }
  const first = skills[0];
  const result = run(first.name);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, fs.readFileSync(first.path, 'utf8'));
  for (const arg of ['../README', '..\\README', first.path, 'missing-skill']) {
    const bad = run(arg);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown skill/i);
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { generateSubtitles } = require('../engine/subtitles');
const { stagePublishBundle } = require('../engine/stage');
const cli = path.resolve(__dirname, '../videogen');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-vtt-'));
const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
process.on('exit', cleanup);
const sb = {
  series_id: 'test-episode',
  shots: [
    { id: 'first', duration: 2, voice: { text: 'Xin chào & <東京> --> 閱讀', voice_delay_sec: 0.4 }, audio: { sys_sub: 'HUD', voice_delay_sec: 1 } },
    { id: 'second', duration: 1, dialogue: 'Dòng một\\N\\NDòng hai', audio: { voice_delay_sec: 0.125 } },
    { id: 'zero', duration: 0, dialogue: 'Must not form a zero-length cue' },
  ]
};
const optIn = { ...sb, subtitles: { export_vtt: true } };
const timelines = [{ shotId: 'first', duration: 2, audioDuration: 0.75 }, { shotId: 'second', duration: 1 }, { shotId: 'zero', duration: 0 }];

test('opt-in WebVTT preserves ASS/SRT bytes and uses a valid escaped UTF-8 cue timeline', () => {
  const defaultPath = path.join(root, 'default', 'subtitles.ass');
  generateSubtitles(sb, timelines, defaultPath);
  assert.equal(fs.existsSync(defaultPath.replace('.ass', '.vtt')), false);
  const enabledPath = path.join(root, 'enabled', 'subtitles.ass');
  generateSubtitles(optIn, timelines, enabledPath);
  for (const ext of ['ass', 'srt']) {
    assert.deepEqual(fs.readFileSync(enabledPath.replace('ass', ext)), fs.readFileSync(defaultPath.replace('ass', ext)));
  }
  const vtt = enabledPath.replace('.ass', '.vtt');
  assert.equal(fs.readFileSync(vtt, 'utf8'), 'WEBVTT\n\n00:00:00.400 --> 00:00:01.450\nHUD\nXin chào &amp; &lt;東京&gt; --&gt; 閱讀\n\n00:00:02.125 --> 00:00:02.900\nDòng một\nDòng hai\n\n');
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_packets', '-of', 'json', vtt], { encoding: 'utf8' }));
  assert.deepEqual(probe.packets.map(p => [p.pts_time, p.duration_time]), [['0.400000', '1.050000'], ['2.125000', '0.775000']]);
});

test('empty opt-in exports header only; disabled and string flags do not export', () => {
  for (const subtitles of [{ export_vtt: false }, { export_vtt: 'true' }, { enabled: false, export_vtt: true }]) {
    const dest = path.join(root, 'flags', 'subtitles.ass');
    generateSubtitles({ ...sb, subtitles }, timelines, dest);
    assert.equal(fs.existsSync(dest.replace('.ass', '.vtt')), false);
  }
  const empty = path.join(root, 'empty', 'subtitles.ass');
  generateSubtitles({ ...optIn, shots: [] }, [], empty);
  assert.equal(fs.readFileSync(empty.replace('.ass', '.vtt'), 'utf8'), 'WEBVTT\n\n');
});

test('real subs CLI and staging use only the opted-in episode sidecar', () => {
  const workspace = path.join(root, 'workspace');
  const renders = path.join(workspace, 'renders');
  const ep = path.join(renders, sb.series_id);
  fs.mkdirSync(ep, { recursive: true });
  const video = path.join(ep, 'first.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=2', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
  const storyPath = path.join(workspace, 'story.json');
  fs.writeFileSync(storyPath, JSON.stringify({ ...optIn, resolution: '720p', subtitles: { export_vtt: true, hardsub: false }, youtube: { channel: 'cli-test' }, shots: sb.shots.slice(0, 1) }));
  execFileSync(process.execPath, [cli, 'subs', storyPath], { cwd: workspace, encoding: 'utf8' });
  const vtt = path.join(ep, 'subtitles.vtt');
  assert.match(fs.readFileSync(vtt, 'utf8'), /00:00:00\.400 --> 00:00:01\.900/);
  // Exercise the actual clean-video assembler, not just the subtitle helper.
  fs.unlinkSync(vtt); // This is a synthetic fixture owned by the test.
  execFileSync(process.execPath, [cli, 'assemble', storyPath, '--no-subs'], { cwd: workspace, encoding: 'utf8' });
  assert.match(fs.readFileSync(vtt, 'utf8'), /00:00:00\.400 --> 00:00:01\.900/);
  execFileSync(process.execPath, [cli, 'upload', storyPath, '--stage-only', '--skip-qc'], { cwd: workspace, encoding: 'utf8' });
  const cliBundle = path.join(workspace, 'output', 'ready_to_publish', 'cli-test', sb.series_id);
  assert.deepEqual(fs.readFileSync(path.join(cliBundle, 'subtitles.vtt')), fs.readFileSync(vtt));
  assert.equal(JSON.parse(fs.readFileSync(path.join(cliBundle, 'metadata.json'))).artifacts.subtitles, 'subtitles.vtt');
  fs.writeFileSync(path.join(renders, 'subtitles.vtt'), 'wrong global caption');
  const stage = storyboard => stagePublishBundle({videoPath: video, storyboard, storyboardId: storyboard.series_id, channel: 'test', rendersDir: renders, projectDir: workspace, outputDir: path.join(workspace, 'output'), extractFallbackThumbnail: false });
  const bundle = stage(optIn);
  assert.equal(bundle.metadata.artifacts.subtitles, 'subtitles.vtt');
  assert.deepEqual(fs.readFileSync(path.join(bundle.dir, 'subtitles.vtt')), fs.readFileSync(vtt));
  const other = stage({ ...optIn, series_id: 'other-episode' });
  assert.equal(other.metadata.artifacts.subtitles, undefined);
  assert.equal(fs.existsSync(path.join(other.dir, 'subtitles.vtt')), false);
  const disabled = stage({ ...sb, series_id: 'disabled' });
  assert.equal(disabled.metadata.artifacts.subtitles, undefined);
  assert.equal(fs.existsSync(path.join(disabled.dir, 'subtitles.vtt')), false);
});

test('rejects escaped sidecar writes and cross-episode staging links', () => {
  const renders = path.join(root, 'isolated-renders');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(renders);
  fs.mkdirSync(outside);
  const unsafeEpisode = path.join(renders, 'linked');
  fs.symlinkSync(outside, unsafeEpisode, 'dir');
  const outsideVtt = path.join(outside, 'subtitles.vtt');
  fs.writeFileSync(outsideVtt, 'untouched');
  const { generateWebVtt } = require('../engine/subtitles');
  assert.throws(() => generateWebVtt(optIn, timelines, path.join(unsafeEpisode, 'subtitles.vtt'), { baseDir: renders }), /escaping base directory/);
  assert.equal(fs.readFileSync(outsideVtt, 'utf8'), 'untouched');
  const videoPath = path.join(root, 'workspace', 'renders', sb.series_id, 'first.mp4');
  assert.throws(() => stagePublishBundle({ videoPath, storyboard: { ...optIn, series_id: 'linked' }, rendersDir: renders, outputDir: path.join(root, 'unsafe-output'), projectDir: root, extractFallbackThumbnail: false }), /Unsafe episode WebVTT source/);
  assert.equal(fs.existsSync(path.join(root, 'unsafe-output', 'ready_to_publish', 'default', 'linked', 'subtitles.vtt')), false);
});

test('runtime validator and JSON schema reject non-boolean opt-in', () => {
  const { validateStoryboard } = require('../engine/storyboard_validator');
  const schema = require('../examples/storyboards/schema_v2.json');
  assert.equal(schema.properties.subtitles.properties.export_vtt.type, 'boolean');
  const result = validateStoryboard({ ...sb, subtitles: { export_vtt: 'true' } });
  assert.match(JSON.stringify(result), /subtitles\.export_vtt/);
});

function restageFixture(label) {
  const work = path.join(root, 'restage', label);
  const rendersDir = path.join(work, 'renders');
  const outputDir = path.join(work, 'output');
  const episode = 'episode';
  const channel = 'test-channel';
  const renderDir = path.join(rendersDir, episode);
  fs.mkdirSync(renderDir, { recursive: true });
  const source = path.join(renderDir, 'subtitles.vtt');
  const videoPath = path.join(work, 'silent.mp4');
  const captions = 'WEBVTT\n\n00:00:00.000 --> 00:00:00.500\nXin chào\n\n';
  fs.writeFileSync(source, captions);
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath]);
  const stage = (exportVtt, title = 'Original') => stagePublishBundle({
    videoPath, storyboard: { series_id: episode, subtitles: { export_vtt: exportVtt } },
    storyboardId: episode, channel, rendersDir, outputDir, projectDir: work,
    extractFallbackThumbnail: false, title
  });
  const backups = () => fs.readdirSync(outputDir)
    .filter(name => name.startsWith('.stage-vtt-backup-'))
    .map(name => path.join(outputDir, name));
  return { work, source, captions, stage, backups, outputDir };
}

test('enabled rerender replaces staged text; opt-out archives only previous stage-owned VTT', () => {
  const f = restageFixture('opt-out');
  const first = f.stage(true);
  const staged = path.join(first.dir, 'subtitles.vtt');
  assert.equal(fs.readFileSync(staged, 'utf8'), f.captions);
  assert.equal(first.metadata.artifacts.subtitles, 'subtitles.vtt');
  const latest = f.captions.replace('Xin chào', 'Chào bạn');
  fs.writeFileSync(f.source, latest);
  const rerender = f.stage(true);
  assert.equal(fs.readFileSync(staged, 'utf8'), latest);
  assert.equal(f.backups().length, 0);
  const priorMeta = fs.readFileSync(rerender.metadataPath);
  const off = f.stage(false);
  assert.equal(off.metadata.artifacts.subtitles, undefined);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(fs.readFileSync(f.source, 'utf8'), latest);
  const backup = f.backups();
  assert.equal(backup.length, 1);
  assert.equal(fs.readFileSync(path.join(backup[0], 'subtitles.vtt'), 'utf8'), latest);
  assert.deepEqual(fs.readFileSync(path.join(backup[0], 'metadata.json')), priorMeta);
  f.stage(false);
  assert.equal(f.backups().length, 1);
});

test('opt-in restage with missing source archives the old staged subtitle, not unrelated files', () => {
  const f = restageFixture('missing');
  const first = f.stage(true);
  const savedSource = path.join(f.work, 'saved-source.vtt');
  fs.renameSync(f.source, savedSource); // synthetic fixture only
  const unrelated = path.join(first.dir, 'user-note.txt');
  fs.writeFileSync(unrelated, 'user material');
  const off = f.stage(true);
  assert.equal(off.metadata.artifacts.subtitles, undefined);
  assert.equal(fs.existsSync(path.join(off.dir, 'subtitles.vtt')), false);
  assert.equal(fs.readFileSync(savedSource, 'utf8'), f.captions);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'user material');
  assert.equal(fs.readFileSync(path.join(f.backups()[0], 'subtitles.vtt'), 'utf8'), f.captions);
});

test('does not move unmanaged or symlinked subtitles when restaging', () => {
  const manual = restageFixture('manual');
  const bundle = manual.stage(false);
  const unmanaged = path.join(bundle.dir, 'subtitles.vtt');
  fs.writeFileSync(unmanaged, 'manual caption');
  const previousMeta = fs.readFileSync(bundle.metadataPath);
  assert.throws(() => manual.stage(false, 'Overwrite attempt'), /Unmanaged staged WebVTT/);
  assert.throws(() => manual.stage(true, 'Overwrite attempt'), /Unmanaged staged WebVTT/);
  assert.equal(fs.readFileSync(unmanaged, 'utf8'), 'manual caption');
  assert.deepEqual(fs.readFileSync(bundle.metadataPath), previousMeta);
  assert.equal(manual.backups().length, 0);

  const linked = restageFixture('symlink');
  const owned = linked.stage(true);
  const linkedVtt = path.join(owned.dir, 'subtitles.vtt');
  const external = path.join(linked.work, 'user-file.vtt');
  fs.writeFileSync(external, 'untouched');
  fs.unlinkSync(linkedVtt); // synthetic fixture only
  fs.symlinkSync(external, linkedVtt);
  assert.throws(() => linked.stage(false), /Unsafe staged WebVTT/);
  assert.ok(fs.lstatSync(linkedVtt).isSymbolicLink());
  assert.equal(fs.readFileSync(external, 'utf8'), 'untouched');
  assert.equal(linked.backups().length, 0);

  const alias = restageFixture('alias');
  const aliasBundle = alias.stage(true);
  const elsewhere = path.join(alias.work, 'relocated-bundle');
  fs.renameSync(aliasBundle.dir, elsewhere); // synthetic fixture only
  fs.symlinkSync(elsewhere, aliasBundle.dir, 'dir');
  assert.throws(() => alias.stage(false), /Unsafe staged WebVTT/);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'subtitles.vtt'), 'utf8'), alias.captions);
  assert.equal(alias.backups().length, 0);
});

test('metadata write failure restores an archived subtitle without replacing existing user data', () => {
  const f = restageFixture('rollback');
  const first = f.stage(true);
  const staged = path.join(first.dir, 'subtitles.vtt');
  const oldMeta = fs.readFileSync(first.metadataPath);
  const lifecycle = require('../engine/lifecycle');
  const original = lifecycle.writeFileAtomically;
  lifecycle.writeFileAtomically = (name, ...args) => {
    if (name === first.metadataPath) throw new Error('synthetic metadata write failure');
    return original(name, ...args);
  };
  try {
    assert.throws(() => f.stage(false), /synthetic metadata write failure/);
  } finally {
    lifecycle.writeFileAtomically = original;
  }
  assert.equal(fs.readFileSync(staged, 'utf8'), f.captions);
  assert.deepEqual(fs.readFileSync(first.metadataPath), oldMeta);
  assert.equal(fs.readFileSync(f.source, 'utf8'), f.captions);
  // The previous data is recoverable even if restoring it fails.
  assert.equal(f.backups().length, 1);
  assert.equal(fs.readFileSync(path.join(f.backups()[0], 'subtitles.vtt'), 'utf8'), f.captions);
  lifecycle.writeFileAtomically = (name, ...args) => {
    if (name === first.metadataPath) {
      fs.writeFileSync(staged, 'new manual data', { flag: 'wx' });
      throw new Error('synthetic concurrent metadata failure');
    }
    return original(name, ...args);
  };
  try {
    assert.throws(() => f.stage(false), /Previous WebVTT retained at/);
  } finally {
    lifecycle.writeFileAtomically = original;
  }
  assert.equal(fs.readFileSync(staged, 'utf8'), 'new manual data');
  assert.deepEqual(fs.readFileSync(first.metadataPath), oldMeta);
  assert.equal(f.backups().length, 2);
  for (const backup of f.backups()) {
    assert.equal(fs.readFileSync(path.join(backup, 'subtitles.vtt'), 'utf8'), f.captions);
  }

});

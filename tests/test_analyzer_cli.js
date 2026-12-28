'use strict';

/**
 * Offline Unit & CLI Verification Suite for `videogen analyze` (`engine/analyzer.js`):
 *   1. Unit tests for parameter parsers, aspect/resolution mappers, FFmpeg stderr parsers & segment builder
 *   2. End-to-end CLI test on a $0 synthetic FFmpeg lavfi multi-color video with audio (tone + silence + tone):
 *      - FFprobe metadata, 3-shot scene cut detection, keyframes, tiled contact_sheet.jpg,
 *        audio volumedetect/silencedetect pacing, analysis.json, and strict schema_v2 storyboard validation
 *   3. --max-shots truncation/merging on multi-cut video
 *   4. Portrait 9:16 silent video (has_audio: false) + 0-cut single-shot fallback + workspace-relative default --out
 *   5. Longer 0-cut video -> uniform slicing fallback respecting --max-shots + very short video edge case
 *   6. Human-readable CLI output & --help documentation
 *   7. Fail-closed error handling, security path traversal guards, home-path masking & structured --json errors
 *   8. Behavioral argv-only shell-metacharacter safety, ${...} placeholder filenames & --out .
 *   9. Rotated portrait metadata, attached_pic stream filtering & non-zero PTS offset
 *  10. keyframesDir symlink escape, non-directory collision & keyframe symlink rejection
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const lifecycle = require('../engine/lifecycle');
const analyzer = require('../engine/analyzer');
const { assertValidStoryboard } = require('../engine/storyboard_validator');

const REPO_DIR = config.PACKAGE_DIR;
const VIDEOGEN_BIN = path.join(REPO_DIR, 'videogen');

console.log('=== RUNNING VIDEOGEN ANALYZE CLI & ENGINE TEST SUITE ===\n');

function runCli(args, { cwd = REPO_DIR, env = {} } = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ...env }
  });
}

function ffprobeDims(mediaPath) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name',
    '-of', 'json',
    mediaPath
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const parsed = JSON.parse(raw);
  const stream = parsed.streams && parsed.streams[0];
  assert.ok(stream, `ffprobe returned no video stream for ${mediaPath}`);
  return {
    width: Number(stream.width),
    height: Number(stream.height),
    codec: stream.codec_name
  };
}

function createMultiColorAudioVideo(outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=#102040:s=320x180:r=24:d=2',
    '-f', 'lavfi', '-i', 'color=c=#F5E663:s=320x180:r=24:d=2',
    '-f', 'lavfi', '-i', 'color=c=#991122:s=320x180:r=24:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=3.0',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a][4:a][5:a]concat=n=3:v=0:a=1[a]',
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    outPath
  ], { stdio: 'ignore' });
}

function createSilentColorVideo(outPath, { color = '#335577', size = '180x320', fps = 24, duration = 3 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=${fps}:d=${duration}`,
    '-an',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    outPath
  ], { stdio: 'ignore' });
}

function createAudioOnlyFile(outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'pcm_s16le',
    outPath
  ], { stdio: 'ignore' });
}

function createRotatedPortraitVideo(outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const rawPath = `${outPath}.raw.mp4`;
  try {
    execFileSync('ffmpeg', [
      '-nostdin', '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=#224488:s=320x180:r=24:d=2',
      '-an',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      rawPath
    ], { stdio: 'ignore' });
    execFileSync('ffmpeg', [
      '-nostdin', '-y', '-v', 'error',
      '-display_rotation:v:0', '90',
      '-i', rawPath,
      '-c', 'copy',
      outPath
    ], { stdio: 'ignore' });
  } finally {
    try { if (fs.existsSync(rawPath)) fs.unlinkSync(rawPath); } catch {}
  }
}

function createAudioWithCoverArt(outPath, coverJpgPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.mkdirSync(path.dirname(coverJpgPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=#CC3333:s=200x200:d=0.1',
    '-frames:v', '1', '-update', '1',
    coverJpgPath
  ], { stdio: 'ignore' });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
    '-i', coverJpgPath,
    '-map', '0:a', '-map', '1:v',
    '-c:a', 'aac', '-b:a', '96k',
    '-c:v', 'mjpeg',
    '-disposition:v:0', 'attached_pic',
    outPath
  ], { stdio: 'ignore' });
}

function createCoverArtBeforeVideoContainer(outPath, coverJpgPath, sourceVideoPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-i', coverJpgPath,
    '-i', sourceVideoPath,
    '-map', '0:v:0', '-map', '1:v:0', '-map', '1:a:0',
    '-c:v:0', 'mjpeg', '-disposition:v:0', 'attached_pic',
    '-c:v:1', 'copy', '-c:a:0', 'copy',
    outPath
  ], { stdio: 'ignore' });
}

function createNonZeroPtsOffsetVideo(sourceVideoPath, outTsPath, offsetSec = 10) {
  fs.mkdirSync(path.dirname(outTsPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y', '-v', 'error',
    '-i', sourceVideoPath,
    '-c', 'copy',
    '-output_ts_offset', String(offsetSec),
    outTsPath
  ], { stdio: 'ignore' });
}

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-analyze-test-'));

  try {
    // =========================================================================
    // Test 1: Pure helper unit tests
    // =========================================================================
    console.log('Test 1: Unit tests for parsers, aspect/resolution mappers & segment builder...');
    assert.strictEqual(analyzer.parseThreshold(undefined), 0.3);
    assert.strictEqual(analyzer.parseThreshold('0'), 0);
    assert.strictEqual(analyzer.parseThreshold('0.0'), 0);
    assert.strictEqual(analyzer.parseThreshold('0.45'), 0.45);
    assert.strictEqual(analyzer.parseThreshold('1'), 1);
    assert.strictEqual(analyzer.parseThreshold(1.0), 1);
    for (const badTh of ['-0.01', '1.01', 'NaN', 'abc', '', '0.3abc', Infinity, -1, 2]) {
      assert.throws(() => analyzer.parseThreshold(badTh), err => err.code === 'ANALYZE_INVALID_THRESHOLD');
    }

    assert.strictEqual(analyzer.parseMaxShots(undefined), 24);
    assert.strictEqual(analyzer.parseMaxShots('1'), 1);
    assert.strictEqual(analyzer.parseMaxShots('12'), 12);
    assert.strictEqual(analyzer.parseMaxShots(5), 5);
    for (const badMs of ['0', '-3', '2.5', 'abc', '', 0, -1, 1.5, NaN]) {
      assert.throws(() => analyzer.parseMaxShots(badMs), err => err.code === 'ANALYZE_INVALID_MAX_SHOTS');
    }

    assert.strictEqual(analyzer.parseFrameRate('30000/1001'), 29.97);
    assert.strictEqual(analyzer.parseFrameRate('24/1'), 24);
    assert.strictEqual(analyzer.parseFrameRate('0/0'), null);
    assert.strictEqual(analyzer.parseFrameRate(null), null);

    assert.strictEqual(analyzer.mapAspectRatio(1920, 1080), '16:9');
    assert.strictEqual(analyzer.mapAspectRatio(640, 480), '16:9');
    assert.strictEqual(analyzer.mapAspectRatio(2560, 1080), '16:9');
    assert.strictEqual(analyzer.mapAspectRatio(1080, 1920), '9:16');
    assert.strictEqual(analyzer.mapAspectRatio(1080, 1080), '1:1');
    assert.strictEqual(analyzer.mapAspectRatio(1080, 1350), '4:5');

    assert.strictEqual(analyzer.mapResolutionTier(320, 180), '360p');
    assert.strictEqual(analyzer.mapResolutionTier(1280, 720), '720p');
    assert.strictEqual(analyzer.mapResolutionTier(720, 1280), '720p');
    assert.strictEqual(analyzer.mapResolutionTier(1920, 1080), '1080p');
    assert.strictEqual(analyzer.mapResolutionTier(1080, 1920), '1080p');
    assert.strictEqual(analyzer.mapResolutionTier(3840, 2160), '4k');

    const parsedCuts = analyzer.parseSceneCutTimestamps(
      '[Parsed_showinfo_1 @ 0x1] n:   0 pts: 2000 pts_time:2.041667 fmt:yuv420p\n' +
      '[Parsed_showinfo_1 @ 0x1] n:   1 pts: 4000 pts_time:4 fmt:yuv420p\n'
    );
    assert.deepStrictEqual(parsedCuts, [2.041667, 4]);

    const parsedVol = analyzer.parseVolumeDetect(
      '[Parsed_volumedetect_0 @ 0x1] mean_volume: -23.1 dB\n' +
      '[Parsed_volumedetect_0 @ 0x1] max_volume: -17.8 dB\n'
    );
    assert.deepStrictEqual(parsedVol, { mean_volume_db: -23.1, max_volume_db: -17.8 });

    const segsMerged = analyzer.buildShotSegments([1.0, 1.5, 4.0, 7.0], 10.0, { maxShots: 3 });
    assert.strictEqual(segsMerged.method, 'scene_detect');
    assert.strictEqual(segsMerged.truncated_to_max_shots, true);
    assert.strictEqual(segsMerged.segments.length, 3);
    assert.strictEqual(segsMerged.segments[0].start_sec, 0);
    assert.strictEqual(segsMerged.segments[segsMerged.segments.length - 1].end_sec, 10);

    const segsSingle = analyzer.buildShotSegments([], 5.0, { maxShots: 24 });
    assert.strictEqual(segsSingle.method, 'fallback_single_shot');
    assert.strictEqual(segsSingle.segments.length, 1);

    const segsUniform = analyzer.buildShotSegments([], 24.0, { maxShots: 3 });
    assert.strictEqual(segsUniform.method, 'fallback_uniform');
    assert.strictEqual(segsUniform.segments.length, 3);

    assert.strictEqual(analyzer.formatDisplayPath('/tmp/ws_root', '/tmp/ws_root'), '.');
    assert.strictEqual(analyzer.formatDisplayPath('/tmp/ws_root/sub/a.mp4', '/tmp/ws_root'), 'sub/a.mp4');
    console.log('  [PASS] Unit helpers verified.\n');

    // =========================================================================
    // Test 2: Synthetic $0 multi-color video WITH audio -> full analyze CLI
    // =========================================================================
    console.log('Test 2: Synthetic multi-color video with audio -> cuts, keyframes, contact sheet, audio pacing & schema_v2...');
    const multiVideo = path.join(tmpRoot, 'inputs', 'ref_demo_3cuts.mp4');
    createMultiColorAudioVideo(multiVideo);

    const outDir = path.join(tmpRoot, 'analysis_out');
    const customSbPath = path.join(tmpRoot, 'custom_storyboards', 'ref_demo_skeleton.json');

    const res = runCli([
      'analyze', multiVideo,
      '--out', outDir,
      '--storyboard', customSbPath,
      '--threshold', '0.3',
      '--max-shots', '10',
      '--json'
    ]);
    assert.strictEqual(res.status, 0, `analyze failed:\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.strictEqual(res.stdout.trim().split('\n').length, 1, 'analyze --json must emit compact single-line JSON');

    const report = JSON.parse(res.stdout);
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.code, 'ANALYZE_OK');
    assert.strictEqual(report.metadata.width, 320);
    assert.strictEqual(report.metadata.height, 180);
    assert.strictEqual(report.metadata.fps, 24);
    assert.strictEqual(report.metadata.aspect_ratio, '16:9');
    assert.strictEqual(report.metadata.resolution, '360p');
    assert.strictEqual(report.metadata.video_codec, 'h264');
    assert.strictEqual(report.metadata.has_audio, true);
    assert.strictEqual(report.metadata.audio_codec, 'aac');
    assert.ok(report.metadata.duration_sec >= 5.8 && report.metadata.duration_sec <= 6.2, `unexpected duration: ${report.metadata.duration_sec}`);

    assert.strictEqual(report.detection.method, 'scene_detect');
    assert.strictEqual(report.detection.threshold, 0.3);
    assert.strictEqual(report.detection.max_shots, 10);
    assert.strictEqual(report.detection.raw_cuts_detected, 2);
    assert.strictEqual(report.detection.truncated_to_max_shots, false);
    assert.strictEqual(report.detection.shots_count, 3);
    assert.strictEqual(report.shots.length, 3);

    for (let i = 0; i < 3; i++) {
      const s = report.shots[i];
      assert.strictEqual(s.id, `shot_0${i + 1}`);
      assert.strictEqual(s.index, i + 1);
      assert.ok(s.duration_sec >= 1.8 && s.duration_sec <= 2.2, `shot ${s.id} duration expected ~2s, got ${s.duration_sec}`);
      const kfAbs = path.join(outDir, 'keyframes', `${s.id}.jpg`);
      assert.ok(fs.existsSync(kfAbs), `keyframe must exist at ${kfAbs}`);
      const kfDims = ffprobeDims(kfAbs);
      assert.strictEqual(kfDims.width, 320);
      assert.strictEqual(kfDims.height, 180);
    }

    // Contact sheet verification
    const csAbs = path.join(outDir, 'contact_sheet.jpg');
    assert.ok(fs.existsSync(csAbs), 'contact_sheet.jpg must exist');
    const csDims = ffprobeDims(csAbs);
    assert.strictEqual(csDims.width, report.contact_sheet.width);
    assert.strictEqual(csDims.height, report.contact_sheet.height);
    assert.deepStrictEqual(report.contact_sheet.grid, { rows: 1, cols: 3 });
    assert.strictEqual(report.contact_sheet.tiles.length, 3);

    // analysis.json verification
    const analysisJsonAbs = path.join(outDir, 'analysis.json');
    assert.ok(fs.existsSync(analysisJsonAbs), 'analysis.json must be written inside --out');
    const analysisOnDisk = JSON.parse(fs.readFileSync(analysisJsonAbs, 'utf8'));
    assert.strictEqual(analysisOnDisk.code, 'ANALYZE_OK');

    // Audio pacing verification
    assert.ok(report.audio && report.audio.has_audio === true);
    assert.ok(typeof report.audio.mean_volume_db === 'number' && Number.isFinite(report.audio.mean_volume_db));
    assert.ok(typeof report.audio.max_volume_db === 'number' && Number.isFinite(report.audio.max_volume_db));
    assert.ok(Array.isArray(report.audio.silence_segments) && report.audio.silence_segments.length >= 1, 'expected detected silence segment');
    assert.ok(report.audio.silence_total_sec >= 1.2 && report.audio.silence_total_sec <= 1.8, `expected ~1.5s silence, got ${report.audio.silence_total_sec}`);
    assert.ok(report.audio.silence_ratio > 0.15 && report.audio.silence_ratio < 0.4);

    // Generated schema_v2 skeleton storyboard verification (strict runtime + CLI validate)
    assert.ok(fs.existsSync(customSbPath), `skeleton storyboard must exist at ${customSbPath}`);
    const sbRaw = fs.readFileSync(customSbPath, 'utf8');
    assert.ok(!/\$\{[^}]+\}/.test(sbRaw), 'generated skeleton storyboard must not contain unresolved ${...} placeholders');
    const sb = JSON.parse(sbRaw);
    assertValidStoryboard(sb, customSbPath);
    assert.strictEqual(sb.version, '2.0');
    assert.strictEqual(sb.geometry.aspect_ratio, '16:9');
    assert.strictEqual(sb.geometry.resolution, '360p');
    assert.strictEqual(sb.geometry.fps, 24);
    assert.deepStrictEqual(sb.geometry.output_resolution, { width: 320, height: 180 });
    assert.strictEqual(sb.timeline.shots_count, 3);
    assert.strictEqual(sb.shots.length, 3);
    assert.strictEqual(sb.distribution.mode, 'stage_only');

    const valRes = runCli(['validate', customSbPath, '--json']);
    assert.strictEqual(valRes.status, 0, `videogen validate on generated storyboard failed:\nstdout=${valRes.stdout}\nstderr=${valRes.stderr}`);
    const valJson = JSON.parse(valRes.stdout);
    assert.strictEqual(valJson.ok, true);
    assert.strictEqual(valJson.errors.length, 0);
    assert.strictEqual(valJson.warnings.length, 0, `expected 0 warnings from linter, got: ${JSON.stringify(valJson.warnings)}`);
    console.log('  [PASS] Multi-color video analysis, contact sheet, audio pacing & strict schema_v2 validation verified.\n');

    // =========================================================================
    // Test 3: --max-shots cap on multi-cut video
    // =========================================================================
    console.log('Test 3: --max-shots cap truncation/merging on 3-cut video...');
    const cappedOut = path.join(tmpRoot, 'capped_out');
    const capRes = runCli(['analyze', multiVideo, '--out', cappedOut, '--max-shots', '2', '--json']);
    assert.strictEqual(capRes.status, 0, `capped analyze failed: ${capRes.stderr}`);
    const capJson = JSON.parse(capRes.stdout);
    assert.strictEqual(capJson.detection.shots_count, 2);
    assert.strictEqual(capJson.detection.truncated_to_max_shots, true);
    assert.strictEqual(capJson.shots.length, 2);
    assert.deepStrictEqual(capJson.contact_sheet.grid, { rows: 1, cols: 2 });
    const cappedSb = JSON.parse(fs.readFileSync(path.join(cappedOut, 'storyboard.json'), 'utf8'));
    assertValidStoryboard(cappedSb);
    assert.strictEqual(cappedSb.shots.length, 2);
    console.log('  [PASS] --max-shots cap verified.\n');

    // =========================================================================
    // Test 4: Portrait 9:16 silent video (no audio) + 0-cut single-shot fallback + workspace default --out
    // =========================================================================
    console.log('Test 4: Portrait 9:16 silent video (no audio) + 0-cut fallback + isolated workspace default --out...');
    const isoWs = path.join(tmpRoot, 'iso_ws');
    const silentPortrait = path.join(isoWs, 'inputs', 'portrait_silent.mp4');
    createSilentColorVideo(silentPortrait, { color: '#2B5B84', size: '180x320', fps: 30, duration: 3 });

    const silentRes = runCli(['analyze', 'inputs/portrait_silent.mp4', '--json'], { cwd: isoWs });
    assert.strictEqual(silentRes.status, 0, `silent portrait analyze failed:\nstdout=${silentRes.stdout}\nstderr=${silentRes.stderr}`);
    const silentJson = JSON.parse(silentRes.stdout);
    assert.strictEqual(silentJson.ok, true);
    assert.strictEqual(silentJson.metadata.has_audio, false);
    assert.strictEqual(silentJson.metadata.audio_codec, null);
    assert.strictEqual(silentJson.metadata.aspect_ratio, '9:16');
    assert.strictEqual(silentJson.metadata.fps, 30);
    assert.strictEqual(silentJson.audio, null);
    assert.strictEqual(silentJson.detection.method, 'fallback_single_shot');
    assert.strictEqual(silentJson.detection.shots_count, 1);
    assert.strictEqual(silentJson.shots.length, 1);
    assert.match(silentJson.out_dir, /^renders\/analysis\/portrait_silent_[a-f0-9]{10}$/);
    assert.match(silentJson.storyboard_path, /^renders\/analysis\/portrait_silent_[a-f0-9]{10}\/storyboard\.json$/);
    assert.match(silentJson.contact_sheet.path, /^renders\/analysis\/portrait_silent_[a-f0-9]{10}\/contact_sheet\.jpg$/);

    const silentSbAbs = path.resolve(isoWs, silentJson.storyboard_path);
    const silentSb = JSON.parse(fs.readFileSync(silentSbAbs, 'utf8'));
    assert.strictEqual(silentSb.mode, 'cinema_silent');
    assert.strictEqual(silentSb.tts, false);
    assert.strictEqual(silentSb.geometry.aspect_ratio, '9:16');
    assert.strictEqual(silentSb.audio_mix.voice_volume, 0);

    const silentVal = runCli(['validate', silentJson.storyboard_path, '--json'], { cwd: isoWs });
    assert.strictEqual(silentVal.status, 0, `validate silent storyboard failed: ${silentVal.stdout}`);
    assert.strictEqual(JSON.parse(silentVal.stdout).warnings.length, 0);
    console.log('  [PASS] Portrait silent video, 0-cut single-shot fallback & workspace-relative paths verified.\n');

    // =========================================================================
    // Test 5: Longer 0-cut uniform fallback + very short video edge case
    // =========================================================================
    console.log('Test 5: Longer 0-cut uniform fallback & very short (0.3s) video edge case...');
    const longStaticVideo = path.join(tmpRoot, 'inputs', 'long_static.mp4');
    createSilentColorVideo(longStaticVideo, { color: '#446655', size: '320x180', fps: 12, duration: 14 });
    const longOut = path.join(tmpRoot, 'long_out');
    const longRes = runCli(['analyze', longStaticVideo, '--out', longOut, '--max-shots', '3', '--json']);
    assert.strictEqual(longRes.status, 0, `long static analyze failed: ${longRes.stderr}`);
    const longJson = JSON.parse(longRes.stdout);
    assert.strictEqual(longJson.detection.method, 'fallback_uniform');
    assert.ok(longJson.shots.length >= 2 && longJson.shots.length <= 3, `expected 2-3 uniform slices, got ${longJson.shots.length}`);

    const shortVideo = path.join(tmpRoot, 'inputs', 'tiny_03s.mp4');
    createSilentColorVideo(shortVideo, { color: '#884422', size: '320x180', fps: 24, duration: 0.3 });
    const shortOut = path.join(tmpRoot, 'short_out');
    const shortRes = runCli(['analyze', shortVideo, '--out', shortOut, '--json']);
    assert.strictEqual(shortRes.status, 0, `short video analyze failed: ${shortRes.stderr}`);
    const shortJson = JSON.parse(shortRes.stdout);
    assert.strictEqual(shortJson.shots.length, 1);
    assert.ok(fs.existsSync(path.join(shortOut, 'contact_sheet.jpg')));
    assertValidStoryboard(JSON.parse(fs.readFileSync(path.join(shortOut, 'storyboard.json'), 'utf8')));
    console.log('  [PASS] Uniform fallback & very short video verified.\n');

    // =========================================================================
    // Test 6: Human-readable CLI output & --help documentation
    // =========================================================================
    console.log('Test 6: Human-readable CLI output & --help documentation...');
    const humanOut = path.join(tmpRoot, 'human_out');
    const humanRes = runCli(['analyze', multiVideo, '--out', humanOut]);
    assert.strictEqual(humanRes.status, 0, `human analyze failed: ${humanRes.stderr}`);
    assert.ok(humanRes.stdout.includes('Analyzed reference video:'));
    assert.ok(humanRes.stdout.includes('Contact Sheet'));
    assert.ok(humanRes.stdout.includes('Storyboard v2'));

    const helpRes = runCli(['--help']);
    assert.strictEqual(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('./videogen analyze'), '--help must document ./videogen analyze');
    console.log('  [PASS] Human-readable output & --help verified.\n');

    // =========================================================================
    // Test 7: Fail-closed error handling, security & JSON error envelopes
    // =========================================================================
    console.log('Test 7: Fail-closed error handling, security guards & structured --json errors...');

    const missingArg = runCli(['analyze', '--json']);
    assert.notStrictEqual(missingArg.status, 0);
    assert.strictEqual(JSON.parse(missingArg.stdout).code, 'ANALYZE_MISSING_ARGUMENT');

    const notFound = runCli(['analyze', '/home/alice/missing_ref.mp4', '--json']);
    assert.notStrictEqual(notFound.status, 0);
    const notFoundJson = JSON.parse(notFound.stdout);
    assert.strictEqual(notFoundJson.code, 'ANALYZE_INPUT_NOT_FOUND');
    assert.ok(!notFound.stdout.includes('/home/alice/'), 'home username must be masked in error output');
    assert.ok(notFound.stdout.includes('/home/<user>/missing_ref.mp4'));

    const dirInput = runCli(['analyze', tmpRoot, '--json']);
    assert.notStrictEqual(dirInput.status, 0);
    assert.strictEqual(JSON.parse(dirInput.stdout).code, 'ANALYZE_INVALID_INPUT');

    const badFile = path.join(tmpRoot, 'not_a_video.mp4');
    fs.writeFileSync(badFile, 'this is not a video container\n', 'utf8');
    const corruptRes = runCli(['analyze', badFile, '--json']);
    assert.notStrictEqual(corruptRes.status, 0);
    assert.strictEqual(JSON.parse(corruptRes.stdout).code, 'ANALYZE_FFPROBE_FAILED');

    const audioOnly = path.join(tmpRoot, 'audio_only.wav');
    createAudioOnlyFile(audioOnly);
    const noVideoRes = runCli(['analyze', audioOnly, '--json']);
    assert.notStrictEqual(noVideoRes.status, 0);
    assert.strictEqual(JSON.parse(noVideoRes.stdout).code, 'ANALYZE_NO_VIDEO_STREAM');

    for (const badTh of ['-0.1', '1.5', 'NaN', 'abc']) {
      const r = runCli(['analyze', multiVideo, '--threshold', badTh, '--json']);
      assert.notStrictEqual(r.status, 0);
      assert.strictEqual(JSON.parse(r.stdout).code, 'ANALYZE_INVALID_THRESHOLD');
    }

    for (const badMs of ['0', '-2', '2.5', 'xyz']) {
      const r = runCli(['analyze', multiVideo, '--max-shots', badMs, '--json']);
      assert.notStrictEqual(r.status, 0);
      assert.strictEqual(JSON.parse(r.stdout).code, 'ANALYZE_INVALID_MAX_SHOTS');
    }

    const unsafeVideo = runCli(['analyze', '../escape.mp4', '--json']);
    assert.notStrictEqual(unsafeVideo.status, 0);
    assert.strictEqual(JSON.parse(unsafeVideo.stdout).code, 'ANALYZE_UNSAFE_PATH');

    const unsafeOut = runCli(['analyze', multiVideo, '--out', '../escape_dir', '--json']);
    assert.notStrictEqual(unsafeOut.status, 0);
    assert.strictEqual(JSON.parse(unsafeOut.stdout).code, 'ANALYZE_UNSAFE_PATH');

    const unsafeSb = runCli(['analyze', multiVideo, '--storyboard', '../escape.json', '--json']);
    assert.notStrictEqual(unsafeSb.status, 0);
    assert.strictEqual(JSON.parse(unsafeSb.stdout).code, 'ANALYZE_UNSAFE_PATH');

    const unknownFlagJson = runCli(['analyze', multiVideo, '--bogus-flag', '--json']);
    assert.notStrictEqual(unknownFlagJson.status, 0);
    assert.strictEqual(JSON.parse(unknownFlagJson.stdout).code, 'ANALYZE_INVALID_FLAG');

    const unknownFlagText = runCli(['analyze', multiVideo, '--bogus-flag']);
    assert.notStrictEqual(unknownFlagText.status, 0);
    assert.match(unknownFlagText.stderr, /Unknown flag/i);

    const extraPos = runCli(['analyze', multiVideo, 'extra.mp4', '--json']);
    assert.notStrictEqual(extraPos.status, 0);
    assert.strictEqual(JSON.parse(extraPos.stdout).code, 'ANALYZE_TOO_MANY_ARGUMENTS');

    // Verify 0 npm runtime deps
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.dependencies, undefined, 'package.json must maintain 0 runtime deps');
    console.log('  [PASS] All fail-closed error codes, path guards & JSON error envelopes verified.\n');

    // =========================================================================
    // Test 8: Behavioral argv-only / no-shell-injection test & ${...} filenames
    // =========================================================================
    console.log('Test 8: Behavioral argv-only shell-metacharacter safety & ${...} placeholder filenames...');
    const shellWs = path.join(tmpRoot, 'shell_ws');
    const sentinelFile = path.join(shellWs, 'pwned_sentinel');
    const sentinelOutFile = path.join(shellWs, 'pwned_out');
    const metaVideo = path.join(shellWs, 'clip_$(touch pwned_sentinel);&${v1}.mp4');
    const metaOut = path.join(shellWs, 'out_$(touch pwned_out);&${run1}');
    createSilentColorVideo(metaVideo, { color: '#336699', size: '320x180', fps: 24, duration: 2 });

    const observedExecCalls = [];
    const observedSpawnCalls = [];
    const metaReport = analyzer.analyzeVideo(metaVideo, {
      out: metaOut,
      workspaceDir: shellWs,
      execFn(bin, args, opts) {
        assert.ok(Array.isArray(args), 'execFn must receive an argv array');
        assert.ok(!opts || !opts.shell, 'execFn must never enable shell execution');
        observedExecCalls.push({ bin, args, opts });
        return lifecycle.runExecFileSync(bin, args, opts);
      },
      spawnFn(bin, args, opts) {
        assert.ok(Array.isArray(args), 'spawnFn must receive an argv array');
        assert.ok(!opts || !opts.shell, 'spawnFn must never enable shell execution');
        observedSpawnCalls.push({ bin, args, opts });
        return lifecycle.runSpawnSync(bin, args, opts);
      }
    });
    assert.strictEqual(metaReport.ok, true);
    assert.ok(observedExecCalls.length >= 1, 'expected ffprobe execFn call');
    assert.ok(observedSpawnCalls.length >= 3, 'expected ffmpeg scan, keyframe & contact sheet spawnFn calls');
    assert.strictEqual(fs.existsSync(sentinelFile), false, 'shell metacharacters in video path must not execute');
    assert.strictEqual(fs.existsSync(sentinelOutFile), false, 'shell metacharacters in --out path must not execute');

    const metaSbAbs = path.join(metaOut, 'storyboard.json');
    const metaSbRaw = fs.readFileSync(metaSbAbs, 'utf8');
    assert.ok(!/\$\{[^}]+\}/.test(metaSbRaw), 'generated storyboard must neutralize literal ${...} from paths');
    const metaVal = runCli(['validate', metaSbAbs, '--json'], { cwd: shellWs });
    assert.strictEqual(metaVal.status, 0, `validate on \${...} filename storyboard failed:\nstdout=${metaVal.stdout}\nstderr=${metaVal.stderr}`);
    assert.strictEqual(JSON.parse(metaVal.stdout).errors.length, 0);

    // Also verify --out . returns '.' for out_dir
    const dotWs = path.join(tmpRoot, 'dot_out_ws');
    const dotVideo = path.join(dotWs, 'input.mp4');
    createSilentColorVideo(dotVideo, { color: '#445566', size: '320x180', fps: 24, duration: 1.5 });
    const dotRes = runCli(['analyze', 'input.mp4', '--out', '.', '--json'], { cwd: dotWs });
    assert.strictEqual(dotRes.status, 0, `--out . analyze failed:\nstdout=${dotRes.stdout}\nstderr=${dotRes.stderr}`);
    const dotJson = JSON.parse(dotRes.stdout);
    assert.strictEqual(dotJson.out_dir, '.');
    assert.strictEqual(dotJson.storyboard_path, 'storyboard.json');
    console.log('  [PASS] Behavioral argv-only shell safety, ${...} path neutralization & --out . verified.\n');

    // =========================================================================
    // Test 9: Rotated portrait metadata, attached_pic filtering & non-zero PTS offset
    // =========================================================================
    console.log('Test 9: Rotated portrait video, attached_pic stream filtering & non-zero PTS offset...');
    const rotatedVideo = path.join(tmpRoot, 'inputs', 'rotated_90.mp4');
    createRotatedPortraitVideo(rotatedVideo);
    const rotOut = path.join(tmpRoot, 'rot_out');
    const rotRes = runCli(['analyze', rotatedVideo, '--out', rotOut, '--json']);
    assert.strictEqual(rotRes.status, 0, `rotated video analyze failed:\nstdout=${rotRes.stdout}\nstderr=${rotRes.stderr}`);
    const rotJson = JSON.parse(rotRes.stdout);
    assert.strictEqual(rotJson.metadata.width, 180, '90-deg rotated 320x180 video must report display width=180');
    assert.strictEqual(rotJson.metadata.height, 320, '90-deg rotated 320x180 video must report display height=320');
    assert.strictEqual(rotJson.metadata.aspect_ratio, '9:16');
    assert.ok(rotJson.contact_sheet.tile_size.height > rotJson.contact_sheet.tile_size.width, 'contact sheet tiles must be portrait for rotated portrait video');
    const rotSb = JSON.parse(fs.readFileSync(path.join(rotOut, 'storyboard.json'), 'utf8'));
    assert.strictEqual(rotSb.geometry.aspect_ratio, '9:16');
    assert.deepStrictEqual(rotSb.geometry.output_resolution, { width: 180, height: 320 });
    const rotKfDims = ffprobeDims(path.join(rotOut, 'keyframes', 'shot_01.jpg'));
    assert.strictEqual(rotKfDims.width, 180);
    assert.strictEqual(rotKfDims.height, 320);

    // Also verify legacy tags.rotate fallback (e.g. older containers/FFmpeg versions)
    const tagRotMeta = analyzer.probeVideoMetadata(rotatedVideo, {
      execFn() {
        return JSON.stringify({
          streams: [{
            index: 0,
            codec_type: 'video',
            codec_name: 'h264',
            width: 1920,
            height: 1080,
            avg_frame_rate: '30/1',
            duration: '4.0',
            disposition: { attached_pic: 0 },
            tags: { rotate: '270' }
          }],
          format: { format_name: 'mp4', duration: '4.0', size: '1024' }
        });
      }
    });
    assert.strictEqual(tagRotMeta.width, 1080);
    assert.strictEqual(tagRotMeta.height, 1920);
    assert.strictEqual(tagRotMeta.aspect_ratio, '9:16');

    const coverJpg = path.join(tmpRoot, 'inputs', 'cover.jpg');
    const audioCoverM4a = path.join(tmpRoot, 'inputs', 'song_with_cover.m4a');
    createAudioWithCoverArt(audioCoverM4a, coverJpg);
    const coverOnlyRes = runCli(['analyze', audioCoverM4a, '--json']);
    assert.notStrictEqual(coverOnlyRes.status, 0, 'audio with attached_pic cover art must fail as no video stream');
    assert.strictEqual(JSON.parse(coverOnlyRes.stdout).code, 'ANALYZE_NO_VIDEO_STREAM');

    const coverPlusVideo = path.join(tmpRoot, 'inputs', 'cover_then_video.mp4');
    createCoverArtBeforeVideoContainer(coverPlusVideo, coverJpg, multiVideo);
    const cpvOut = path.join(tmpRoot, 'cpv_out');
    const cpvRes = runCli(['analyze', coverPlusVideo, '--out', cpvOut, '--json']);
    assert.strictEqual(cpvRes.status, 0, `cover+video analyze failed:\nstdout=${cpvRes.stdout}\nstderr=${cpvRes.stderr}`);
    const cpvJson = JSON.parse(cpvRes.stdout);
    assert.strictEqual(cpvJson.metadata.video_codec, 'h264', 'must select real video stream rather than attached_pic mjpeg');
    assert.strictEqual(cpvJson.metadata.width, 320);
    assert.strictEqual(cpvJson.metadata.height, 180);
    assert.strictEqual(cpvJson.detection.shots_count, 3);

    // Verify stream-0 attached_pic skipping and explicit -map 0:<vIdx> / -map 0:<aIdx> propagation
    const mapSpyOut = path.join(tmpRoot, 'map_spy_out');
    const mapSpyCalls = [];
    const mapSpyReport = analyzer.analyzeVideo(multiVideo, {
      out: mapSpyOut,
      execFn() {
        return JSON.stringify({
          streams: [
            { index: 0, codec_type: 'video', codec_name: 'mjpeg', width: 200, height: 200, disposition: { attached_pic: 1 } },
            { index: 1, codec_type: 'video', codec_name: 'h264', width: 320, height: 180, avg_frame_rate: '24/1', duration: '6.0', disposition: { attached_pic: 0 } },
            { index: 2, codec_type: 'audio', codec_name: 'aac', channels: 1, sample_rate: '44100' }
          ],
          format: { format_name: 'mov,mp4', duration: '6.0', size: '4096' }
        });
      },
      spawnFn(bin, args, opts) {
        mapSpyCalls.push({ bin, args });
        if (args.includes('null')) {
          return { status: 0, stderr: '[Parsed_showinfo_2 @ 0x1] n:0 pts_time:2.0\n[Parsed_volumedetect_0 @ 0x1] mean_volume: -20.0 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: -10.0 dB\n' };
        }
        const outTarget = args[args.length - 1];
        fs.writeFileSync(outTarget, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return { status: 0, stderr: '' };
      }
    });
    assert.strictEqual(mapSpyReport.metadata.video_stream_index, 1);
    assert.strictEqual(mapSpyReport.metadata.audio_stream_index, 2);
    const scanArgs = mapSpyCalls[0].args;
    assert.ok(scanArgs.includes('-map') && scanArgs.includes('0:1') && scanArgs.includes('0:2'), `scan must map 0:1 and 0:2, got: ${scanArgs.join(' ')}`);
    const kfArgs = mapSpyCalls[1].args;
    assert.ok(kfArgs.includes('-map') && kfArgs.includes('0:1'), `keyframe extraction must map 0:1, got: ${kfArgs.join(' ')}`);

    const shiftedTs = path.join(tmpRoot, 'inputs', 'shifted_pts.ts');
    createNonZeroPtsOffsetVideo(multiVideo, shiftedTs, 10);
    const ptsOut = path.join(tmpRoot, 'pts_out');
    const ptsRes = runCli(['analyze', shiftedTs, '--out', ptsOut, '--json']);
    assert.strictEqual(ptsRes.status, 0, `shifted PTS analyze failed:\nstdout=${ptsRes.stdout}\nstderr=${ptsRes.stderr}`);
    const ptsJson = JSON.parse(ptsRes.stdout);
    assert.strictEqual(ptsJson.detection.method, 'scene_detect', 'non-zero start_time clip must still detect scene cuts');
    assert.strictEqual(ptsJson.detection.raw_cuts_detected, 2);
    assert.strictEqual(ptsJson.detection.shots_count, 3);
    assert.ok(ptsJson.audio && ptsJson.audio.silence_total_sec >= 1.2 && ptsJson.audio.silence_total_sec <= 1.8, `expected ~1.5s silence on shifted PTS clip, got ${ptsJson.audio && ptsJson.audio.silence_total_sec}`);
    console.log('  [PASS] Rotated portrait, attached_pic filtering & non-zero PTS offset verified.\n');

    // =========================================================================
    // Test 10: keyframesDir symlink escape, file collision & escaping keyframe symlink
    // =========================================================================
    console.log('Test 10: keyframesDir symlink escape, non-directory collision & keyframe symlink rejection...');
    const outsideVictimDir = path.join(tmpRoot, 'outside_victim');
    fs.mkdirSync(outsideVictimDir, { recursive: true });
    const victimShot = path.join(outsideVictimDir, 'shot_01.jpg');
    fs.writeFileSync(victimShot, 'DO_NOT_DELETE', 'utf8');

    const symKfOut = path.join(tmpRoot, 'sym_kf_out');
    fs.mkdirSync(symKfOut, { recursive: true });
    fs.symlinkSync(outsideVictimDir, path.join(symKfOut, 'keyframes'));
    const symKfRes = runCli(['analyze', multiVideo, '--out', symKfOut, '--json']);
    assert.notStrictEqual(symKfRes.status, 0);
    assert.strictEqual(JSON.parse(symKfRes.stdout).code, 'ANALYZE_UNSAFE_PATH');
    assert.strictEqual(fs.readFileSync(victimShot, 'utf8'), 'DO_NOT_DELETE', 'external directory files must not be deleted or overwritten via keyframes symlink');

    const fileKfOut = path.join(tmpRoot, 'file_kf_out');
    fs.mkdirSync(fileKfOut, { recursive: true });
    fs.writeFileSync(path.join(fileKfOut, 'keyframes'), 'blocking file', 'utf8');
    const fileKfRes = runCli(['analyze', multiVideo, '--out', fileKfOut, '--json']);
    assert.notStrictEqual(fileKfRes.status, 0);
    assert.strictEqual(JSON.parse(fileKfRes.stdout).code, 'ANALYZE_INVALID_OUTPUT_DIR');

    const symShotOut = path.join(tmpRoot, 'sym_shot_out');
    fs.mkdirSync(path.join(symShotOut, 'keyframes'), { recursive: true });
    fs.symlinkSync(victimShot, path.join(symShotOut, 'keyframes', 'shot_01.jpg'));
    const symShotRes = runCli(['analyze', multiVideo, '--out', symShotOut, '--json']);
    assert.notStrictEqual(symShotRes.status, 0);
    assert.strictEqual(JSON.parse(symShotRes.stdout).code, 'ANALYZE_UNSAFE_PATH');
    assert.strictEqual(fs.readFileSync(victimShot, 'utf8'), 'DO_NOT_DELETE', 'escaping keyframe symlink target must remain untouched');
    console.log('  [PASS] Symlink escape & non-directory collision guards verified.\n');

    console.log('=== ALL VIDEOGEN ANALYZE TESTS PASSED ===\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

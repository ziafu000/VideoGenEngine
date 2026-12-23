/**
 * Regression Tests for PR1 P0 Hotfixes (F-01, F-03, F-04, F-07):
 *   1. F-01: Episode-scoped archival & safe cleanup in engine/archive.js + CLI `--clean-all`
 *   2. F-03: PowerShell host/IP validation & single-quoted literal escaping in engine/bridge.js
 *   3. F-04: MD5 deduplication self-collision fix on `--force` / re-renders in providers/index.js & tts.js
 *   4. F-07: ElevenLabs History text whitespace normalization regex fix in engine/tts.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../engine/config');
const archive = require('../engine/archive');
const bridge = require('../engine/bridge');
const providers = require('../engine/providers');
const tts = require('../engine/tts');

console.log('=== RUNNING ARCHIVE & P0 HOTFIXES REGRESSION TEST SUITE ===\n');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-pr1-hotfixes-'));

function cleanupTmpRoot() {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

// ============================================================================
// TEST 1: F-01 Episode-Scoped Archival & Safe Default Cleanup vs --clean-all
// ============================================================================
async function testArchiveEpisodeScopedAndCleanAll() {
  console.log('Test 1: F-01 episode-scoped archival, sibling/lock/staging preservation & --clean-all...');

  // 1a. Episode-scoped archival & default cleanup preserves sibling episodes, .locks/, ready_to_publish/, .gitkeep
  const ws = path.join(tmpRoot, 'ws_episode');
  const rendersRoot = path.join(ws, 'renders');
  const audioRoot = path.join(ws, 'audio');
  const outputRoot = path.join(ws, 'output');
  const destOrig = path.join(ws, 'dest_original');
  const destFinal = path.join(ws, 'dest_final');

  const epTarget = 'ep_alpha';
  const epSibling = 'ep_beta';
  const targetRenderDir = path.join(rendersRoot, epTarget);
  const siblingRenderDir = path.join(rendersRoot, epSibling);
  const locksDir = path.join(rendersRoot, '.locks');
  const targetAudioDir = path.join(audioRoot, epTarget);
  const siblingAudioDir = path.join(audioRoot, epSibling);
  const stagingDir = path.join(outputRoot, 'ready_to_publish', 'demo_ch', 'ep_beta');

  for (const d of [targetRenderDir, siblingRenderDir, locksDir, targetAudioDir, siblingAudioDir, stagingDir, destOrig, destFinal]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // .gitkeep files
  fs.writeFileSync(path.join(rendersRoot, '.gitkeep'), '');
  fs.writeFileSync(path.join(audioRoot, '.gitkeep'), '');
  fs.writeFileSync(path.join(outputRoot, '.gitkeep'), '');

  // Active lockfile in renders/.locks/
  const activeLock = path.join(locksDir, 'ep_beta.lock');
  fs.writeFileSync(activeLock, JSON.stringify({ pid: process.pid }));

  // Target episode materials (.mp4, .png, .jpg, .webp, .hash, subtitles.ass, .mp3, .wav)
  fs.writeFileSync(path.join(targetRenderDir, 'shot_01.mp4'), 'alpha-video-bytes');
  fs.writeFileSync(path.join(targetRenderDir, 'shot_02.png'), 'alpha-png-bytes');
  fs.writeFileSync(path.join(targetRenderDir, 'shot_03.jpg'), 'alpha-jpg-bytes');
  fs.writeFileSync(path.join(targetRenderDir, 'shot_04.webp'), 'alpha-webp-bytes');
  fs.writeFileSync(path.join(targetRenderDir, '.shot_01.hash'), 'hash-alpha-01');
  fs.writeFileSync(path.join(targetRenderDir, 'subtitles.ass'), '[Script Info]\nTitle: Alpha\n');
  fs.writeFileSync(path.join(targetAudioDir, 'voice_shot_01.mp3'), 'alpha-mp3-bytes');
  fs.writeFileSync(path.join(targetAudioDir, 'voice_shot_02.wav'), 'alpha-wav-bytes');
  const targetMaster = path.join(outputRoot, `${epTarget}_master_1080p.mp4`);
  fs.writeFileSync(targetMaster, 'alpha-master-mp4');

  // Sibling episode materials & staged bundle
  const siblingClip = path.join(siblingRenderDir, 'shot_01.mp4');
  const siblingAudio = path.join(siblingAudioDir, 'voice_shot_01.wav');
  const siblingMaster = path.join(outputRoot, `${epSibling}_master_1080p.mp4`);
  const stagedVideo = path.join(stagingDir, 'video.mp4');
  fs.writeFileSync(siblingClip, 'beta-video-bytes');
  fs.writeFileSync(siblingAudio, 'beta-audio-bytes');
  fs.writeFileSync(siblingMaster, 'beta-master-mp4');
  fs.writeFileSync(stagedVideo, 'beta-staged-mp4');

  const sbPath = path.join(ws, `${epTarget}.json`);
  const sbData = {
    project: { id: epTarget, title: 'Episode Alpha' },
    shots: [{ id: 'shot_01' }, { id: 'shot_02' }, { id: 'shot_03' }, { id: 'shot_04' }]
  };
  fs.writeFileSync(sbPath, JSON.stringify(sbData, null, 2));

  const ok = await archive.archiveProject({
    storyboard: sbData,
    storyboardPath: sbPath,
    masterVideoPath: targetMaster,
    rendersRoot,
    audioRoot,
    outputRoot,
    destOriginal: destOrig,
    destFinal
  });
  assert.strictEqual(ok, true);

  // Verify archived files in DEST_ORIGINAL and DEST_FINAL
  const matDirs = fs.readdirSync(destOrig);
  assert.strictEqual(matDirs.length, 1, 'Expected one episode archive directory in DEST_ORIGINAL');
  const matDir = path.join(destOrig, matDirs[0]);
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'shot_01.mp4'), 'utf8'), 'alpha-video-bytes');
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'shot_02.png'), 'utf8'), 'alpha-png-bytes');
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'shot_03.jpg'), 'utf8'), 'alpha-jpg-bytes');
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'shot_04.webp'), 'utf8'), 'alpha-webp-bytes');
  assert.strictEqual(fs.readFileSync(path.join(matDir, '.shot_01.hash'), 'utf8'), 'hash-alpha-01');
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'subtitles.ass'), 'utf8'), '[Script Info]\nTitle: Alpha\n');
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'audio', 'voice_shot_01.mp3'), 'utf8'), 'alpha-mp3-bytes');
  assert.strictEqual(fs.readFileSync(path.join(matDir, 'audio', 'voice_shot_02.wav'), 'utf8'), 'alpha-wav-bytes');
  assert.ok(fs.existsSync(path.join(matDir, 'storyboard_backup.json')), 'storyboard_backup.json must be archived');
  assert.strictEqual(fs.readFileSync(path.join(destFinal, 'Episode_Alpha.mp4'), 'utf8'), 'alpha-master-mp4');

  // Verify ONLY target episode ephemeral files were cleaned
  assert.strictEqual(fs.existsSync(targetRenderDir), false, 'Target episode render dir must be cleaned');
  assert.strictEqual(fs.existsSync(targetAudioDir), false, 'Target episode audio dir must be cleaned');
  assert.strictEqual(fs.existsSync(targetMaster), false, 'Target archived master must be cleaned');

  // Verify sibling episode, .locks/, ready_to_publish/, and .gitkeep were 100% preserved!
  assert.strictEqual(fs.readFileSync(siblingClip, 'utf8'), 'beta-video-bytes', 'Sibling render dir MUST NOT be deleted');
  assert.strictEqual(fs.readFileSync(siblingAudio, 'utf8'), 'beta-audio-bytes', 'Sibling audio dir MUST NOT be deleted');
  assert.strictEqual(fs.readFileSync(siblingMaster, 'utf8'), 'beta-master-mp4', 'Sibling master MUST NOT be deleted');
  assert.strictEqual(fs.readFileSync(stagedVideo, 'utf8'), 'beta-staged-mp4', 'output/ready_to_publish/ MUST NOT be deleted');
  assert.ok(fs.existsSync(activeLock), 'renders/.locks/ active lockfile MUST NOT be deleted');
  assert.ok(fs.existsSync(path.join(rendersRoot, '.gitkeep')));
  assert.ok(fs.existsSync(path.join(audioRoot, '.gitkeep')));
  assert.ok(fs.existsSync(path.join(outputRoot, '.gitkeep')));

  // 1b. Failure during archival MUST NOT delete any workspace files
  const epFail = 'ep_fail';
  const failRenderDir = path.join(rendersRoot, epFail);
  fs.mkdirSync(failRenderDir, { recursive: true });
  const failClip = path.join(failRenderDir, 'shot_01.mp4');
  fs.writeFileSync(failClip, 'do-not-delete');
  // Create a symlink escaping rendersRoot inside failRenderDir so copyAndVerifyFile fails closed
  const outsideSecret = path.join(ws, 'outside_file.mp4');
  fs.writeFileSync(outsideSecret, 'outside');
  fs.symlinkSync(outsideSecret, path.join(failRenderDir, 'shot_02.mp4'));

  await assert.rejects(
    () => archive.archiveProject({
      storyboard: { project: { id: epFail, title: 'Fail Ep' }, shots: [{ id: 'shot_01' }, { id: 'shot_02' }] },
      rendersRoot,
      audioRoot,
      outputRoot,
      destOriginal: destOrig,
      destFinal
    }),
    /Unsafe archive source path/i
  );
  assert.ok(fs.existsSync(failClip), 'Failed archive must NOT delete target episode files');
  assert.ok(fs.existsSync(siblingClip), 'Failed archive must NOT touch sibling episode files');
  assert.ok(fs.existsSync(activeLock), 'Failed archive must NOT touch .locks/');
  fs.rmSync(failRenderDir, { recursive: true, force: true });

  // 1b-2. Symlinked episode render/audio directories pointing outside workspace MUST fail closed
  const outsideRenderDir = path.join(ws, 'outside_renders_dir');
  const outsideAudioDir = path.join(ws, 'outside_audio_dir');
  fs.mkdirSync(outsideRenderDir, { recursive: true });
  fs.mkdirSync(outsideAudioDir, { recursive: true });
  fs.writeFileSync(path.join(outsideRenderDir, 'shot_01.mp4'), 'secret-outside-render');
  fs.writeFileSync(path.join(outsideAudioDir, 'voice_shot_01.wav'), 'secret-outside-audio');

  const symlinkRenderEp = path.join(rendersRoot, 'ep_symlink_render');
  fs.symlinkSync(outsideRenderDir, symlinkRenderEp);
  try {
    await assert.rejects(
      () => archive.archiveProject({
        storyboard: { project: { id: 'ep_symlink_render', title: 'Symlink Render Ep' }, shots: [{ id: 'shot_01' }] },
        rendersRoot,
        audioRoot,
        outputRoot,
        destOriginal: destOrig,
        destFinal
      }),
      /Unsafe symlinked render source directory/i
    );
    await assert.rejects(
      () => archive.archiveProject({
        storyboard: { project: { id: 'ep_symlink_render', title: 'Symlink Render Ep' }, shots: [{ id: 'shot_01' }] },
        videoClipsDir: symlinkRenderEp,
        rendersRoot,
        audioRoot,
        outputRoot,
        destOriginal: destOrig,
        destFinal
      }),
      /Unsafe symlinked render source directory/i
    );
  } finally {
    fs.unlinkSync(symlinkRenderEp);
  }

  const symlinkAudioEp = path.join(audioRoot, 'ep_symlink_audio');
  fs.symlinkSync(outsideAudioDir, symlinkAudioEp);
  try {
    await assert.rejects(
      () => archive.archiveProject({
        storyboard: { project: { id: 'ep_symlink_audio', title: 'Symlink Audio Ep' }, shots: [{ id: 'shot_01' }] },
        rendersRoot,
        audioRoot,
        outputRoot,
        destOriginal: destOrig,
        destFinal
      }),
      /Unsafe symlinked audio source directory/i
    );
    await assert.rejects(
      () => archive.archiveProject({
        storyboard: { project: { id: 'ep_symlink_audio', title: 'Symlink Audio Ep' }, shots: [{ id: 'shot_01' }] },
        audioDir: symlinkAudioEp,
        rendersRoot,
        audioRoot,
        outputRoot,
        destOriginal: destOrig,
        destFinal
      }),
      /Unsafe symlinked audio source directory/i
    );
  } finally {
    fs.unlinkSync(symlinkAudioEp);
  }

  // 1c. Legacy top-level fallback: empty shots fails closed, silent episode never deletes shared top-level files,
  // and owned legacy shots clean only matching shot files while preserving shared top-level subtitles/timings
  const legacyClip = path.join(rendersRoot, 'legacy_01.mp4');
  const otherTopClip = path.join(rendersRoot, 'unrelated_99.mp4');
  const sharedTopAss = path.join(rendersRoot, 'subtitles.ass');
  const sharedTopSrt = path.join(rendersRoot, 'subtitles.srt');
  const legacyAudio = path.join(audioRoot, 'voice_legacy_01.wav');
  const otherTopAudio = path.join(audioRoot, 'voice_unrelated_99.wav');
  const sharedTopTimings = path.join(audioRoot, 'clause_timings.json');
  fs.writeFileSync(legacyClip, 'legacy-mp4');
  fs.writeFileSync(otherTopClip, 'unrelated-mp4');
  fs.writeFileSync(sharedTopAss, '[Script Info]\nTitle: Shared\n');
  fs.writeFileSync(sharedTopSrt, '1\n00:00:00,000 --> 00:00:01,000\nShared\n');
  fs.writeFileSync(legacyAudio, 'legacy-wav');
  fs.writeFileSync(otherTopAudio, 'unrelated-wav');
  fs.writeFileSync(sharedTopTimings, JSON.stringify({ owner: 'other_ep' }));

  // Empty shotIds in legacy fallback must not archive or delete any top-level files
  await archive.archiveProject({
    storyboard: { project: { id: 'empty_shots_ep', title: 'Empty Shots Ep' }, shots: [] },
    rendersRoot,
    audioRoot,
    outputRoot,
    destOriginal: destOrig,
    destFinal
  });
  assert.strictEqual(fs.readFileSync(legacyClip, 'utf8'), 'legacy-mp4', 'Empty shotIds must preserve top-level render clips');
  assert.strictEqual(fs.readFileSync(otherTopClip, 'utf8'), 'unrelated-mp4', 'Empty shotIds must preserve unrelated render clips');
  assert.strictEqual(fs.readFileSync(sharedTopAss, 'utf8'), '[Script Info]\nTitle: Shared\n', 'Empty shotIds must preserve shared top-level subtitles.ass');
  assert.strictEqual(fs.readFileSync(sharedTopSrt, 'utf8'), '1\n00:00:00,000 --> 00:00:01,000\nShared\n', 'Empty shotIds must preserve shared top-level subtitles.srt');
  assert.strictEqual(fs.readFileSync(legacyAudio, 'utf8'), 'legacy-wav', 'Empty shotIds must preserve top-level audio files');
  assert.strictEqual(fs.readFileSync(sharedTopTimings, 'utf8'), JSON.stringify({ owner: 'other_ep' }), 'Empty shotIds must preserve shared top-level clause_timings.json');

  // Silent-cinema episode with its own renders/<ep>/ and no audio/<ep>/ must not delete shared top-level audio/clause_timings.json
  const silentRenderDir = path.join(rendersRoot, 'ep_silent');
  fs.mkdirSync(silentRenderDir, { recursive: true });
  fs.writeFileSync(path.join(silentRenderDir, 'silent_01.mp4'), 'silent-mp4');
  await archive.archiveProject({
    storyboard: { project: { id: 'ep_silent', title: 'Silent Ep' }, tts: false, shots: [{ id: 'silent_01' }] },
    rendersRoot,
    audioRoot,
    outputRoot,
    destOriginal: destOrig,
    destFinal
  });
  assert.strictEqual(fs.existsSync(silentRenderDir), false, 'Silent episode render dir should be cleaned');
  assert.strictEqual(fs.readFileSync(sharedTopTimings, 'utf8'), JSON.stringify({ owner: 'other_ep' }), 'Silent episode fallback must preserve shared top-level clause_timings.json');
  assert.strictEqual(fs.readFileSync(sharedTopAss, 'utf8'), '[Script Info]\nTitle: Shared\n', 'Silent episode must preserve shared top-level subtitles.ass');

  // Legacy top-level episode with matching shots cleans only owned shot files and preserves shared top-level files
  await archive.archiveProject({
    storyboard: { project: { id: 'legacy_ep', title: 'Legacy Ep' }, shots: [{ id: 'legacy_01' }] },
    rendersRoot,
    audioRoot,
    outputRoot,
    destOriginal: destOrig,
    destFinal
  });
  assert.strictEqual(fs.existsSync(legacyClip), false, 'Archived legacy top-level shot clip should be cleaned');
  assert.strictEqual(fs.existsSync(legacyAudio), false, 'Archived legacy top-level audio should be cleaned');
  assert.strictEqual(fs.readFileSync(otherTopClip, 'utf8'), 'unrelated-mp4', 'Unrelated top-level clip must be preserved');
  assert.strictEqual(fs.readFileSync(otherTopAudio, 'utf8'), 'unrelated-wav', 'Unrelated top-level audio must be preserved');
  assert.strictEqual(fs.readFileSync(sharedTopAss, 'utf8'), '[Script Info]\nTitle: Shared\n', 'Legacy fallback must not unlink shared top-level subtitles.ass');
  assert.strictEqual(fs.readFileSync(sharedTopSrt, 'utf8'), '1\n00:00:00,000 --> 00:00:01,000\nShared\n', 'Legacy fallback must not unlink shared top-level subtitles.srt');
  assert.strictEqual(fs.readFileSync(sharedTopTimings, 'utf8'), JSON.stringify({ owner: 'other_ep' }), 'Legacy fallback must not unlink shared top-level clause_timings.json');
  assert.ok(fs.existsSync(siblingClip), 'Sibling episode dir must be preserved during legacy fallback');
  assert.ok(fs.existsSync(activeLock), 'renders/.locks/ must be preserved during legacy fallback');

  // 1d. Explicit --clean-all wipes sibling workspace folders while STILL preserving .gitkeep and renders/.locks/
  await archive.archiveProject({
    storyboard: { project: { id: epSibling, title: 'Episode Beta' }, shots: [{ id: 'shot_01' }] },
    masterVideoPath: siblingMaster,
    cleanAll: true,
    rendersRoot,
    audioRoot,
    outputRoot,
    destOriginal: destOrig,
    destFinal
  });
  assert.strictEqual(fs.existsSync(siblingRenderDir), false, '--clean-all removes sibling render dir');
  assert.strictEqual(fs.existsSync(otherTopClip), false, '--clean-all removes remaining top-level files');
  assert.strictEqual(fs.existsSync(siblingAudioDir), false, '--clean-all removes sibling audio dir');
  assert.ok(fs.existsSync(activeLock), '--clean-all MUST STILL preserve renders/.locks/ active lockfiles');
  assert.ok(fs.existsSync(path.join(rendersRoot, '.gitkeep')), '--clean-all must preserve .gitkeep');
  assert.ok(fs.existsSync(path.join(audioRoot, '.gitkeep')), '--clean-all must preserve .gitkeep');
  assert.ok(fs.existsSync(path.join(outputRoot, '.gitkeep')), '--clean-all must preserve .gitkeep');

  // 1e. CLI `./videogen archive <sb> --clean-all` flag validation (accepted) vs unknown flag (rejected)
  const cliSb = path.join(ws, 'cli_archive_test.json');
  fs.writeFileSync(cliSb, JSON.stringify({ project: { id: 'cli_arch', title: 'CLI Arch' }, shots: [{ id: 'shot_01', prompt: 'Ocean' }] }));
  const badFlag = spawnSync(process.execPath, [
    path.join(config.PROJECT_DIR, 'videogen'),
    'archive',
    cliSb,
    '--bogus-flag'
  ], { encoding: 'utf8' });
  assert.notStrictEqual(badFlag.status, 0, 'Unknown flag on archive must fail closed');
  assert.ok((badFlag.stderr || '').includes('Unknown flag'));

  const okFlag = spawnSync(process.execPath, [
    path.join(config.PROJECT_DIR, 'videogen'),
    'archive',
    cliSb,
    '--clean-all'
  ], {
    encoding: 'utf8',
    env: { ...process.env, DEST_ORIGINAL: '', DEST_FINAL: '' }
  });
  assert.strictEqual(okFlag.status, 0, `--clean-all must be accepted by CLI archive: ${okFlag.stdout} ${okFlag.stderr}`);

  console.log('  [PASS] F-01 episode-scoped archival, failure safety, and --clean-all verified.\n');
}

// ============================================================================
// TEST 2: F-03 PowerShell Single-Quoted Escaping & Strict Host/IP Validation
// ============================================================================
function testBridgePowerShellInjectionProtection() {
  console.log('Test 2: F-03 bridge.js host/IP validation and single-quoted PowerShell literals...');

  assert.strictEqual(bridge.validateBridgeHostValue('', 'wslHostIp'), '');

  // Valid IPv4, IPv6, and hostnames emit single-quoted PowerShell literals (never double-quoted)
  for (const [hostIp, guestIp] of [
    ['172.20.0.1', '172.20.0.2'],
    ['localhost', '127.0.0.1'],
    ['wsl-host.local', '::1'],
    ['127.0.0.1', '']
  ]) {
    const ps = bridge.buildWindowsBridgePowerShell({
      platform: 'linux',
      isWsl: true,
      winUser: 'TestUser',
      wslGuestIp: guestIp,
      env: { WIN_HOST: hostIp, CDP_RENDER_HOST: hostIp }
    });
    assert.ok(ps.includes(`$wslHostIp = '${hostIp}'`), `Expected single-quoted $wslHostIp = '${hostIp}'`);
    assert.ok(ps.includes(`$wslGuestIp = '${guestIp}'`), `Expected single-quoted $wslGuestIp = '${guestIp}'`);
    assert.ok(!ps.includes(`$wslHostIp = "`), 'Must NEVER emit double-quoted $wslHostIp assignment');
    assert.ok(!ps.includes(`$wslGuestIp = "`), 'Must NEVER emit double-quoted $wslGuestIp assignment');
  }

  // Single-quote doubling helper check
  assert.strictEqual(bridge.toPowerShellSingleQuoted("a'b"), "'a''b'");

  // Injection payloads MUST fail closed
  const maliciousValues = [
    '$(calc.exe)',
    '172.20.0.1$(whoami)',
    '$env:USERNAME',
    '172.20.0.1`;Start-Process calc',
    '172.20.0.1; calc',
    '172.20.0.1" + $(id) + "',
    "172.20.0.1' + 'x",
    '172.20.0.1\nStart-Process calc',
    '172.20.0.1\r\nwhoami',
    '172.20.0.1 | whoami',
    '172.20.0.1 & calc',
    '172.20.0.1 extra'
  ];

  for (const bad of maliciousValues) {
    assert.throws(
      () => bridge.validateBridgeHostValue(bad, 'wslHostIp'),
      /Invalid wslHostIp/i,
      `Must reject malicious host value: ${JSON.stringify(bad)}`
    );
    assert.throws(
      () => bridge.buildWindowsBridgePowerShell({
        platform: 'linux',
        isWsl: true,
        winUser: 'TestUser',
        wslGuestIp: '172.20.0.2',
        env: { WIN_HOST: bad, CDP_RENDER_HOST: bad }
      }),
      /Invalid wslHostIp/i,
      `buildWindowsBridgePowerShell must reject malicious wslHostIp: ${JSON.stringify(bad)}`
    );
    assert.throws(
      () => bridge.buildWindowsBridgePowerShell({
        platform: 'linux',
        isWsl: true,
        winUser: 'TestUser',
        wslGuestIp: bad,
        env: { WIN_HOST: '172.20.0.1', CDP_RENDER_HOST: '172.20.0.1' }
      }),
      /Invalid wslGuestIp/i,
      `buildWindowsBridgePowerShell must reject malicious wslGuestIp: ${JSON.stringify(bad)}`
    );
  }

  console.log('  [PASS] F-03 PowerShell host/IP validation and single-quoted escaping verified.\n');
}

// ============================================================================
// TEST 3: F-04 MD5 Deduplication Self-Collision Fix (--force / re-render)
// ============================================================================
async function testMd5SelfCollisionFix() {
  console.log('Test 3: F-04 MD5 deduplication allows --force self-overwrite while still blocking cross-shot duplicates...');

  // 3a. providers.renderStoryboard: --force re-render of shot_02 yielding identical bytes to its own previous file
  const customProviderId = `test-md5-dedup-${process.pid}`;
  const shotPayloads = {
    shot_01: Buffer.concat([Buffer.from('PNG_SHOT_01_'), Buffer.alloc(2048, 0x11)]),
    shot_02: Buffer.concat([Buffer.from('PNG_SHOT_02_'), Buffer.alloc(2048, 0x22)])
  };

  providers.registerProvider({
    id: customProviderId,
    label: 'Test MD5 Dedup Provider',
    requiresBridge: false,
    bridgeTabs: [],
    capabilities: { image: true, video: false, video_ingredients: false, character_sheet: false, llm: false },
    defaultModels: { image: 'mock-img-v1' },
    postImageDelayMs: 0,
    generateImage: async ({ outputPath, seenHashes }) => {
      const shotKey = path.basename(outputPath, '.png');
      const buf = shotPayloads[shotKey];
      const hash = crypto.createHash('md5').update(buf).digest('hex');
      if (seenHashes && seenHashes.has(hash)) {
        throw new Error(`Image Doubling detected: ${hash}`);
      }
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, buf);
      if (seenHashes) seenHashes.add(hash);
      return { path: outputPath, hash, size: buf.length };
    }
  });

  const rendersDir = path.join(tmpRoot, 'md5_renders');
  const sb = {
    project: { id: 'ep_md5_test', title: 'MD5 Test' },
    render_mode: 'image',
    shots: [
      { id: 'shot_01', image_prompt: 'Scene one' },
      { id: 'shot_02', image_prompt: 'Scene two' }
    ]
  };

  try {
    // Initial render of both shots succeeds
    const r1 = await providers.renderStoryboard(sb, {
      provider: customProviderId,
      imageModel: 'mock-img-v1',
      rendersDir
    });
    assert.strictEqual(r1.failedCount, 0);
    assert.strictEqual(r1.results.filter(r => r.status === 'rendered').length, 2);

    // Re-render shot_02 with --force producing IDENTICAL bytes to its own previous file -> MUST SUCCEED
    const rForceSelf = await providers.renderStoryboard(sb, {
      provider: customProviderId,
      imageModel: 'mock-img-v1',
      targetShots: ['shot_02'],
      force: true,
      rendersDir
    });
    assert.strictEqual(rForceSelf.failedCount, 0, '--force re-render of shot_02 with identical bytes must NOT self-collide');
    assert.strictEqual(rForceSelf.results[0].status, 'rendered');

    // Re-render BOTH shots with --force producing their own distinct identical bytes -> MUST SUCCEED
    const rForceAll = await providers.renderStoryboard(sb, {
      provider: customProviderId,
      imageModel: 'mock-img-v1',
      force: true,
      rendersDir
    });
    assert.strictEqual(rForceAll.failedCount, 0, '--force re-render of all distinct shots must NOT self-collide');

    // Cross-shot duplicate: force shot_02 to emit shot_01's bytes -> MUST FAIL CLOSED with doubling error!
    shotPayloads.shot_02 = shotPayloads.shot_01;
    const rCrossDupe = await providers.renderStoryboard(sb, {
      provider: customProviderId,
      imageModel: 'mock-img-v1',
      targetShots: ['shot_02'],
      force: true,
      rendersDir
    });
    assert.strictEqual(rCrossDupe.failedCount, 1, 'Cross-shot duplicate against untouched shot_01 MUST still fail');
    assert.match(rCrossDupe.results[0].error, /Image Doubling/i);

    // Cross-shot duplicate across two pending forced shots in the same run -> shot_01 succeeds, shot_02 MUST FAIL!
    const rTwoPendingDupe = await providers.renderStoryboard(sb, {
      provider: customProviderId,
      imageModel: 'mock-img-v1',
      force: true,
      rendersDir
    });
    assert.strictEqual(rTwoPendingDupe.failedCount, 1, 'Two distinct pending shots producing identical bytes MUST still fail');
    assert.strictEqual(rTwoPendingDupe.results[0].status, 'rendered');
    assert.strictEqual(rTwoPendingDupe.results[1].status, 'failed');
    assert.match(rTwoPendingDupe.results[1].error, /Image Doubling/i);
  } finally {
    providers.unregisterProvider(customProviderId);
  }

  // 3b. tts.generateAllVoices (ElevenLabs path): --force re-render of shot_02 succeeds while cross-shot duplicate fails
  const audioDir = path.join(tmpRoot, 'md5_audio');
  const voicePayloads = {
    shot_01: Buffer.concat([Buffer.from('MP3_VOICE_01_'), Buffer.alloc(3000, 0x31)]),
    shot_02: Buffer.concat([Buffer.from('MP3_VOICE_02_'), Buffer.alloc(3000, 0x32)])
  };
  const ttsSb = {
    project: { id: 'ep_tts_md5', title: 'TTS MD5 Test' },
    voice: { provider: 'elevenlabs' },
    shots: [
      { id: 'shot_01', dialogue: 'First narration line for shot one.' },
      { id: 'shot_02', dialogue: 'Second narration line for shot two.' }
    ]
  };
  const fakeGenerateClip = async (_cdp, _text, destFile, _prof, seenHashes) => {
    const match = path.basename(destFile).match(/^voice_(.+)\.mp3$/);
    const shotKey = match ? match[1] : 'unknown';
    const buf = voicePayloads[shotKey];
    const hash = crypto.createHash('md5').update(buf).digest('hex');
    if (seenHashes && seenHashes.has(hash)) {
      throw new Error(`Voice Doubling detected: ${hash}`);
    }
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, buf);
    return { path: destFile, hash, historyId: `hist_${shotKey}` };
  };
  const fakeTtsOpts = {
    audioDir,
    getClientFn: async () => ({ close: () => {} }),
    generateClipFn: fakeGenerateClip,
    sleepFn: async () => {}
  };

  // Initial synthesis of both shots
  await tts.generateAllVoices(ttsSb, null, null, fakeTtsOpts);

  // Re-synthesize shot_02 with --force returning identical bytes -> MUST SUCCEED (no self-collision!)
  await tts.generateAllVoices(ttsSb, ['shot_02'], null, { ...fakeTtsOpts, force: true });

  // Cross-shot duplicate: shot_02 returning shot_01's audio bytes -> MUST REJECT with Voice Doubling!
  voicePayloads.shot_02 = voicePayloads.shot_01;
  await assert.rejects(
    () => tts.generateAllVoices(ttsSb, ['shot_02'], null, { ...fakeTtsOpts, force: true }),
    /Voice Doubling/i,
    'Cross-shot voice duplicate against untouched shot_01 must still fail closed'
  );

  // Two pending shots producing identical bytes in the same forced run -> MUST REJECT!
  await assert.rejects(
    () => tts.generateAllVoices(ttsSb, null, null, { ...fakeTtsOpts, force: true }),
    /Voice Doubling/i,
    'Two distinct pending TTS shots producing identical bytes must still fail closed'
  );

  console.log('  [PASS] F-04 MD5 deduplication self-collision fix verified for both providers and TTS.\n');
}

// ============================================================================
// TEST 4: F-07 ElevenLabs History Whitespace Normalization Regex Fix
// ============================================================================
function testTtsHistoryWhitespaceNormalization() {
  console.log('Test 4: F-07 ElevenLabs history whitespace normalization regex fix...');

  assert.strictEqual(
    tts.normalizeElevenLabsHistoryText('  Hello   world\n\tfrom   ElevenLabs!  '),
    'hello world from elevenlabs!',
    'Must collapse newlines, tabs, and repeated spaces into single spaces'
  );

  const historyItems = [
    { id: 'hist_prev', text: 'Opening scene\n\nwith   multiple   spaces in narration.' },
    { id: 'hist_new', text: 'Opening scene with multiple spaces in narration.' }
  ];

  // Multi-line/multi-space target prompt MUST match the normalized ElevenLabs history entry,
  // while skipping previousHistoryId!
  const matched = tts.matchElevenLabsHistoryItem(
    historyItems,
    'Opening   scene\n\twith    multiple spaces in narration.',
    'hist_prev'
  );
  assert.ok(matched, 'Multi-line/multi-space prompt must match normalized history item');
  assert.strictEqual(matched.id, 'hist_new', 'Must skip previousHistoryId and select the new history item');

  // Non-matching item returns null
  const noMatch = tts.matchElevenLabsHistoryItem(
    historyItems,
    'Completely different dialogue text.',
    'hist_prev'
  );
  assert.strictEqual(noMatch, null);

  console.log('  [PASS] F-07 ElevenLabs history text normalization & matching verified.\n');
}

(async () => {
  try {
    await testArchiveEpisodeScopedAndCleanAll();
    testBridgePowerShellInjectionProtection();
    await testMd5SelfCollisionFix();
    testTtsHistoryWhitespaceNormalization();
    console.log('=== ALL ARCHIVE & P0 HOTFIXES TESTS PASSED ===');
  } finally {
    cleanupTmpRoot();
  }
  process.exit(0);
})().catch((err) => {
  cleanupTmpRoot();
  console.error('\n[FAIL] Test suite failed:', err);
  process.exit(1);
});

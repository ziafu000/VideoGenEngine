'use strict';

/**
 * PR-7 Regression Test Suite:
 *   1. Subtitles parity (shot.voice.voice_delay_sec > shot.audio.voice_delay_sec, subtitles.* overrides, style selection & docs)
 *   2. stage_only respect in run & loop (distribution.mode: "stage_only" vs explicit --platform)
 *   3. init TTS default ("auto" for --lang en / --lang multi) & examples/channel_preset.example.json
 *   4. --max-paid-calls on thumb & character CLI + printHelp()
 *   5. Template validation (template_3d_previz_16x9.json, podcast_short_template.json) & skills/omni-video-prompts.md
 *   6. Standalone npx CWD workspace decoupling (doctor --json, init, run --stage-only, qc from isolated /tmp dir outside repo)
 *   7. Fast parallel discovery timing & open-media surfacing (providers, plan, AGENTS.md §0, --help)
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const subtitles = require('../engine/subtitles');
const initMod = require('../engine/init');
const planMod = require('../engine/plan');
const capabilities = require('../engine/capabilities');
const providers = require('../engine/providers');
const pipelineLoop = require('../engine/pipeline_loop');
const compositor = require('../engine/compositor');
const cdpMod = require('../engine/cdp');
const youtube = require('../engine/youtube');
const facebook = require('../engine/facebook');
const tiktok = require('../engine/tiktok_uploader');
const doctor = require('../engine/doctor');
const googleFlowProvider = require('../engine/providers/google_flow');
const validator = require('../engine/storyboard_validator');

const REPO_DIR = config.PACKAGE_DIR;
const VIDEOGEN_BIN = path.join(REPO_DIR, 'videogen');

console.log('=== RUNNING PR-7 UX POLISH, STANDALONE NPX CWD & PARALLEL DISCOVERY TEST SUITE ===\n');

function runCli(args, { cwd = REPO_DIR, env = {} } = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...env }
  });
}

function createSyntheticPng(outPath, color = '#1E3A5F') {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`,
    '-frames:v', '1',
    outPath
  ], { stdio: 'ignore' });
}

function createSyntheticMp4(outPath, color = 'steelblue') {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`,
    '-f', 'lavfi', '-i', 'sine=f=440:d=1',
    '-t', '1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    outPath
  ], { stdio: 'ignore' });
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-pr7-test-'));

  try {
    // =========================================================================
    // Test 1: Subtitles parity (voice_delay_sec, subtitles.* overrides, style & docs)
    // =========================================================================
    console.log('Test 1: Subtitles parity (voice_delay_sec, subtitles.* overrides, subtitles.style & docs)...');
    const subSb = {
      aspect_ratio: '16:9',
      subtitle_style: { dialogueFontSize: 30, dialogueMarginV: 40 },
      subtitles: {
        enabled: true,
        hardsub: true,
        style: 'dual_zone_cinema',
        dialogueFontSize: 42,
        protocolFontSize: 24,
        dialogueMarginV: 0,
        protocolMarginV: 18
      },
      shots: [
        {
          id: 'shot_01',
          voice: { text: 'First canonical line', voice_delay_sec: 1.2 },
          audio: { voice_delay_sec: 0.4 }
        },
        {
          id: 'shot_02',
          dialogue: 'Second legacy delay line',
          audio: { voice_delay_sec: 0.8 }
        },
        {
          id: 'shot_03',
          voice: { text: 'Third default delay line' }
        }
      ]
    };
    const subAss = path.join(tmpRoot, 'parity.ass');
    const subSrt = path.join(tmpRoot, 'parity.srt');
    subtitles.generateSubtitles(
      subSb,
      [
        { shotId: 'shot_01', duration: 4.0, audioDuration: 1.5 },
        { shotId: 'shot_02', duration: 4.0, audioDuration: 1.5 },
        { shotId: 'shot_03', duration: 4.0, audioDuration: 1.5 }
      ],
      subAss
    );

    const assOut = fs.readFileSync(subAss, 'utf8');
    const srtOut = fs.readFileSync(subSrt, 'utf8');

    // Verify canonical subtitles.* overrides win over legacy subtitle_style (including 0 margin)
    assert.ok(assOut.includes('Style: AnimeDialogue,Arial,42,'), `Expected dialogueFontSize=42 in ASS:\n${assOut}`);
    assert.ok(assOut.includes(',30,30,0,1'), `Expected dialogueMarginV=0 in ASS:\n${assOut}`);
    assert.ok(assOut.includes('Style: SystemProtocol,Consolas,24,'), `Expected protocolFontSize=24 in ASS:\n${assOut}`);
    assert.ok(assOut.includes(',30,30,18,1'), `Expected protocolMarginV=18 in ASS:\n${assOut}`);

    // Verify shot.voice.voice_delay_sec (1.2s) > shot.audio.voice_delay_sec (0.4s) in BOTH ASS & SRT
    assert.ok(assOut.includes('Dialogue: 0,0:00:01.20,0:00:03.00,AnimeDialogue,,0,0,0,,First canonical line'), `ASS shot_01 must honor shot.voice.voice_delay_sec=1.2:\n${assOut}`);
    assert.ok(srtOut.includes('00:00:01,200 --> 00:00:03,000\nFirst canonical line'), `SRT shot_01 must honor shot.voice.voice_delay_sec=1.2:\n${srtOut}`);

    // Shot 2 (start=4.0 + audio.voice_delay_sec=0.8 -> 4.8s)
    assert.ok(assOut.includes('Dialogue: 0,0:00:04.80,0:00:06.60,AnimeDialogue,,0,0,0,,Second legacy delay line'), `ASS shot_02 must honor shot.audio.voice_delay_sec=0.8:\n${assOut}`);
    assert.ok(srtOut.includes('00:00:04,800 --> 00:00:06,600\nSecond legacy delay line'), `SRT shot_02 must honor shot.audio.voice_delay_sec=0.8:\n${srtOut}`);

    // Shot 3 (start=8.0 + default 0.3 -> 8.3s)
    assert.ok(assOut.includes('Dialogue: 0,0:00:08.30,0:00:10.10,AnimeDialogue,,0,0,0,,Third default delay line'), `ASS shot_03 must default to 0.3s:\n${assOut}`);
    assert.ok(srtOut.includes('00:00:08,300 --> 00:00:10,100\nThird default delay line'), `SRT shot_03 must default to 0.3s:\n${srtOut}`);

    // Explicit subtitles.style overrides aspect ratio
    const forcedShortsAss = path.join(tmpRoot, 'forced_shorts.ass');
    subtitles.generateSubtitles(
      { aspect_ratio: '16:9', subtitles: { style: 'bouncy_neon', dialogueFontSize: 56, dialogueMarginV: 220 }, shots: [{ id: 's1', voice: { text: 'Bold yellow' } }] },
      [{ shotId: 's1', duration: 3.0, audioDuration: 1.5 }],
      forcedShortsAss
    );
    const forcedShortsText = fs.readFileSync(forcedShortsAss, 'utf8');
    assert.ok(forcedShortsText.includes('Style: ShortsYellow,Arial Black,56,') && forcedShortsText.includes(',30,30,220,1'), 'bouncy_neon style must select ShortsYellow with overrides');
    assert.ok(forcedShortsText.includes(',ShortsYellow,,0,0,0,,Bold yellow'));

    const forcedDualAss = path.join(tmpRoot, 'forced_dual.ass');
    subtitles.generateSubtitles(
      { aspect_ratio: '9:16', subtitles: { style: 'dual_zone_cinema' }, shots: [{ id: 's1', voice: { text: 'Dual on vertical' } }] },
      [{ shotId: 's1', duration: 3.0, audioDuration: 1.5 }],
      forcedDualAss
    );
    const forcedDualText = fs.readFileSync(forcedDualAss, 'utf8');
    assert.ok(forcedDualText.includes(',AnimeDialogue,,0,0,0,,Dual on vertical'), 'dual_zone_cinema style must override 9:16 default');

    const unknownAliasAss = path.join(tmpRoot, 'unknown_alias.ass');
    subtitles.generateSubtitles(
      { aspect_ratio: '16:9', subtitles: { style: 'shorts_yellow' }, shots: [{ id: 's1', voice: { text: 'Not an alias' } }] },
      [{ shotId: 's1', duration: 3.0, audioDuration: 1.5 }],
      unknownAliasAss
    );
    assert.ok(
      fs.readFileSync(unknownAliasAss, 'utf8').includes(',AnimeDialogue,,0,0,0,,Not an alias'),
      'Undocumented style aliases must fall back to aspect-ratio default'
    );
    console.log('  [PASS] Subtitles parity verified.\n');

    // =========================================================================
    // Test 2: stage_only respect in run & loop (programmatic + CLI)
    // =========================================================================
    console.log('Test 2: distribution.mode: "stage_only" respected in run & loop unless --platform overrides...');
    const synthVid = path.join(tmpRoot, 'stage_respect_master.mp4');
    createSyntheticMp4(synthVid, 'teal');

    const origAssemble = compositor.assembleStoryboard;
    const origYt = youtube.uploadVideo;
    const origFb = facebook.uploadReel;
    const origTt = tiktok.uploadSingleShortToTikTok;
    const origIso = cdpMod.assertCdpPublishIsolation;
    const origWinDl = config.WIN_DOWNLOADS_DIR;
    const manifestPath = path.join(config.OUTPUT_DIR, 'publication_manifest.json');
    const prevManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;

    let isoCalls = 0;
    let ytCalls = 0;
    let fbCalls = 0;
    let ttCalls = 0;
    const sbAutoStageId = `pr7_dist_stage_${process.pid}`;
    const sbExplicitPlatId = `pr7_dist_override_${process.pid}`;

    try {
      config.WIN_DOWNLOADS_DIR = null;
      cdpMod.assertCdpPublishIsolation = async () => { isoCalls++; return { ok: true }; };
      youtube.uploadVideo = async () => { ytCalls++; return { videoId: 'pr7_vid' }; };
      facebook.uploadReel = async () => { fbCalls++; return { confirmed: true }; };
      tiktok.uploadSingleShortToTikTok = async () => { ttCalls++; return { ok: true }; };
      compositor.assembleStoryboard = async (sb) => {
        const out = path.join(tmpRoot, `${sb.project_name}_master.mp4`);
        fs.copyFileSync(synthVid, out);
        return { outputVideoPath: out, duration: 1.0 };
      };

      // 2a. distribution.mode === 'stage_only' without CLI --stage-only or --platform -> stages locally, 0 CDP checks/uploads
      const stageSbObj = {
        version: '2.0',
        project_name: sbAutoStageId,
        mode: 'cinema_silent',
        tts: false,
        distribution: { mode: 'stage_only', targets: ['youtube', 'tiktok'] },
        youtube: { channel: 'pr7_ch', title: 'Auto Stage Title' },
        shots: [{ id: 'shot_01', duration_sec: 1, prompt: 'Clean. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
      };
      const autoStageRes = await pipelineLoop.runPipelineForStoryboard(stageSbObj, {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        explicitPlatform: false,
        targetPlatform: 'both',
        lockDir: path.join(tmpRoot, 'locks')
      });
      assert.strictEqual(autoStageRes.stageOnly, true, 'distribution.mode: stage_only must enable effectiveStageOnly');
      assert.strictEqual(autoStageRes.publicationSuccess, true);
      assert.strictEqual(isoCalls, 0, 'Must NOT call assertCdpPublishIsolation when distribution.mode is stage_only');
      assert.strictEqual(ytCalls, 0, 'Must NOT upload to YouTube when distribution.mode is stage_only');
      assert.strictEqual(fbCalls, 0, 'Must NOT upload to Facebook when distribution.mode is stage_only');
      assert.strictEqual(ttCalls, 0, 'Must NOT upload to TikTok when distribution.mode is stage_only');
      assert.ok(autoStageRes.staged && fs.existsSync(autoStageRes.staged.videoPath), 'Must produce staged video.mp4');

      // 2b. runLoop without --stage-only / --platform also honors distribution.mode: stage_only
      const loopStageRes = await pipelineLoop.runLoop([stageSbObj], {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        explicitPlatform: false,
        targetPlatform: 'both',
        lockDir: path.join(tmpRoot, 'locks'),
        env: { FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' }
      });
      assert.strictEqual(loopStageRes.success, true);
      assert.strictEqual(isoCalls, 0, 'runLoop must respect distribution.mode: stage_only');
      assert.strictEqual(ytCalls, 0);

      // 2c. Explicit --platform youtube overrides distribution.mode: stage_only -> runs live publish path
      const overrideSbObj = {
        ...stageSbObj,
        project_name: sbExplicitPlatId
      };
      const overrideRes = await pipelineLoop.runPipelineForStoryboard(overrideSbObj, {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        skipQc: true,
        explicitPlatform: true,
        targetPlatform: 'youtube',
        lockDir: path.join(tmpRoot, 'locks')
      });
      assert.strictEqual(overrideRes.stageOnly, false, 'Explicit --platform must override distribution.mode: stage_only');
      assert.strictEqual(isoCalls, 1, 'Explicit --platform must enforce assertCdpPublishIsolation');
      assert.strictEqual(ytCalls, 1, 'Explicit --platform youtube must invoke YouTube uploader');
      assert.strictEqual(fbCalls, 0);
    } finally {
      compositor.assembleStoryboard = origAssemble;
      youtube.uploadVideo = origYt;
      facebook.uploadReel = origFb;
      tiktok.uploadSingleShortToTikTok = origTt;
      cdpMod.assertCdpPublishIsolation = origIso;
      config.WIN_DOWNLOADS_DIR = origWinDl;
      if (prevManifest !== null) fs.writeFileSync(manifestPath, prevManifest, 'utf8');
      else if (fs.existsSync(manifestPath)) { try { fs.unlinkSync(manifestPath); } catch {} }
      for (const id of [sbAutoStageId, sbExplicitPlatId]) {
        try { fs.rmSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'pr7_ch', id), { recursive: true, force: true }); } catch {}
        try { fs.rmSync(path.join(config.RENDERS_DIR, id), { recursive: true, force: true }); } catch {}
        try { fs.rmSync(path.join(config.AUDIO_DIR, id), { recursive: true, force: true }); } catch {}
      }
      try { fs.rmdirSync(path.join(config.OUTPUT_DIR, 'ready_to_publish', 'pr7_ch')); } catch {}
    }

    // 2d. CLI run & loop without --stage-only on an offline storyboard declaring distribution.mode: stage_only
    //     Even with colliding CDP ports (which would fail assertCdpPublishIsolation if invoked), both must succeed and stage locally!
    const cliStageWs = path.join(tmpRoot, 'cli_stage_only_ws');
    fs.mkdirSync(cliStageWs, { recursive: true });
    const cliStageInit = runCli(['init', '--slug', 'auto_stage_ep', '--visual', 'offline', '--tts', 'none', '--aspect', '16:9', '--json'], { cwd: cliStageWs });
    assert.strictEqual(cliStageInit.status, 0, `init failed: ${cliStageInit.stderr}`);
    createSyntheticPng(path.join(cliStageWs, 'renders', 'auto_stage_ep', 'shot_01.png'), '#1E3A5F');
    createSyntheticPng(path.join(cliStageWs, 'renders', 'auto_stage_ep', 'shot_02.png'), '#8C4A1C');

    const collidingCdpEnv = {
      CDP_RENDER_PORT: '9223',
      CDP_PUBLISH_PORT: '9223',
      VIDEOGEN_SYNC_DOWNLOADS: '0'
    };
    const cliRunNoFlag = runCli(['run', 'storyboards/auto_stage_ep.json'], { cwd: cliStageWs, env: collidingCdpEnv });
    assert.strictEqual(cliRunNoFlag.status, 0, `CLI run without --stage-only must honor distribution.mode=stage_only:\nstdout=${cliRunNoFlag.stdout}\nstderr=${cliRunNoFlag.stderr}`);
    assert.ok(fs.existsSync(path.join(cliStageWs, 'output', 'ready_to_publish', 'default', 'auto_stage_ep', 'video.mp4')), 'CLI run must stage video.mp4 locally');

    const cliLoopNoFlag = runCli(['loop', 'storyboards/auto_stage_ep.json'], { cwd: cliStageWs, env: { ...collidingCdpEnv, FLOW_JITTER_MIN_MS: '0', FLOW_JITTER_MAX_MS: '0' } });
    assert.strictEqual(cliLoopNoFlag.status, 0, `CLI loop without --stage-only must honor distribution.mode=stage_only:\nstdout=${cliLoopNoFlag.stdout}\nstderr=${cliLoopNoFlag.stderr}`);
    console.log('  [PASS] distribution.mode: "stage_only" respected in run & loop (programmatic + CLI).\n');

    // =========================================================================
    // Test 3: init TTS default ("auto") & examples/channel_preset.example.json
    // =========================================================================
    console.log('Test 3: init TTS default ("auto" for en/multi) & channel_preset.example.json...');
    const enBuilt = initMod.buildStarterStoryboard({ slug: 'default_en', lang: 'en', visual: 'gemini' });
    assert.strictEqual(enBuilt.resolved.tts, 'auto', 'init --lang en without --tts must default to "auto"');
    assert.strictEqual(enBuilt.storyboard.voice.provider, 'auto');

    const multiBuilt = initMod.buildStarterStoryboard({ slug: 'default_multi', lang: 'multi', visual: 'open-media' });
    assert.strictEqual(multiBuilt.resolved.tts, 'auto', 'init --lang multi without --tts must default to "auto"');
    assert.strictEqual(multiBuilt.storyboard.voice.provider, 'auto');

    const viBuilt = initMod.buildStarterStoryboard({ slug: 'default_vi', lang: 'vi', visual: 'gemini' });
    assert.strictEqual(viBuilt.resolved.tts, 'vieneu', 'init --lang vi without --tts must default to "vieneu"');

    const offlineBuilt = initMod.buildStarterStoryboard({ slug: 'default_off', lang: 'en', visual: 'offline' });
    assert.strictEqual(offlineBuilt.resolved.tts, 'none', 'init --visual offline must default to "none"');

    const examplePreset = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'examples', 'channel_preset.example.json'), 'utf8'));
    assert.strictEqual(examplePreset.voice.provider, 'auto', 'examples/channel_preset.example.json voice.provider must be "auto"');
    console.log('  [PASS] init TTS defaults & channel_preset.example.json verified.\n');

    // =========================================================================
    // Test 4: --max-paid-calls on thumb & character + --help
    // =========================================================================
    console.log('Test 4: --max-paid-calls on thumb & character CLI + printHelp()...');
    const thumbBudgetRes = runCli([
      'thumb', 'A dramatic sunset over coastal cliffs',
      '--provider', 'gemini',
      '--count', '1',
      '--max-paid-calls', '0'
    ], {
      cwd: cliStageWs,
      env: { GEMINI_API_KEY: 'sample_dummy_key_not_called' }
    });
    assert.notStrictEqual(thumbBudgetRes.status, 0, 'thumb --provider gemini --max-paid-calls 0 must fail closed');
    assert.ok(!String(thumbBudgetRes.stderr).includes('Unknown flag'), `thumb must accept --max-paid-calls (stderr=${thumbBudgetRes.stderr})`);
    assert.ok(String(thumbBudgetRes.stderr).includes('Paid API call budget exceeded'), `Expected MAX_PAID_CALLS_EXCEEDED error on thumb, got:\n${thumbBudgetRes.stderr}`);

    // character CLI accepts --max-paid-calls (invalid negative value hits parseMaxPaidCalls, never Unknown flag)
    const charSbPath = path.join(tmpRoot, 'char_budget.json');
    fs.writeFileSync(charSbPath, JSON.stringify({
      version: '2.0',
      project_name: 'char_budget_test',
      characters: [{ name: 'Guide', portrait_prompt: 'Portrait of a studio guide' }],
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Guide stands in studio. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }), 'utf8');
    const charBadBudgetRes = runCli(['character', charSbPath, '--max-paid-calls', '-1'], { cwd: cliStageWs });
    assert.notStrictEqual(charBadBudgetRes.status, 0);
    assert.ok(!String(charBadBudgetRes.stderr).includes('Unknown flag'), `character must accept --max-paid-calls (stderr=${charBadBudgetRes.stderr})`);
    assert.ok(String(charBadBudgetRes.stderr).includes('Invalid --max-paid-calls'), `Expected parseMaxPaidCalls error on character, got:\n${charBadBudgetRes.stderr}`);

    // Programmatic createCharacterAssets enforces maxPaidCalls on paid character_sheet provider
    const mockPaidCharId = `mock-paid-char-${process.pid}`;
    let charApiCalled = false;
    providers.registerProvider({
      id: mockPaidCharId,
      name: 'Mock Paid Char Provider',
      isPaid: true,
      requiresBridge: false,
      capabilities: { image: true, character_sheet: true },
      createCharacterAssets: async () => { charApiCalled = true; return []; }
    });
    try {
      await assert.rejects(
        () => providers.createCharacterAssets(
          { characters: [{ name: 'Guide' }] },
          { provider: mockPaidCharId, maxPaidCalls: 0 }
        ),
        (err) => err && err.code === 'MAX_PAID_CALLS_EXCEEDED',
        'createCharacterAssets must fail closed with MAX_PAID_CALLS_EXCEEDED when maxPaidCalls is 0'
      );
      assert.strictEqual(charApiCalled, false, 'Must not call provider createCharacterAssets when paid budget is exhausted');
    } finally {
      providers.unregisterProvider(mockPaidCharId);
    }

    const helpRes = runCli(['--help']);
    assert.strictEqual(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('./videogen thumb') && helpRes.stdout.includes('[--max-paid-calls=<N>]'), '--help must document --max-paid-calls on thumb');
    assert.ok(helpRes.stdout.includes('./videogen character <storyboard.json> [--force] [--provider=<name>] [--image-model=<id>] [--max-paid-calls=<N>]'), '--help must document --max-paid-calls on character');
    assert.ok(helpRes.stdout.includes('open-media'), '--help must surface open-media');
    console.log('  [PASS] --max-paid-calls on thumb & character and --help verified.\n');

    // =========================================================================
    // Test 5: Template validation & skills/omni-video-prompts.md
    // =========================================================================
    console.log('Test 5: template_3d_previz_16x9.json, podcast_short_template.json & skills/omni-video-prompts.md...');
    const previzVal = runCli(['validate', 'examples/storyboards/template_3d_previz_16x9.json', '--allow-placeholders', '--json']);
    assert.strictEqual(previzVal.status, 0, `template_3d_previz_16x9.json must validate cleanly:\n${previzVal.stdout}`);
    const previzValJson = JSON.parse(previzVal.stdout);
    assert.strictEqual(previzValJson.ok, true);
    assert.strictEqual(previzValJson.errors.length, 0);

    const podVal = runCli(['validate', 'examples/storyboards/podcast_short_template.json', '--allow-placeholders', '--json']);
    assert.strictEqual(podVal.status, 1, 'podcast_short_template.json should report non-storyboard clip spec cleanly');
    const podValJson = JSON.parse(podVal.stdout);
    assert.strictEqual(podValJson.ok, false);
    assert.strictEqual(podValJson.code, 'PODCAST_SHORT_CLIP_SPEC');
    assert.strictEqual(podValJson.errors.length, 1);
    assert.ok(podValJson.errors[0].fix_hint.includes('./videogen podcast-short'), `Expected targeted podcast-short fix_hint, got: ${podValJson.errors[0].fix_hint}`);
    assert.ok(podValJson.next_step.includes('./videogen podcast-short'));

    const skillMd = fs.readFileSync(path.join(REPO_DIR, 'skills', 'omni-video-prompts.md'), 'utf8');
    const jsonFenceMatch = skillMd.match(/```json\s*([\s\S]*?)```/);
    assert.ok(jsonFenceMatch, 'skills/omni-video-prompts.md must contain a JSON storyboard example');
    const skillExample = JSON.parse(jsonFenceMatch[1]);
    assert.ok(Array.isArray(skillExample.shots) && skillExample.shots.length >= 1, 'Example must use canonical shots[]');
    assert.ok(skillExample.shots[0].id && typeof skillExample.shots[0].duration_sec === 'number' && skillExample.shots[0].voice && skillExample.shots[0].voice.text);
    const skillExPath = path.join(tmpRoot, 'skill_example.json');
    fs.writeFileSync(skillExPath, JSON.stringify(skillExample, null, 2), 'utf8');
    const skillValRes = runCli(['validate', skillExPath, '--allow-placeholders', '--json']);
    assert.strictEqual(skillValRes.status, 0, `skills/omni-video-prompts.md JSON example must pass validate:\n${skillValRes.stdout}`);
    const skillValJson = JSON.parse(skillValRes.stdout);
    assert.strictEqual(skillValJson.errors.length, 0);
    assert.strictEqual(skillValJson.warnings.length, 0, `Expected 0 warnings on skill example, got: ${JSON.stringify(skillValJson.warnings)}`);
    console.log('  [PASS] Templates & skills/omni-video-prompts.md verified.\n');

    // =========================================================================
    // Test 6: Standalone npx CWD workspace decoupling (outside git repo)
    // =========================================================================
    console.log('Test 6: Standalone npx CWD workspace decoupling from isolated /tmp dir...');
    const extWorkspace = path.join(tmpRoot, 'external_npx_workspace');
    fs.mkdirSync(extWorkspace, { recursive: true });
    const repoExtSb = path.join(REPO_DIR, 'storyboards', 'ext-demo.json');
    const repoHelloOut = path.join(REPO_DIR, 'output', 'hello_world_offline_Master.mp4');
    const hadRepoHelloOut = fs.existsSync(repoHelloOut);

    // 6a. doctor --json from isolated non-git temp dir exits 0 (DOCTOR_OK) and does not create workspace dirs
    const extDocRes = runCli(['doctor', '--json'], {
      cwd: extWorkspace,
      env: { VIDEOGEN_SYNC_DOWNLOADS: '0', LANG: 'vi_VN.UTF-8', LC_ALL: 'vi_VN.UTF-8', LANGUAGE: 'vi' }
    });
    assert.strictEqual(extDocRes.status, 0, `External doctor --json must exit 0:\nstdout=${extDocRes.stdout}\nstderr=${extDocRes.stderr}`);
    const extDocJson = JSON.parse(extDocRes.stdout);
    assert.strictEqual(extDocJson.ok, true);
    assert.strictEqual(extDocJson.code, 'DOCTOR_OK');
    assert.strictEqual(extDocJson.zero_leak.ok, true);
    assert.strictEqual(extDocJson.zero_leak.mode, 'workspace');
    assert.strictEqual(extDocJson.zero_leak.hook_active, false);
    assert.strictEqual(extDocJson.env_file.example_exists, true, 'External doctor must detect shipped PACKAGE_DIR/.env.example');
    assert.deepStrictEqual(fs.readdirSync(extWorkspace), [], 'Read-only doctor --json must NOT pollute external workspace with empty dirs');

    // 6b. init from external workspace writes storyboards/ext-demo.json and .env inside extWorkspace (NOT repo!)
    const extInitRes = runCli(['init', '--slug', 'ext-demo', '--lang', 'en', '--visual', 'open-media', '--json'], { cwd: extWorkspace });
    assert.strictEqual(extInitRes.status, 0, `External init failed:\nstdout=${extInitRes.stdout}\nstderr=${extInitRes.stderr}`);
    const extInitJson = JSON.parse(extInitRes.stdout);
    assert.strictEqual(extInitJson.ok, true);
    assert.strictEqual(extInitJson.env_created, true, 'External init must create .env from PACKAGE_DIR/.env.example');
    assert.strictEqual(extInitJson.config.tts, 'auto');
    assert.strictEqual(extInitJson.config.visual, 'open-media');
    assert.ok(fs.existsSync(path.join(extWorkspace, 'storyboards', 'ext-demo.json')), 'Storyboard must be created in external CWD');
    assert.ok(fs.existsSync(path.join(extWorkspace, '.env')), '.env must be created in external CWD');
    assert.strictEqual(fs.existsSync(repoExtSb), false, 'External init must NOT pollute repo storyboards/');

    // 6c. run examples/storyboards/hello_world_offline.json --stage-only + qc from external workspace
    createSyntheticPng(path.join(extWorkspace, 'renders', 'hello_world_offline', 'shot_01.png'), '#1E3A5F');
    createSyntheticPng(path.join(extWorkspace, 'renders', 'hello_world_offline', 'shot_02.png'), '#8C4A1C');
    const extRunRes = runCli(['run', 'examples/storyboards/hello_world_offline.json', '--stage-only'], {
      cwd: extWorkspace,
      env: { VIDEOGEN_SYNC_DOWNLOADS: '0' }
    });
    assert.strictEqual(extRunRes.status, 0, `External run hello_world_offline failed:\nstdout=${extRunRes.stdout}\nstderr=${extRunRes.stderr}`);
    const extMaster = path.join(extWorkspace, 'output', 'hello_world_offline_Master.mp4');
    const extStaged = path.join(extWorkspace, 'output', 'ready_to_publish', 'default', 'hello_world_offline', 'video.mp4');
    assert.ok(fs.existsSync(extMaster), 'External run must write master MP4 inside external workspace output/');
    assert.ok(fs.existsSync(extStaged), 'External run must stage ready_to_publish bundle inside external workspace output/');
    if (!hadRepoHelloOut) {
      assert.strictEqual(fs.existsSync(repoHelloOut), false, 'External run must NOT write master MP4 into repo output/');
    }

    const extQcRes = runCli(['qc', 'output/hello_world_offline_Master.mp4', '--storyboard', 'examples/storyboards/hello_world_offline.json', '--json'], {
      cwd: extWorkspace
    });
    assert.strictEqual(extQcRes.status, 0, `External qc failed:\nstdout=${extQcRes.stdout}\nstderr=${extQcRes.stderr}`);
    const extQcJson = JSON.parse(extQcRes.stdout);
    assert.strictEqual(extQcJson.passed, true);

    assert.strictEqual(
      config.resolveWorkspaceDir({ cwd: extWorkspace, packageDir: REPO_DIR }),
      extWorkspace
    );
    assert.strictEqual(
      config.resolveWorkspaceDir({ cwd: path.join(REPO_DIR, 'engine'), packageDir: REPO_DIR }),
      REPO_DIR
    );

    const extGitWs = path.join(tmpRoot, 'external_git_workspace');
    fs.mkdirSync(extGitWs, { recursive: true });
    execFileSync('git', ['init'], { cwd: extGitWs, stdio: 'ignore' });
    const extGitCleanReport = await doctor.collectDoctorReport({
      projectDir: extGitWs,
      silent: true,
      skipGpuProbe: true,
      probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
    });
    assert.strictEqual(extGitCleanReport.zero_leak.ok, true);
    assert.strictEqual(extGitCleanReport.zero_leak.mode, 'external_git');
    const extGitZeroLeakCheck = extGitCleanReport.checks.find(c => c.id === 'zero_leak');
    assert.ok(extGitZeroLeakCheck.message.includes('External git workspace mode'), `Expected external git message, got: ${extGitZeroLeakCheck.message}`);

    const origExecFileAsync = capabilities.execFileAsync;
    try {
      let capturedGitEnv = null;
      capabilities.execFileAsync = async (bin, args, opts) => {
        if (bin === 'git' && args[0] === 'rev-parse') {
          capturedGitEnv = opts && opts.env;
        }
        return origExecFileAsync(bin, args, opts);
      };
      const localeCheckRes = await doctor.runSecurityChecks(extWorkspace, { silent: true, returnDetails: true });
      assert.strictEqual(localeCheckRes.ok, true);
      assert.strictEqual(localeCheckRes.mode, 'workspace');
      assert.ok(capturedGitEnv && capturedGitEnv.LC_ALL === 'C' && capturedGitEnv.LANG === 'C' && capturedGitEnv.LANGUAGE === 'C', 'git rev-parse must force C locale');

      capabilities.execFileAsync = async (bin, args) => {
        if (bin === 'git' && args[0] === 'rev-parse') {
          return { error: Object.assign(new Error('dubious ownership'), { code: 128 }), status: 128, stdout: '', stderr: 'fatal: detected dubious ownership in repository' };
        }
        return origExecFileAsync(bin, args);
      };
      const dubiousRes = await doctor.runSecurityChecks(REPO_DIR, { silent: true, returnDetails: true });
      assert.strictEqual(dubiousRes.ok, false, 'runSecurityChecks must fail closed on dubious ownership in git checkout');

      capabilities.execFileAsync = async (bin, args) => {
        if (bin === 'git' && args[0] === 'rev-parse') {
          return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }), status: 1, stdout: '', stderr: '' };
        }
        return origExecFileAsync(bin, args);
      };
      const missingGitNonGitRes = await doctor.runSecurityChecks(extWorkspace, { silent: true, returnDetails: true });
      assert.strictEqual(missingGitNonGitRes.ok, true, 'runSecurityChecks must allow non-git workspace when git is not installed');
      assert.strictEqual(missingGitNonGitRes.mode, 'workspace');

      const missingGitRes = await doctor.runSecurityChecks(extGitWs, { silent: true, returnDetails: true });
      assert.strictEqual(missingGitRes.ok, false, 'runSecurityChecks must fail closed when git is missing in a .git directory');

      const extGitSubdir = path.join(extGitWs, 'nested', 'sub');
      fs.mkdirSync(extGitSubdir, { recursive: true });
      const missingGitSubdirRes = await doctor.runSecurityChecks(extGitSubdir, { silent: true, returnDetails: true });
      assert.strictEqual(missingGitSubdirRes.ok, false, 'runSecurityChecks must fail closed when git is missing inside a git repo subdirectory');

      const prevGitDir = process.env.GIT_DIR;
      try {
        process.env.GIT_DIR = path.join(extGitWs, '.git');
        const missingGitEnvRes = await doctor.runSecurityChecks(extWorkspace, { silent: true, returnDetails: true });
        assert.strictEqual(missingGitEnvRes.ok, false, 'runSecurityChecks must fail closed when git is missing and GIT_DIR is set');
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
      }

      capabilities.execFileAsync = async (bin, args) => {
        if (bin === 'git' && args[0] === 'rev-parse') {
          return { error: null, status: 0, stdout: 'true\n', stderr: '' };
        }
        if (bin === 'git' && args[0] === 'ls-files') {
          return { error: Object.assign(new Error('ls-files failed'), { code: 128 }), status: 128, stdout: '', stderr: 'fatal: index file corrupt' };
        }
        return origExecFileAsync(bin, args);
      };
      const lsFailRes = await doctor.runSecurityChecks(extGitWs, { silent: true, returnDetails: true });
      assert.strictEqual(lsFailRes.ok, false, 'runSecurityChecks must fail closed when git ls-files errors in external git repo');
      assert.strictEqual(lsFailRes.mode, 'external_git');
    } finally {
      capabilities.execFileAsync = origExecFileAsync;
    }

    console.log('  [PASS] Standalone npx CWD workspace decoupling & fail-closed security checks verified.\n');

    // =========================================================================
    // Test 7: Fast parallel discovery timing & open-media surfacing
    // =========================================================================
    console.log('Test 7: Fast parallel discovery & open-media surfacing...');
    const provNoKeys = await capabilities.buildProvidersReport({
      env: {},
      skipGpuProbe: true,
      skipPythonProbe: true,
      probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
    });
    assert.ok(
      provNoKeys.next_step.includes('--visual open-media'),
      `providers --json next_step without API keys must surface --visual open-media, got: ${provNoKeys.next_step}`
    );

    const planMissingGemini = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'plan_om_gem',
      mode: 'cinema_silent',
      tts: false,
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, { projectDir: REPO_DIR, env: {} });
    const gemReq = planMissingGemini.requirements.find(r => r.id === 'visual:gemini');
    assert.ok(gemReq && gemReq.fallback_suggestion.includes('--provider open-media'), `plan gemini fallback must include --provider open-media, got: ${gemReq && gemReq.fallback_suggestion}`);

    const planMissingGw = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'plan_om_gw',
      mode: 'cinema_silent',
      tts: false,
      visuals: { provider: 'gateway', model: 'openai/sora-2' },
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, { projectDir: REPO_DIR, env: {} });
    const gwReq = planMissingGw.requirements.find(r => r.id === 'visual:gateway');
    assert.ok(gwReq && gwReq.fallback_suggestion.includes('--provider open-media'), `plan gateway fallback must include --provider open-media, got: ${gwReq && gwReq.fallback_suggestion}`);

    const planBudgetOver = await planMod.planStoryboard({
      version: '2.0',
      project_name: 'plan_om_budget',
      mode: 'cinema_silent',
      tts: false,
      visuals: { provider: 'gemini', model: 'gemini-omni-1.2-flash' },
      shots: [{ id: 'shot_01', duration_sec: 4, prompt: 'Test. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.' }]
    }, { projectDir: REPO_DIR, env: { GEMINI_API_KEY: 'sample_key' }, maxPaidCalls: 0 });
    const budgetReq = planBudgetOver.requirements.find(r => r.id === 'budget:max_paid_calls');
    assert.ok(budgetReq && budgetReq.fallback_suggestion.includes('--provider open-media'), `plan budget_exceeded fallback must include --provider open-media, got: ${budgetReq && budgetReq.fallback_suggestion}`);

    let fetchCalledOnMock = false;
    const mockedCdpProbe = await capabilities.discoverRenderCdp({
      env: {},
      includePages: true,
      probeCdpFn: async (url) => ({ online: false, browser: null, status: 'cdp_offline', url }),
      fetchFn: async () => { fetchCalledOnMock = true; throw new Error('must not call fetchFn when probeCdpFn is provided'); }
    });
    assert.strictEqual(fetchCalledOnMock, false, 'discoverRenderCdp must short-circuit via probeCdpFn without network I/O');
    assert.strictEqual(mockedCdpProbe.online, false);
    assert.strictEqual(mockedCdpProbe.httpStatus, 0);

    const list500Probe = await capabilities.discoverRenderCdp({
      env: { CDP_RENDER_PORT: '9223' },
      includePages: true,
      fetchFn: async (url) => {
        if (url.endsWith('/json/version')) {
          return { ok: true, status: 200, json: async () => ({ Browser: 'Chrome/130' }) };
        }
        return { ok: false, status: 500, json: async () => ({}) };
      }
    });
    assert.strictEqual(list500Probe.online, false);
    assert.strictEqual(list500Probe.httpStatus, 500, 'discoverRenderCdp must report failing /json/list status (500), not 200');
    const flow500Health = await googleFlowProvider.healthCheck({ renderCdpProbe: list500Probe });
    assert.strictEqual(flow500Health.status, 'bridge_error');
    assert.ok(flow500Health.detail.includes('HTTP 500') && !flow500Health.detail.includes('HTTP 200'), `Unexpected health detail: ${flow500Health.detail}`);

    const listTimeoutProbe = await capabilities.discoverRenderCdp({
      env: { CDP_RENDER_PORT: '9223' },
      includePages: true,
      fetchFn: async (url) => {
        if (url.endsWith('/json/version')) {
          return { ok: true, status: 200, json: async () => ({ Browser: 'Chrome/130' }) };
        }
        throw new Error('timeout');
      }
    });
    assert.strictEqual(listTimeoutProbe.online, false);
    assert.strictEqual(listTimeoutProbe.httpStatus, 0, 'discoverRenderCdp must report 0 on /json/list timeout, not 200');
    const flowTimeoutHealth = await googleFlowProvider.healthCheck({ renderCdpProbe: listTimeoutProbe });
    assert.strictEqual(flowTimeoutHealth.status, 'cdp_offline');

    const nonJsonServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('plain text service');
    });
    await new Promise((resolve) => nonJsonServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = nonJsonServer.address().port;
      const nonJsonProbe = await capabilities.probeJsonEndpoint(`http://127.0.0.1:${port}/json/version`, { timeoutMs: 1500 });
      assert.strictEqual(nonJsonProbe.ok, false);
      assert.strictEqual(nonJsonProbe.status, 0, 'probeJsonEndpoint must return status 0 on HTTP 200 non-JSON body');
      const nonJsonCdp = await capabilities.discoverRenderCdp({
        env: { CDP_RENDER_HOST: '127.0.0.1', CDP_RENDER_PORT: String(port) },
        includePages: true,
        timeoutMs: 1500
      });
      assert.strictEqual(nonJsonCdp.online, false);
      assert.strictEqual(nonJsonCdp.httpStatus, 0, 'discoverRenderCdp must not report HTTP 200 for non-JSON 200 service');
    } finally {
      await new Promise((resolve) => nonJsonServer.close(resolve));
    }

    // Timing check: parallelized offline doctor --json + providers --json must finish rapidly (down from ~34s)
    const t0 = Date.now();
    const fastDoc = runCli(['doctor', '--json'], { cwd: REPO_DIR });
    const t1 = Date.now();
    const fastProv = runCli(['providers', '--json'], { cwd: REPO_DIR });
    const t2 = Date.now();
    assert.strictEqual(fastDoc.status, 0);
    assert.strictEqual(fastProv.status, 0);
    const doctorMs = t1 - t0;
    const providersMs = t2 - t1;
    const totalMs = t2 - t0;
    assert.ok(totalMs < 10000, `Parallelized doctor (${doctorMs}ms) + providers (${providersMs}ms) = ${totalMs}ms must stay well under 10s`);
    console.log(`  [PASS] Fast parallel discovery verified (doctor=${doctorMs}ms, providers=${providersMs}ms, total=${totalMs}ms) & open-media surfaced.\n`);

    console.log('=== ALL PR-7 TESTS PASSED ===\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});

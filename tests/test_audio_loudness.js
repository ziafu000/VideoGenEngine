const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../engine/config');
const compositor = require('../engine/compositor');

console.log('=== RUNNING AUDIO LOUDNESS NORMALIZATION & TELEMETRY TEST SUITE ===\n');

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-audio-loudness-test-'));

  try {
    // Test 1: resolveLoudnessConfig defaults, opt-in enable, and safe FFmpeg bounds clamping
    console.log('Test 1: resolveLoudnessConfig defaults, opt-in & bounds clamping...');
    const defCfg = compositor.resolveLoudnessConfig({});
    assert.deepStrictEqual(defCfg, {
      enabled: false,
      target_lufs: -14,
      true_peak_dbtp: -1.5,
      lra: 11
    });

    const boolTrue = compositor.resolveLoudnessConfig({ audio_mix: { normalize: true } });
    assert.strictEqual(boolTrue.enabled, true);
    assert.strictEqual(boolTrue.target_lufs, -14);
    assert.strictEqual(boolTrue.true_peak_dbtp, -1.5);
    assert.strictEqual(boolTrue.lra, 11);

    const boolFalse = compositor.resolveLoudnessConfig({ audio_mix: { normalize: false } });
    assert.strictEqual(boolFalse.enabled, false);

    const customObj = compositor.resolveLoudnessConfig({
      audio_mix: {
        normalize: {
          target_lufs: -16,
          true_peak_dbtp: -1.0,
          lra: 7
        }
      }
    });
    assert.strictEqual(customObj.enabled, true, 'Object without explicit enabled defaults to enabled=true');
    assert.strictEqual(customObj.target_lufs, -16);
    assert.strictEqual(customObj.true_peak_dbtp, -1.0);
    assert.strictEqual(customObj.lra, 7);

    const clamped = compositor.resolveLoudnessConfig({
      audio_mix: {
        normalize: {
          enabled: true,
          target_lufs: -999,
          true_peak_dbtp: 12,
          lra: 200
        }
      }
    });
    assert.strictEqual(clamped.target_lufs, -70, 'I must clamp to [-70, -5]');
    assert.strictEqual(clamped.true_peak_dbtp, 0, 'TP must clamp to [-9, 0]');
    assert.strictEqual(clamped.lra, 50, 'LRA must clamp to [1, 50]');

    const clampedOtherSide = compositor.resolveLoudnessConfig({
      audio_mix: {
        normalize: {
          enabled: true,
          target_lufs: 5,
          true_peak_dbtp: -50,
          lra: 0
        }
      }
    });
    assert.strictEqual(clampedOtherSide.target_lufs, -5);
    assert.strictEqual(clampedOtherSide.true_peak_dbtp, -9);
    assert.strictEqual(clampedOtherSide.lra, 1);

    // Top-level sb.normalize alias and I/TP/LRA shorthands are not supported (canonical audio_mix.normalize only)
    assert.strictEqual(compositor.resolveLoudnessConfig({ normalize: true }).enabled, false);
    const ignoredShorthands = compositor.resolveLoudnessConfig({
      audio_mix: { normalize: { enabled: true, I: -20, TP: -3, LRA: 5 } }
    });
    assert.strictEqual(ignoredShorthands.target_lufs, -14);
    assert.strictEqual(ignoredShorthands.true_peak_dbtp, -1.5);
    assert.strictEqual(ignoredShorthands.lra, 11);

    // null, empty/whitespace strings, and booleans must use defaults rather than coercing to 0/1
    const nullAndEmpty = compositor.resolveLoudnessConfig({
      audio_mix: {
        normalize: {
          enabled: true,
          target_lufs: null,
          true_peak_dbtp: '',
          lra: false
        }
      }
    });
    assert.strictEqual(nullAndEmpty.target_lufs, -14);
    assert.strictEqual(nullAndEmpty.true_peak_dbtp, -1.5);
    assert.strictEqual(nullAndEmpty.lra, 11);
    console.log('  [PASS] resolveLoudnessConfig defaults, opt-in & safe clamping verified.\n');

    // Test 2: parseLoudnormJson deterministic parsing (valid, noisy stderr, -inf silence, invalid)
    console.log('Test 2: parseLoudnormJson deterministic parsing...');
    const sampleStderr = [
      'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from "in.mp4":',
      'Stream mapping: Stream #0:1 -> #0:0',
      '[Parsed_loudnorm_0 @ 0x55a1] {',
      '  "input_i" : "-23.45",',
      '  "input_tp" : "-6.12",',
      '  "input_lra" : "4.20",',
      '  "input_thresh" : "-33.90",',
      '  "output_i" : "-14.01",',
      '  "output_tp" : "-1.50",',
      '  "output_lra" : "3.90",',
      '  "output_thresh" : "-24.50",',
      '  "normalization_type" : "dynamic",',
      '  "target_offset" : "0.01"',
      '}'
    ].join('\n');
    const parsed = compositor.parseLoudnormJson(sampleStderr);
    assert.deepStrictEqual(parsed, {
      input_i: -23.45,
      input_tp: -6.12,
      input_lra: 4.2,
      input_thresh: -33.9,
      target_offset: 0.01
    });

    const silentStderr = '[Parsed_loudnorm_0 @ 0x1] {\n  "input_i" : "-inf",\n  "input_tp" : "-inf",\n  "input_lra" : "0.00",\n  "input_thresh" : "-inf",\n  "target_offset" : "inf"\n}';
    const parsedSilent = compositor.parseLoudnormJson(silentStderr);
    assert.strictEqual(parsedSilent.input_i, null);
    assert.strictEqual(parsedSilent.input_tp, null);
    assert.strictEqual(parsedSilent.input_lra, 0);
    assert.strictEqual(compositor.parseLoudnormJson('no json here'), null);
    assert.strictEqual(compositor.parseLoudnormJson(''), null);
    console.log('  [PASS] parseLoudnormJson verified.\n');

    // Test 3: buildLoudnormPass1Args & buildLoudnormPass2Args construction
    console.log('Test 3: 2-pass FFmpeg loudnorm argument builders...');
    const p1Args = compositor.buildLoudnormPass1Args('/tmp/test.mp4', { target_lufs: -14, true_peak_dbtp: -1.5, lra: 11 });
    assert.ok(p1Args.includes('-vn'), 'Pass 1 loudness measurement must disable video decoding via -vn');
    assert.ok(p1Args.includes('-f') && p1Args.includes('null') && p1Args[p1Args.length - 1] === '-');
    assert.ok(p1Args.some(a => a.includes('loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json')));

    const p2Args = compositor.buildLoudnormPass2Args(
      '/tmp/in.mp4',
      '/tmp/out.mp4',
      { integrated_lufs: -23.45, true_peak_dbtp: -6.12, lra: 4.2, threshold: -33.9, target_offset: 0.01 },
      { target_lufs: -14, true_peak_dbtp: -1.5, lra: 11 }
    );
    assert.ok(p2Args.includes('-c:v') && p2Args.includes('copy'), 'Pass 2 must stream-copy video');
    assert.ok(p2Args.includes('-c:a') && p2Args.includes('aac') && p2Args.includes('192k') && p2Args.includes('48000'));
    const afIdx = p2Args.indexOf('-af');
    assert.ok(
      afIdx !== -1 &&
      p2Args[afIdx + 1].includes('measured_I=-23.45:measured_TP=-6.12:measured_LRA=4.20:measured_thresh=-33.90:offset=0.01:linear=true'),
      'Pass 2 filter must include all measured 2-pass parameters and linear=true'
    );

    // Null measured values (e.g. from -inf) must throw instead of coercing null -> 0
    for (const badMeasured of [
      { integrated_lufs: -20, true_peak_dbtp: -3, lra: 4, threshold: null, target_offset: 0.1 },
      { integrated_lufs: -20, true_peak_dbtp: -3, lra: null, input_lra: null, threshold: -30, target_offset: 0.1 },
      { integrated_lufs: -20, true_peak_dbtp: -3, lra: 4, threshold: -30, target_offset: null }
    ]) {
      assert.throws(
        () => compositor.buildLoudnormPass2Args('/tmp/in.mp4', '/tmp/out.mp4', badMeasured),
        /must all be finite numbers/i
      );
    }

    // Partial -inf (finite input_i/input_tp but -inf input_thresh or input_lra or target_offset) must return ok:false and skip gracefully
    const dummyInput = path.join(tmpDir, 'partial_inf_input.mp4');
    const dummyOut = path.join(tmpDir, 'partial_inf_out.mp4');
    fs.writeFileSync(dummyInput, Buffer.from('DUMMY_MP4'));
    const partialInfStderr = '[Parsed_loudnorm_0 @ 0x1] {\n  "input_i" : "-20.50",\n  "input_tp" : "-4.10",\n  "input_lra" : "0.00",\n  "input_thresh" : "-inf",\n  "target_offset" : "0.50"\n}';
    const mockSpawnPartialInf = () => ({ status: 0, stdout: '', stderr: partialInfStderr, error: null });
    const partialMeasured = compositor.measureAudioLoudness(dummyInput, { spawnFn: mockSpawnPartialInf });
    assert.strictEqual(partialMeasured.ok, false, 'Partial -inf in input_thresh must not return ok:true');
    assert.strictEqual(partialMeasured.reason, 'silent_or_unmeasurable_audio');
    const partialNorm = compositor.applyLoudnessNormalization(dummyInput, dummyOut, { spawnFn: mockSpawnPartialInf });
    assert.strictEqual(partialNorm.skipped, true, 'Partial -inf must skip gracefully instead of throwing in Pass 2');
    assert.ok(fs.existsSync(dummyOut));
    console.log('  [PASS] 2-pass FFmpeg loudnorm argument arrays & partial -inf handling verified.\n');

    // Test 4: Real synthetic FFmpeg E2E loudness measurement & 2-pass normalization + silent-cinema opt-in hook
    console.log('Test 4: Real FFmpeg synthetic 2-pass loudness normalization & telemetry...');
    const quietMp4 = path.join(tmpDir, 'quiet_input.mp4');
    const normalizedMp4 = path.join(tmpDir, 'normalized_output.mp4');
    execFileSync('ffmpeg', [
      '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'color=c=#10141A:s=320x180:r=24:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:sample_rate=48000:d=2',
      '-af', 'volume=-18dB',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-shortest',
      config.toWinPath(quietMp4)
    ], { stdio: 'ignore' });

    const pre = compositor.measureAudioLoudness(quietMp4);
    assert.strictEqual(pre.ok, true, `Pre-measurement must succeed: ${pre.reason || ''}`);
    assert.ok(pre.integrated_lufs < -18, `Quiet input should measure below -18 LUFS, got ${pre.integrated_lufs}`);

    const normRes = compositor.applyLoudnessNormalization(quietMp4, normalizedMp4, {
      target_lufs: -14,
      true_peak_dbtp: -1.5,
      lra: 11
    });
    assert.strictEqual(normRes.ok, true);
    assert.strictEqual(normRes.skipped, false);
    assert.ok(fs.existsSync(normalizedMp4));
    assert.ok(
      Math.abs(normRes.after.integrated_lufs - (-14.0)) <= 1.0,
      `Normalized LUFS must be within +-1.0 LU of -14.0, got ${normRes.after.integrated_lufs}`
    );
    assert.ok(
      normRes.after.true_peak_dbtp <= -1.4,
      `Normalized true peak must be <= -1.4 dBTP (target -1.5), got ${normRes.after.true_peak_dbtp}`
    );

    // Silent audio track skips normalization gracefully without crashing
    const silentMp4 = path.join(tmpDir, 'silent_input.mp4');
    const silentOut = path.join(tmpDir, 'silent_output.mp4');
    execFileSync('ffmpeg', [
      '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=1',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      config.toWinPath(silentMp4)
    ], { stdio: 'ignore' });
    const silentRes = compositor.applyLoudnessNormalization(silentMp4, silentOut, { target_lufs: -14 });
    assert.strictEqual(silentRes.skipped, true, 'Pure silent track must skip gracefully');
    assert.ok(fs.existsSync(silentOut), 'Skipped normalization must still preserve output file');

    // Opt-in hook in compositeSilentCinema
    const cinemaOut = path.join(tmpDir, 'cinema_normalized.mp4');
    const cinemaRes = await compositor.compositeSilentCinema({
      videoFiles: [quietMp4],
      outputVideoPath: cinemaOut,
      width: 320,
      height: 180,
      fps: 24,
      xfadeDuration: 0,
      sfxVolume: 0.5,
      bgmVolume: 0,
      loudness: compositor.resolveLoudnessConfig({ audio_mix: { normalize: true } })
    });
    assert.ok(cinemaRes.loudness && cinemaRes.loudness.ok, 'compositeSilentCinema with loudness.enabled must return loudness telemetry');
    assert.ok(
      Math.abs(cinemaRes.loudness.after.integrated_lufs - (-14.0)) <= 1.0,
      `Silent cinema normalized output must hit ~-14 LUFS, got ${cinemaRes.loudness.after.integrated_lufs}`
    );

    // Opt-in hook in compositeVideo (voiced/standard mode)
    const voicedOut = path.join(tmpDir, 'voiced_normalized.mp4');
    const voicedRes = await compositor.compositeVideo({
      videoFiles: [quietMp4],
      audioFiles: [null],
      outputVideoPath: voicedOut,
      ambientVolume: 1.0,
      bgmVolume: 0,
      burnSubtitles: false,
      loudness: compositor.resolveLoudnessConfig({ audio_mix: { normalize: true } })
    });
    assert.ok(voicedRes.loudness && voicedRes.loudness.ok, 'compositeVideo with loudness.enabled must return loudness telemetry');
    assert.ok(
      Math.abs(voicedRes.loudness.after.integrated_lufs - (-14.0)) <= 1.0,
      `compositeVideo normalized output must hit ~-14 LUFS, got ${voicedRes.loudness.after.integrated_lufs}`
    );

    // pipeline_loop voiced mode must forward audio_mix.normalize into compositeVideo
    const pipelineLoop = require('../engine/pipeline_loop');
    const epId = `loudnorm_loop_test_${process.pid}`;
    const epRenderDir = path.join(config.RENDERS_DIR, epId);
    const fakeSbPath = path.join(tmpDir, `${epId}.json`);
    fs.mkdirSync(epRenderDir, { recursive: true });
    fs.copyFileSync(quietMp4, path.join(epRenderDir, 'shot_01.mp4'));
    fs.writeFileSync(fakeSbPath, JSON.stringify({
      project: { id: epId, title: 'Loudnorm Loop Test', aspect_ratio: '16:9' },
      hardsub: false,
      audio_mix: {
        bgm_volume: 0,
        normalize: { enabled: true, target_lufs: -16, true_peak_dbtp: -1.0, lra: 9 }
      },
      shots: [{ id: 'shot_01', duration_seconds: 2 }]
    }), 'utf8');

    const origCompositeVideo = compositor.compositeVideo;
    const origWinDownloads = config.WIN_DOWNLOADS_DIR;
    const rootMasterSub = path.join(config.RENDERS_DIR, 'master_subtitles.ass');
    const hadRootMasterSub = fs.existsSync(rootMasterSub);
    let capturedLoudnessOpt = null;
    try {
      config.WIN_DOWNLOADS_DIR = null;
      compositor.compositeVideo = async (opts) => {
        capturedLoudnessOpt = opts.loudness;
        fs.mkdirSync(path.dirname(opts.outputVideoPath), { recursive: true });
        fs.writeFileSync(opts.outputVideoPath, Buffer.from('FAKE_MASTER'));
        return { outputVideoPath: opts.outputVideoPath, duration: 2.0, sizeMB: '0.01', timelines: [] };
      };
      await pipelineLoop.runPipelineForStoryboard(fakeSbPath, {
        skipBridge: true,
        skipRender: true,
        skipVoice: true,
        noUpload: true
      });
    } finally {
      compositor.compositeVideo = origCompositeVideo;
      config.WIN_DOWNLOADS_DIR = origWinDownloads;
      try { fs.rmSync(epRenderDir, { recursive: true, force: true }); } catch {}
      if (!hadRootMasterSub) {
        try { if (fs.existsSync(rootMasterSub)) fs.unlinkSync(rootMasterSub); } catch {}
      }
      const fakeMaster = path.join(config.OUTPUT_DIR, `${epId}_master_1080p.mp4`);
      try { if (fs.existsSync(fakeMaster)) fs.unlinkSync(fakeMaster); } catch {}
    }
    assert.deepStrictEqual(capturedLoudnessOpt, {
      enabled: true,
      target_lufs: -16,
      true_peak_dbtp: -1.0,
      lra: 9
    }, 'pipeline_loop voiced mode must forward resolved audio_mix.normalize to compositeVideo');
    console.log('  [PASS] Real FFmpeg 2-pass loudness normalization, silent fallback, compositeSilentCinema, compositeVideo & pipeline_loop hook verified.\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('=== ALL AUDIO LOUDNESS NORMALIZATION TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] Audio loudness test suite failed:', err);
  process.exit(1);
});

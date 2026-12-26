'use strict';

/**
 * PR-5 Verification Suite: Keyless Open-Media Stock Provider (`open-media`)
 * - 100% offline using deterministic mocked `fetchFn` + synthetic FFmpeg MP4/PNG fixtures (zero live network calls).
 * - Verifies:
 *   1. Provider registration (`isPaid: false`, `requiresBridge: false`, `capabilities: { image: true, video: true }`)
 *   2. Strict fail-closed open-license allowlist (`classifyOpenLicense` + `OPEN_MEDIA_NO_LICENSED_MATCH`)
 *   3. NASA Image & Video Library, Wikimedia Commons (`User-Agent` header), and Internet Archive search + pinned IDs
 *   4. `auto` source order (`nasa` -> `wikimedia` -> `archive`) & prompt guardrail cleaning
 *   5. SSRF-safe HTTPS validation, redirect validation, DNS-rebinding guard, and `VIDEOGEN_OPEN_MEDIA_MAX_BYTES` cap
 *   6. Deterministic `<asset>.attribution.json` sidecar + cache-hit preservation + `engine/stage.js` `metadata.json` propagation
 *   7. Zero paid-call consumption under `--max-paid-calls 0`
 *   8. `schema_v2.json` & `storyboard_validator.js` support for `shots[].open_media_id`
 *   9. CLI integration: `./videogen providers --json`, `./videogen init --visual open-media --json`, `./videogen validate --json`, `./videogen plan --json`
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const config = require('../engine/config');
const providers = require('../engine/providers');
const openMedia = require('../engine/providers/open_media');
const helpers = require('../engine/providers/helpers');
const compositor = require('../engine/compositor');
const stage = require('../engine/stage');
const capabilities = require('../engine/capabilities');
const initMod = require('../engine/init');
const planMod = require('../engine/plan');
const validator = require('../engine/storyboard_validator');

const PROJECT_DIR = config.PROJECT_DIR;
const VIDEOGEN_BIN = path.join(PROJECT_DIR, 'videogen');

console.log('=== RUNNING PR-5 KEYLESS OPEN-MEDIA PROVIDER TEST SUITE ===\n');

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [VIDEOGEN_BIN, ...args], {
    cwd: PROJECT_DIR,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...envOverrides }
  });
}

function makeSyntheticMp4(outPath, { color = 'navy', freq = 440, duration = 2 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=24:d=${duration}`,
    '-f', 'lavfi', '-i', `sine=f=${freq}:d=${duration}`,
    '-vf', `drawbox=x=0:y=0:w=40:h=40:color=${color}@0.9:t=fill`,
    '-t', String(duration),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
  return fs.readFileSync(outPath);
}

function makeSyntheticMov(outPath, { width = 321, height = 181, color = 'crimson', freq = 330, duration = 1 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=24:d=${duration}`,
    '-f', 'lavfi', '-i', `sine=f=${freq}:d=${duration}`,
    '-vf', `drawbox=x=0:y=0:w=20:h=20:color=${color}@0.9:t=fill`,
    '-t', String(duration),
    '-c:v', 'mpeg4', '-q:v', '5',
    '-c:a', 'aac', '-shortest',
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
  return fs.readFileSync(outPath);
}

function makeSyntheticPng(outPath, color = '#1E3A5F') {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`,
    '-frames:v', '1',
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
  return fs.readFileSync(outPath);
}

function makeSyntheticJpg(outPath, color = '#4A2C7A') {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`,
    '-frames:v', '1',
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
  return fs.readFileSync(outPath);
}

function makeSyntheticWav(outPath, { freq = 440, duration = 4 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `sine=f=${freq}:d=${duration}`,
    '-t', String(duration),
    config.toWinPath(outPath)
  ], { stdio: 'ignore' });
  return outPath;
}

function mockJsonResponse(body, status = 200, headers = {}) {
  const map = new Map(Object.entries({ 'content-type': 'application/json', ...headers }).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const textBody = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    headers: { get: (k) => map.get(String(k).toLowerCase()) || null },
    text: async () => textBody,
    json: async () => body,
    arrayBuffer: async () => Buffer.from(textBody)
  };
}

function mockBinaryResponse(buf, status = 200, headers = {}) {
  const map = new Map(Object.entries({
    'content-length': String(buf.length),
    ...headers
  }).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    headers: { get: (k) => map.get(String(k).toLowerCase()) || null },
    text: async () => buf.toString('utf8'),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  };
}

function mockRedirectResponse(location, status = 302) {
  const map = new Map([['location', String(location)]]);
  return {
    ok: false,
    status,
    statusText: 'Found',
    headers: { get: (k) => map.get(String(k).toLowerCase()) || null },
    text: async () => '',
    arrayBuffer: async () => new ArrayBuffer(0)
  };
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pr5-open-media-'));

  try {
    // Generate synthetic media fixtures once
    const mp4Nasa = makeSyntheticMp4(path.join(tmpDir, 'fix_nasa.mp4'), { color: 'blue', freq: 440 });
    const mp4Archive = makeSyntheticMp4(path.join(tmpDir, 'fix_archive.mp4'), { color: 'green', freq: 520 });
    const movOddWiki = makeSyntheticMov(path.join(tmpDir, 'fix_wiki_odd.mov'), { width: 321, height: 181, color: 'crimson', freq: 330 });
    const pngNasa = makeSyntheticPng(path.join(tmpDir, 'fix_nasa.png'), '#1E3A5F');
    const jpgNasa = makeSyntheticJpg(path.join(tmpDir, 'fix_nasa.jpg'), '#4A2C7A');
    const pngWiki = makeSyntheticPng(path.join(tmpDir, 'fix_wiki.png'), '#8C4A1C');
    const pngArchive = makeSyntheticPng(path.join(tmpDir, 'fix_archive.png'), '#2E6F40');

    // =========================================================================
    // Test 1: Zero runtime deps & Unified Provider Registry registration
    // =========================================================================
    console.log('Test 1: Provider registration, capabilities & 0 runtime npm deps...');
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
    assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, 'package.json must have 0 runtime deps');

    const reg = providers.getProvider('open-media');
    assert.ok(reg, 'open-media must be registered in engine/providers/index.js');
    assert.strictEqual(reg.id, 'open-media');
    assert.strictEqual(reg.isPaid, false);
    assert.strictEqual(reg.requiresBridge, false);
    assert.deepStrictEqual(reg.bridgeTabs, []);
    assert.strictEqual(reg.capabilities.image, true);
    assert.strictEqual(reg.capabilities.video, true);
    assert.strictEqual(reg.capabilities.video_ingredients, false);
    assert.strictEqual(reg.capabilities.character_sheet, false);
    assert.strictEqual(reg.capabilities.llm, false);
    assert.strictEqual(providers.isPaidProvider('open-media'), false);
    assert.strictEqual(providers.isPaidProvider(reg), false);

    // Capability checks reject unsupported modalities fail-fast
    assert.throws(() => providers.validateCapabilities(reg, { llm: true }, 'test'), /Capability Error/);
    assert.throws(() => providers.validateCapabilities(reg, { character_sheet: true }, 'test'), /Capability Error/);
    assert.throws(() => providers.validateCapabilities(reg, { video_ingredients: true }, 'test'), /Capability Error/);

    // 5-level resolver supports open-media default model ('auto') for both video & image, and qualified refs
    const tVid = providers.resolveGenerationTarget({}, { visuals: { provider: 'open-media' } }, {}, {});
    assert.strictEqual(tVid.provider, 'open-media');
    assert.strictEqual(tVid.modality, 'video');
    assert.strictEqual(tVid.model, 'auto');

    const tImg = providers.resolveGenerationTarget({ type: 'image' }, { visuals: { provider: 'open-media' } }, {}, {});
    assert.strictEqual(tImg.provider, 'open-media');
    assert.strictEqual(tImg.modality, 'image');
    assert.strictEqual(tImg.model, 'auto');

    const tQualified = providers.resolveGenerationTarget({}, {}, { model: 'open-media/wikimedia:File:Apollo_11.jpg', modality: 'image' }, {});
    assert.strictEqual(tQualified.provider, 'open-media');
    assert.strictEqual(tQualified.model, 'wikimedia:File:Apollo_11.jpg');
    console.log('  [PASS] Registration, capabilities & target resolution verified.\n');

    // =========================================================================
    // Test 2: Strict fail-closed license allowlist (`classifyOpenLicense`)
    // =========================================================================
    console.log('Test 2: Strict fail-closed open-license classification...');
    const acceptedCases = [
      ['PD', null, 'Public Domain'],
      ['Public domain', 'wikimedia', 'Public Domain'],
      ['US Government', 'wikimedia', 'Public Domain'],
      ['PD-USGov-NASA', 'wikimedia', 'NASA Public Domain'],
      ['NASA Public Domain', 'nasa', 'NASA Public Domain'],
      ['NASA', 'nasa', 'NASA Public Domain'],
      ['No known copyright restrictions', 'archive', 'Public Domain'],
      ['https://creativecommons.org/publicdomain/mark/1.0/', 'archive', 'Public Domain'],
      ['PDM-1.0', 'archive', 'Public Domain'],
      ['CC0', 'wikimedia', 'CC0 1.0'],
      ['CC0 1.0', 'wikimedia', 'CC0 1.0'],
      ['CC0-1.0', 'wikimedia', 'CC0 1.0'],
      ['https://creativecommons.org/publicdomain/zero/1.0/', 'archive', 'CC0 1.0'],
      ['CC BY 2.0', 'wikimedia', 'CC BY 2.0'],
      ['CC BY 3.0', 'wikimedia', 'CC BY 3.0'],
      ['CC BY 4.0', 'wikimedia', 'CC BY 4.0'],
      ['CC-BY-1.0', 'wikimedia', 'CC BY 1.0'],
      ['cc-by-2.0', 'wikimedia', 'CC BY 2.0'],
      ['cc-by-2.5', 'wikimedia', 'CC BY 2.5'],
      ['cc-by-3.0', 'wikimedia', 'CC BY 3.0'],
      ['CC-BY-4.0', 'wikimedia', 'CC BY 4.0'],
      ['https://creativecommons.org/licenses/by/4.0/', 'archive', 'CC BY 4.0']
    ];
    for (const [raw, src, expectedNorm] of acceptedCases) {
      const res = openMedia.classifyOpenLicense(raw, src);
      assert.strictEqual(res.allowed, true, `Expected license "${raw}" to be allowed, got ${JSON.stringify(res)}`);
      assert.strictEqual(res.normalized, expectedNorm, `Expected normalized "${expectedNorm}" for "${raw}", got "${res.normalized}"`);
    }

    const rejectedCases = [
      ['', null, 'missing_license'],
      [null, 'nasa', 'missing_license'],
      [undefined, 'wikimedia', 'missing_license'],
      ['Unknown', 'wikimedia', 'restricted_license'],
      ['CC BY-NC 4.0', 'wikimedia', 'non_commercial'],
      ['CC BY-NC-SA 4.0', 'wikimedia', 'non_commercial'],
      ['CC BY-NC-ND 4.0', 'wikimedia', 'non_commercial'],
      ['https://creativecommons.org/licenses/by-nc/4.0/', 'archive', 'non_commercial'],
      ['CC BY-ND 4.0', 'wikimedia', 'no_derivatives'],
      ['https://creativecommons.org/licenses/by-nd/4.0/', 'archive', 'no_derivatives'],
      ['CC BY-SA 2.0', 'wikimedia', 'share_alike'],
      ['CC BY-SA 3.0', 'wikimedia', 'share_alike'],
      ['CC BY-SA 4.0', 'wikimedia', 'share_alike'],
      ['CC-BY-SA', 'wikimedia', 'share_alike'],
      ['CC-BY-SA-4.0', 'wikimedia', 'share_alike'],
      ['Creative Commons Attribution-ShareAlike 4.0', 'wikimedia', 'share_alike'],
      ['https://creativecommons.org/licenses/by-sa/4.0/', 'archive', 'share_alike'],
      ['Fair use', 'wikimedia', 'restricted_license'],
      ['All rights reserved', 'archive', 'restricted_license'],
      ['Copyrighted free use', 'wikimedia', 'restricted_license'],
      ['Editorial use only', 'wikimedia', 'restricted_license'],
      ['Not in the public domain', 'wikimedia', 'restricted_license'],
      ['This file is not public domain', 'archive', 'restricted_license'],
      ['May not be in the public domain', 'wikimedia', 'restricted_license'],
      ['Outside the public domain', 'wikimedia', 'restricted_license'],
      ['© 2024 Example Corp. Not a US Government work.', 'wikimedia', 'restricted_license'],
      ['(c) 2024 Example Corp. Public domain', 'archive', 'restricted_license'],
      ['&copy; 2024 Example Corp', 'wikimedia', 'restricted_license'],
      ['Not PD', 'wikimedia', 'restricted_license'],
      ['PD status pending', 'wikimedia', 'restricted_license'],
      ['Public domain status pending', 'archive', 'restricted_license'],
      ['Not CC BY 4.0', 'wikimedia', 'restricted_license'],
      ['Not CC-BY-4.0', 'wikimedia', 'restricted_license'],
      ['Not NASA Public Domain', 'nasa', 'restricted_license'],
      ['File is PD', 'wikimedia', 'unverified_license'],
      ['US Government contractor agreement', 'wikimedia', 'unverified_license'],
      ['Proprietary custom license', 'archive', 'unverified_license']
    ];
    for (const [raw, src, expectedReason] of rejectedCases) {
      const res = openMedia.classifyOpenLicense(raw, src);
      assert.strictEqual(res.allowed, false, `Expected license "${raw}" to be REJECTED, got ${JSON.stringify(res)}`);
      assert.strictEqual(res.normalized, null);
      assert.strictEqual(res.reason, expectedReason, `Expected reason "${expectedReason}" for "${raw}", got "${res.reason}"`);
    }
    console.log('  [PASS] All accepted and rejected license cases verified fail-closed.\n');

    // =========================================================================
    // Test 3: Prompt boilerplate cleaning & selector parsing
    // =========================================================================
    console.log('Test 3: Prompt query cleaning & selector/pin parsing...');
    const cleaned = openMedia.cleanSearchQuery(
      'Widescreen 16:9 framing: [0.0s - 3.0s]: Earth rising over lunar horizon. [3.0s - 6.0s]: Stars glowing. AUDIO: SFX ONLY. STRICTLY NO VOICE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT.'
    );
    assert.ok(cleaned.includes('Earth rising over lunar horizon'), `Cleaned query lost subject: "${cleaned}"`);
    assert.ok(!/AUDIO|SFX|CLEAN FOOTAGE|NO VOICE|16:9|0\.0s/i.test(cleaned), `Cleaned query still has boilerplate: "${cleaned}"`);

    assert.deepStrictEqual(openMedia.parseOpenMediaSelector({ model: 'auto' }).sources, ['nasa', 'wikimedia', 'archive']);
    assert.deepStrictEqual(openMedia.parseOpenMediaSelector({ model: 'nasa' }).sources, ['nasa']);
    const pinFromShot = openMedia.parseOpenMediaSelector({ shot: { open_media_id: 'wikimedia:File:Apollo_11.jpg' }, model: 'auto' });
    assert.strictEqual(pinFromShot.mode, 'pinned');
    assert.strictEqual(pinFromShot.pinnedSource, 'wikimedia');
    assert.strictEqual(pinFromShot.pinnedId, 'File:Apollo_11.jpg');

    assert.throws(
      () => openMedia.parseOpenMediaSelector({ shot: { open_media_id: 'nasa:../escape' } }),
      (err) => err && err.code === 'PROVIDER_INVALID_INPUT'
    );
    assert.throws(
      () => openMedia.parseOpenMediaSelector({ model: 'shutterstock' }),
      (err) => err && err.code === 'PROVIDER_CONFIG_ERROR'
    );
    console.log('  [PASS] Prompt cleaning & selector parsing verified.\n');

    // =========================================================================
    // Test 4: NASA, Wikimedia Commons & Internet Archive search + pinned IDs
    // =========================================================================
    console.log('Test 4: NASA, Wikimedia Commons & Internet Archive search + pinned resolution...');
    const seenUserAgents = [];
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (init && init.headers && init.headers['User-Agent']) {
        seenUserAgents.push({ url: u, ua: init.headers['User-Agent'] });
      }

      // NASA search & pinned
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        if (u.includes('nasa_id=PIA12345') || u.includes('media_type=video')) {
          return mockJsonResponse({
            collection: {
              items: [{
                href: 'https://images-api.nasa.gov/asset/PIA12345',
                data: [{
                  nasa_id: 'PIA12345',
                  media_type: 'video',
                  title: 'Earthrise Orbit View',
                  center: 'JPL'
                }]
              }]
            }
          });
        }
        if (u.includes('nasa_id=IMG999') || u.includes('media_type=image')) {
          return mockJsonResponse({
            collection: {
              items: [{
                href: 'https://images-api.nasa.gov/asset/IMG999',
                data: [{
                  nasa_id: 'IMG999',
                  media_type: 'image',
                  title: 'Saturn Rings Wide',
                  photographer: 'NASA/JPL-Caltech'
                }]
              }]
            }
          });
        }
      }
      if (u === 'https://images-api.nasa.gov/asset/PIA12345') {
        return mockJsonResponse({
          collection: {
            items: [
              { href: 'https://images-assets.nasa.gov/video/PIA12345/PIA12345~orig.mp4' },
              { href: 'https://images-assets.nasa.gov/video/PIA12345/PIA12345~thumb.jpg' }
            ]
          }
        });
      }
      if (u === 'https://images-api.nasa.gov/asset/IMG999') {
        return mockJsonResponse({
          collection: {
            items: [{ href: 'https://images-assets.nasa.gov/image/IMG999/IMG999~large.png' }]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/video/PIA12345/PIA12345~orig.mp4') {
        return mockBinaryResponse(mp4Nasa);
      }
      if (u === 'https://images-assets.nasa.gov/image/IMG999/IMG999~large.png') {
        return mockBinaryResponse(pngNasa);
      }

      // Wikimedia Commons: returns 1 NC candidate (must skip!) and 1 CC BY 4.0 candidate (must accept!)
      if (u.startsWith('https://commons.wikimedia.org/w/api.php')) {
        if (u.includes('File%3AApollo_11_Bootprint.png')) {
          return mockJsonResponse({
            query: {
              pages: [{
                title: 'File:Apollo_11_Bootprint.png',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Apollo_11_Bootprint.png',
                  descriptionurl: 'https://commons.wikimedia.org/wiki/File:Apollo_11_Bootprint.png',
                  mime: 'image/png',
                  extmetadata: {
                    LicenseShortName: { value: 'Public domain' },
                    Artist: { value: '<a href="#">Buzz Aldrin / NASA</a>' },
                    ObjectName: { value: 'Apollo 11 Bootprint' }
                  }
                }]
              }]
            }
          });
        }
        return mockJsonResponse({
          query: {
            pages: [
              {
                title: 'File:NonCommercial_Skip.png',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/wikipedia/commons/1/11/NonCommercial_Skip.png',
                  descriptionurl: 'https://commons.wikimedia.org/wiki/File:NonCommercial_Skip.png',
                  mime: 'image/png',
                  extmetadata: {
                    LicenseShortName: { value: 'CC BY-NC 4.0' },
                    LicenseUrl: { value: 'https://creativecommons.org/licenses/by-nc/4.0/' },
                    Artist: { value: 'Restricted Author' }
                  }
                }]
              },
              {
                title: 'File:Mountain_Sunrise.png',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/wikipedia/commons/2/22/Mountain_Sunrise.png',
                  descriptionurl: 'https://commons.wikimedia.org/wiki/File:Mountain_Sunrise.png',
                  mime: 'image/png',
                  extmetadata: {
                    LicenseShortName: { value: 'CC BY 4.0' },
                    LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' },
                    Artist: { value: '<span>Jane Photographer</span>' },
                    ObjectName: { value: 'Mountain Sunrise' }
                  }
                }]
              }
            ]
          }
        });
      }
      if (u.startsWith('https://upload.wikimedia.org/')) {
        return mockBinaryResponse(pngWiki);
      }

      // Internet Archive
      if (u.startsWith('https://archive.org/advancedsearch.php')) {
        return mockJsonResponse({
          response: {
            docs: [
              {
                identifier: 'restricted_nc_clip',
                title: 'Restricted Clip',
                licenseurl: 'https://creativecommons.org/licenses/by-nc-nd/4.0/'
              },
              {
                identifier: 'apollo11_launch_pd',
                title: 'Apollo 11 Launch Archive',
                creator: 'NASA Archive',
                licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/'
              }
            ]
          }
        });
      }
      if (u === 'https://archive.org/metadata/apollo11_launch_pd') {
        return mockJsonResponse({
          metadata: {
            identifier: 'apollo11_launch_pd',
            title: 'Apollo 11 Launch Archive',
            creator: 'NASA Archive',
            licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/'
          },
          files: [
            { name: '__ia_thumb.jpg', format: 'Item Tile' },
            { name: 'apollo11_launch.mp4', format: 'h.264' },
            { name: 'apollo11_still.png', format: 'PNG' }
          ]
        });
      }
      if (u === 'https://archive.org/download/apollo11_launch_pd/apollo11_launch.mp4') {
        return mockBinaryResponse(mp4Archive);
      }
      if (u === 'https://archive.org/download/apollo11_launch_pd/apollo11_still.png') {
        return mockBinaryResponse(pngArchive);
      }

      throw new Error(`Unexpected mock fetch URL: ${u}`);
    };

    // 4a. NASA video search
    const nasaVidOut = path.join(tmpDir, 'out_nasa_vid.mp4');
    const nasaVidRes = await openMedia.generateVideo({
      prompt: 'Earth orbit horizon. CLEAN FOOTAGE ONLY. AUDIO: SFX ONLY.',
      model: 'nasa',
      outputPath: nasaVidOut,
      fetchFn: mockFetch
    });
    assert.strictEqual(nasaVidRes.source, 'nasa');
    assert.strictEqual(nasaVidRes.asset_id, 'PIA12345');
    assert.strictEqual(nasaVidRes.license, 'NASA Public Domain');
    assert.ok(fs.existsSync(nasaVidOut));
    assert.ok(fs.existsSync(`${nasaVidOut}.attribution.json`));
    const nasaAttr = JSON.parse(fs.readFileSync(`${nasaVidOut}.attribution.json`, 'utf8'));
    assert.strictEqual(nasaAttr.provider, 'open-media');
    assert.strictEqual(nasaAttr.source, 'nasa');
    assert.strictEqual(nasaAttr.asset_id, 'PIA12345');
    assert.strictEqual(nasaAttr.creator, 'JPL');
    assert.strictEqual(nasaAttr.media_type, 'video');

    // 4b. Wikimedia image search (skips NC, accepts CC BY 4.0, sends User-Agent)
    const wikiImgOut = path.join(tmpDir, 'out_wiki_img.png');
    const wikiImgRes = await openMedia.generateImage({
      prompt: 'mountain sunrise landscape',
      model: 'wikimedia',
      outputPath: wikiImgOut,
      fetchFn: mockFetch
    });
    assert.strictEqual(wikiImgRes.source, 'wikimedia');
    assert.strictEqual(wikiImgRes.asset_id, 'File:Mountain_Sunrise.png');
    assert.strictEqual(wikiImgRes.license, 'CC BY 4.0');
    assert.strictEqual(wikiImgRes.attribution.creator, 'Jane Photographer');
    assert.ok(
      seenUserAgents.some(e => e.url.includes('commons.wikimedia.org') && e.ua === openMedia.USER_AGENT),
      'Wikimedia Commons requests must send neutral VideoGenEngine User-Agent header'
    );

    // 4c. Wikimedia pinned ID via shot.open_media_id
    const wikiPinOut = path.join(tmpDir, 'out_wiki_pin.png');
    const wikiPinRes = await openMedia.generateImage({
      prompt: 'ignored because pinned',
      shot: { open_media_id: 'wikimedia:File:Apollo_11_Bootprint.png' },
      model: 'auto',
      outputPath: wikiPinOut,
      fetchFn: mockFetch
    });
    assert.strictEqual(wikiPinRes.asset_id, 'File:Apollo_11_Bootprint.png');
    assert.strictEqual(wikiPinRes.attribution.creator, 'Buzz Aldrin / NASA');
    assert.strictEqual(wikiPinRes.license, 'Public Domain');

    // 4d. Internet Archive search (video) + pinned file (image)
    const archVidOut = path.join(tmpDir, 'out_arch_vid.mp4');
    const archVidRes = await openMedia.generateVideo({
      prompt: 'rocket launch historic',
      model: 'archive',
      outputPath: archVidOut,
      fetchFn: mockFetch
    });
    assert.strictEqual(archVidRes.source, 'archive');
    assert.strictEqual(archVidRes.asset_id, 'apollo11_launch_pd');
    assert.strictEqual(archVidRes.license, 'Public Domain');

    const archPinImgOut = path.join(tmpDir, 'out_arch_pin.png');
    const archPinRes = await openMedia.generateImage({
      prompt: 'historic launch',
      shot: { open_media_id: 'archive:apollo11_launch_pd/apollo11_still.png' },
      outputPath: archPinImgOut,
      fetchFn: mockFetch
    });
    assert.strictEqual(archPinRes.source, 'archive');
    assert.strictEqual(archPinRes.asset_id, 'apollo11_launch_pd/apollo11_still.png');
    assert.ok(fs.existsSync(`${archPinImgOut}.attribution.json`));

    // 4e. `auto` fallback order: nasa (empty) -> wikimedia (all NC) -> archive (succeeds!)
    const autoOrderCalled = [];
    const autoFallbackFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/')) {
        autoOrderCalled.push('nasa');
        return mockJsonResponse({ collection: { items: [] } });
      }
      if (u.startsWith('https://commons.wikimedia.org/')) {
        autoOrderCalled.push('wikimedia');
        return mockJsonResponse({
          query: {
            pages: [{
              title: 'File:Only_ND.mp4',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/x/Only_ND.mp4',
                mime: 'video/mp4',
                extmetadata: { LicenseShortName: { value: 'CC BY-ND 4.0' } }
              }]
            }]
          }
        });
      }
      if (u.startsWith('https://archive.org/advancedsearch.php')) {
        autoOrderCalled.push('archive');
      }
      return mockFetch(url);
    };
    const autoOut = path.join(tmpDir, 'out_auto_fallback.mp4');
    const autoRes = await openMedia.generateVideo({
      prompt: 'rocket launch archive',
      model: 'auto',
      outputPath: autoOut,
      fetchFn: autoFallbackFetch
    });
    assert.deepStrictEqual(autoOrderCalled, ['nasa', 'wikimedia', 'archive'], 'auto mode must query nasa -> wikimedia -> archive in order');
    assert.strictEqual(autoRes.source, 'archive');

    // 4f. Real NASA collection.json string-array manifest contract (independent oracle: images-assets.nasa.gov/.../collection.json)
    const nasaCollectionArrayFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        if (u.includes('media_type=video')) {
          return mockJsonResponse({
            collection: {
              items: [{
                href: 'https://images-assets.nasa.gov/video/NHQ_2024_01/collection.json',
                data: [{
                  nasa_id: 'NHQ_2024_01',
                  media_type: 'video',
                  title: 'ISS Earth Horizon Flyover',
                  center: 'HQ'
                }]
              }]
            }
          });
        }
        return mockJsonResponse({
          collection: {
            items: [{
              href: 'https://images-assets.nasa.gov/image/PIA99001/collection.json',
              data: [{
                nasa_id: 'PIA99001',
                media_type: 'image',
                title: 'Mars Crater Rim',
                photographer: 'NASA/JPL'
              }]
            }]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/video/NHQ_2024_01/collection.json') {
        return mockJsonResponse([
          'http://images-assets.nasa.gov/video/NHQ_2024_01/NHQ_2024_01~thumb.jpg',
          'http://images-assets.nasa.gov/video/NHQ_2024_01/NHQ_2024_01~mobile.mp4',
          'http://images-assets.nasa.gov/video/NHQ_2024_01/NHQ_2024_01~large.mp4'
        ]);
      }
      if (u === 'https://images-assets.nasa.gov/image/PIA99001/collection.json') {
        return mockJsonResponse([
          'http://images-assets.nasa.gov/image/PIA99001/PIA99001~thumb.jpg',
          'http://images-assets.nasa.gov/image/PIA99001/PIA99001~large.png'
        ]);
      }
      if (u === 'https://images-assets.nasa.gov/video/NHQ_2024_01/NHQ_2024_01~large.mp4') {
        // Real NASA ~large.mp4 variants frequently exceed 200 MB; provider must fall back to ~mobile.mp4
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'video/mp4', 'content-length': String(500 * 1024 * 1024) }),
          body: { cancel: async () => {} }
        };
      }
      if (u === 'https://images-assets.nasa.gov/video/NHQ_2024_01/NHQ_2024_01~mobile.mp4') {
        return mockBinaryResponse(mp4Nasa);
      }
      if (u === 'https://images-assets.nasa.gov/image/PIA99001/PIA99001~large.png') {
        return mockBinaryResponse(pngNasa);
      }
      throw new Error(`Unexpected NASA collection.json fetch URL: ${u}`);
    };
    const nasaArrayVidOut = path.join(tmpDir, 'out_nasa_array_vid.mp4');
    const nasaArrayVidRes = await openMedia.generateVideo({
      prompt: 'ISS earth flyover',
      model: 'nasa',
      outputPath: nasaArrayVidOut,
      fetchFn: nasaCollectionArrayFetch
    });
    assert.strictEqual(nasaArrayVidRes.asset_id, 'NHQ_2024_01');
    assert.strictEqual(nasaArrayVidRes.license, 'NASA Public Domain');
    assert.ok(fs.existsSync(nasaArrayVidOut));

    const nasaArrayImgOut = path.join(tmpDir, 'out_nasa_array_img.png');
    const nasaArrayImgRes = await openMedia.generateImage({
      prompt: 'Mars crater rim',
      model: 'nasa',
      outputPath: nasaArrayImgOut,
      fetchFn: nasaCollectionArrayFetch
    });
    assert.strictEqual(nasaArrayImgRes.asset_id, 'PIA99001');
    assert.ok(fs.existsSync(nasaArrayImgOut));

    // Non-NASA http:// URLs inside a NASA manifest must NOT be upgraded and must fail closed with PROVIDER_SSRF_BLOCKED
    const nasaUntrustedHttpFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [{
              href: 'https://images-assets.nasa.gov/image/EVIL1/collection.json',
              data: [{ nasa_id: 'EVIL1', media_type: 'image', title: 'Untrusted HTTP Host', center: 'JPL' }]
            }]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/image/EVIL1/collection.json') {
        return mockJsonResponse(['http://evil.example.com/image/EVIL1~large.png']);
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'untrusted manifest host',
        model: 'nasa',
        outputPath: path.join(tmpDir, 'out_nasa_evil_http.png'),
        fetchFn: nasaUntrustedHttpFetch
      }),
      (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED'
    );

    // 4g. Per-item manifest/metadata failure isolation in NASA and Internet Archive
    const nasaPartialFailFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [
              {
                href: 'https://images-assets.nasa.gov/image/GOOD1/collection.json',
                data: [{ nasa_id: 'GOOD1', media_type: 'image', title: 'Valid First Item', center: 'JPL' }]
              },
              {
                href: 'https://images-assets.nasa.gov/image/BROKEN2/collection.json',
                data: [{ nasa_id: 'BROKEN2', media_type: 'image', title: 'Broken Second Item', center: 'JPL' }]
              }
            ]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/image/GOOD1/collection.json') {
        return mockJsonResponse(['https://images-assets.nasa.gov/image/GOOD1/GOOD1~large.png']);
      }
      if (u === 'https://images-assets.nasa.gov/image/BROKEN2/collection.json') {
        return mockJsonResponse({ error: 'not found' }, 404);
      }
      if (u === 'https://images-assets.nasa.gov/image/GOOD1/GOOD1~large.png') {
        return mockBinaryResponse(pngNasa);
      }
      throw new Error(`Unexpected NASA partial-fail URL: ${u}`);
    };
    const nasaIsolatedOut = path.join(tmpDir, 'out_nasa_isolated.png');
    const nasaIsolatedRes = await openMedia.generateImage({
      prompt: 'nebula isolated test',
      model: 'nasa',
      outputPath: nasaIsolatedOut,
      maxRetries: 0,
      fetchFn: nasaPartialFailFetch
    });
    assert.strictEqual(nasaIsolatedRes.asset_id, 'GOOD1', 'Broken second NASA manifest must not discard valid first candidate');

    const archivePartialFailFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://archive.org/advancedsearch.php')) {
        return mockJsonResponse({
          response: {
            docs: [
              { identifier: 'good_archive_item', title: 'Good Archive Item', licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/' },
              { identifier: 'broken_archive_item', title: 'Broken Archive Item', licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/' }
            ]
          }
        });
      }
      if (u === 'https://archive.org/metadata/good_archive_item') {
        return mockJsonResponse({
          metadata: { title: 'Good Archive Item', creator: 'Archive PD', licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/' },
          files: [{ name: 'frame.png', format: 'PNG' }]
        });
      }
      if (u === 'https://archive.org/metadata/broken_archive_item') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => '{invalid json'
        };
      }
      if (u === 'https://archive.org/download/good_archive_item/frame.png') {
        return mockBinaryResponse(pngArchive);
      }
      throw new Error(`Unexpected Archive partial-fail URL: ${u}`);
    };
    const archIsolatedOut = path.join(tmpDir, 'out_archive_isolated.png');
    const archIsolatedRes = await openMedia.generateImage({
      prompt: 'archive isolated test',
      model: 'archive',
      outputPath: archIsolatedOut,
      maxRetries: 0,
      fetchFn: archivePartialFailFetch
    });
    assert.strictEqual(archIsolatedRes.asset_id, 'good_archive_item', 'Broken Archive metadata item must not discard valid sibling candidate');

    // SSRF-blocked manifest URL on second item must still abort immediately (never swallowed)
    const nasaSsrfSecondItemFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [
              {
                href: 'https://images-assets.nasa.gov/image/GOOD1/collection.json',
                data: [{ nasa_id: 'GOOD1', media_type: 'image', title: 'Valid First' }]
              },
              {
                href: 'https://169.254.169.254/latest/meta-data/',
                data: [{ nasa_id: 'SSRF2', media_type: 'image', title: 'SSRF Second' }]
              }
            ]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/image/GOOD1/collection.json') {
        return mockJsonResponse(['https://images-assets.nasa.gov/image/GOOD1/GOOD1~large.png']);
      }
      throw new Error(`SSRF URL should never be fetched: ${u}`);
    };
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'ssrf second item test',
        model: 'nasa',
        outputPath: path.join(tmpDir, 'out_nasa_ssrf_second.png'),
        fetchFn: nasaSsrfSecondItemFetch
      }),
      (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED'
    );

    // 4h. Odd-dimension QuickTime .mov candidate normalized to H.264/MP4 with even dimensions
    const movNormalizeFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://commons.wikimedia.org/w/api.php')) {
        return mockJsonResponse({
          query: {
            pages: [{
              title: 'File:Odd_Sample.mov',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/9/99/Odd_Sample.mov',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Odd_Sample.mov',
                mime: 'video/quicktime',
                extmetadata: {
                  LicenseShortName: { value: 'CC0 1.0' },
                  Artist: { value: 'Open Contributor' }
                }
              }]
            }]
          }
        });
      }
      if (u === 'https://upload.wikimedia.org/wikipedia/commons/9/99/Odd_Sample.mov') {
        return mockBinaryResponse(movOddWiki);
      }
      throw new Error(`Unexpected .mov fetch URL: ${u}`);
    };
    const movNormalizedOut = path.join(tmpDir, 'out_wiki_mov_norm.mp4');
    const movNormalizedRes = await openMedia.generateVideo({
      prompt: 'odd dimension quicktime sample',
      model: 'wikimedia',
      outputPath: movNormalizedOut,
      fetchFn: movNormalizeFetch
    });
    assert.strictEqual(movNormalizedRes.width % 2, 0, `Normalized width must be even, got ${movNormalizedRes.width}`);
    assert.strictEqual(movNormalizedRes.height % 2, 0, `Normalized height must be even, got ${movNormalizedRes.height}`);
    assert.strictEqual(movNormalizedRes.width, 320);
    assert.strictEqual(movNormalizedRes.height, 180);
    const ffprobeNorm = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=format_name:stream=codec_name,width,height',
      '-select_streams', 'v:0',
      '-of', 'json',
      config.toWinPath(movNormalizedOut)
    ], { encoding: 'utf8' }));
    assert.strictEqual(ffprobeNorm.streams[0].codec_name, 'h264', 'Normalized .mov output must be H.264');
    assert.ok(String(ffprobeNorm.format.format_name || '').includes('mp4'), 'Normalized .mov output must be an MP4 container');

    // 4i. JPEG stock photo normalized to genuine PNG for .png outputPath (and PNG -> .jpg),
    //     plus mixed NASA JPEG + Wikimedia PNG assembly via compositor.assembleStaticCuts
    const jpgToPngFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [{
              href: 'https://images-assets.nasa.gov/image/JPG100/collection.json',
              data: [{ nasa_id: 'JPG100', media_type: 'image', title: 'Jupiter Cloud Deck', center: 'JPL' }]
            }]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/image/JPG100/collection.json') {
        return mockJsonResponse(['https://images-assets.nasa.gov/image/JPG100/JPG100~large.jpg']);
      }
      if (u === 'https://images-assets.nasa.gov/image/JPG100/JPG100~large.jpg') {
        return mockBinaryResponse(jpgNasa);
      }
      if (u.startsWith('https://commons.wikimedia.org/w/api.php')) {
        return mockJsonResponse({
          query: {
            pages: [{
              title: 'File:Spdx_Sample.png',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/5/55/Spdx_Sample.png',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Spdx_Sample.png',
                mime: 'image/png',
                extmetadata: {
                  License: { value: 'cc-by-4.0' },
                  Artist: { value: 'SPDX Photographer' }
                }
              }]
            }]
          }
        });
      }
      if (u === 'https://upload.wikimedia.org/wikipedia/commons/5/55/Spdx_Sample.png') {
        return mockBinaryResponse(pngWiki);
      }
      throw new Error(`Unexpected jpg-to-png fetch URL: ${u}`);
    };

    const mixedStaticDir = path.join(tmpDir, 'mixed_static_renders');
    fs.mkdirSync(mixedStaticDir, { recursive: true });
    const shot1FromJpg = path.join(mixedStaticDir, 'shot_01.png');
    const shot2FromPng = path.join(mixedStaticDir, 'shot_02.png');

    await openMedia.generateImage({
      prompt: 'Jupiter cloud bands',
      model: 'nasa',
      outputPath: shot1FromJpg,
      fetchFn: jpgToPngFetch
    });
    const probeShot1 = compositor.probeImageStream(shot1FromJpg);
    assert.strictEqual(probeShot1.valid, true);
    assert.strictEqual(probeShot1.codec, 'png', `JPEG downloaded to .png must be normalized to png codec, got ${probeShot1.codec}`);

    const spdxWikiRes = await openMedia.generateImage({
      prompt: 'SPDX CC-BY-4.0 image',
      model: 'wikimedia',
      outputPath: shot2FromPng,
      fetchFn: jpgToPngFetch
    });
    assert.strictEqual(spdxWikiRes.license, 'CC BY 4.0', 'Wikimedia extmetadata.License "cc-by-4.0" must preserve version "CC BY 4.0"');
    const spdxSidecar = JSON.parse(fs.readFileSync(`${shot2FromPng}.attribution.json`, 'utf8'));
    assert.strictEqual(spdxSidecar.license, 'CC BY 4.0');

    // Also verify PNG source normalized to mjpeg when outputPath targets .jpg
    const pngToJpgOut = path.join(tmpDir, 'out_png_as_jpg.jpg');
    await openMedia.generateImage({
      prompt: 'PNG saved to jpg',
      model: 'wikimedia',
      outputPath: pngToJpgOut,
      fetchFn: jpgToPngFetch
    });
    const probeAsJpg = compositor.probeImageStream(pngToJpgOut);
    assert.strictEqual(probeAsJpg.valid, true);
    assert.strictEqual(probeAsJpg.codec, 'mjpeg', `PNG downloaded to .jpg must be normalized to mjpeg codec, got ${probeAsJpg.codec}`);

    // End-to-end static-cuts assembly of NASA-JPEG-derived shot_01.png + Wikimedia-PNG shot_02.png
    const mixedAudioPath = makeSyntheticWav(path.join(tmpDir, 'mixed_static_audio.wav'), { freq: 440, duration: 4 });
    const mixedOutMp4 = path.join(tmpDir, 'mixed_static_master.mp4');
    compositor.assembleStaticCuts({
      shots: [
        { imagePath: shot1FromJpg, duration: 2 },
        { imagePath: shot2FromPng, duration: 2 }
      ],
      audioMasterPath: mixedAudioPath,
      outputPath: mixedOutMp4,
      aspectRatio: '16:9'
    });
    const mixedProbe = compositor.probeVideoStream(mixedOutMp4);
    assert.strictEqual(mixedProbe.valid, true, `Mixed JPEG+PNG assembleStaticCuts failed: ${mixedProbe.reason}`);
    assert.ok(
      mixedProbe.duration >= 3.5,
      `Mixed JPEG+PNG static-cut video must preserve full ~4s duration (not truncate to 1 frame), got ${mixedProbe.duration}s`
    );
    console.log('  [PASS] NASA, Wikimedia, Internet Archive, collection.json arrays, per-item isolation, .mov & image format normalization verified.\n');

    // =========================================================================
    // Test 5: Fail-closed `OPEN_MEDIA_NO_LICENSED_MATCH` when all fail license
    // =========================================================================
    console.log('Test 5: Fail-closed OPEN_MEDIA_NO_LICENSED_MATCH when no verified license matches...');
    const allUnlicensedFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://commons.wikimedia.org/')) {
        return mockJsonResponse({
          query: {
            pages: [
              {
                title: 'File:AllRightsReserved.png',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/wikipedia/commons/a/AllRightsReserved.png',
                  mime: 'image/png',
                  extmetadata: { LicenseShortName: { value: 'All rights reserved' } }
                }]
              },
              {
                title: 'File:MissingLicense.png',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/wikipedia/commons/b/MissingLicense.png',
                  mime: 'image/png',
                  extmetadata: {}
                }]
              },
              {
                title: 'File:ShareAlikeConflict.png',
                imageinfo: [{
                  url: 'https://upload.wikimedia.org/wikipedia/commons/c/ShareAlikeConflict.png',
                  mime: 'image/png',
                  extmetadata: {
                    LicenseShortName: { value: 'CC BY 4.0' },
                    LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' }
                  }
                }]
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const failOut = path.join(tmpDir, 'must_not_exist.png');
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'restricted subject',
        model: 'wikimedia',
        outputPath: failOut,
        fetchFn: allUnlicensedFetch
      }),
      (err) => err && err.code === 'OPEN_MEDIA_NO_LICENSED_MATCH' && Array.isArray(err.rejectedCandidates) && err.rejectedCandidates.length === 3
    );
    assert.strictEqual(fs.existsSync(failOut), false, 'Must not leave media file on disk on license rejection');
    assert.strictEqual(fs.existsSync(`${failOut}.attribution.json`), false, 'Must not write attribution sidecar on failure');
    console.log('  [PASS] Fail-closed OPEN_MEDIA_NO_LICENSED_MATCH verified.\n');

    // =========================================================================
    // Test 6: SSRF, non-HTTPS, unsafe redirect, DNS-rebinding & size-cap guards
    // =========================================================================
    console.log('Test 6: SSRF, non-HTTPS, redirect, DNS-rebinding & max-bytes guards...');
    for (const badUrl of [
      'http://images-assets.nasa.gov/video/PIA12345/clip.mp4',
      'file:///etc/passwd',
      'https://127.0.0.1/secret.mp4',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal.png',
      'https://[::1]/secret.png',
      'https://localhost/secret.png',
      'https://evil.example.com/clip.mp4',
      'https://user:pass@images-assets.nasa.gov/clip.mp4'
    ]) {
      assert.throws(
        () => openMedia.validateOpenMediaUrl(badUrl),
        (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED',
        `Expected PROVIDER_SSRF_BLOCKED for "${badUrl}"`
      );
    }

    // Unsafe redirect during media download -> must throw PROVIDER_SSRF_BLOCKED immediately!
    const ssrfRedirectFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [{
              href: 'https://images-api.nasa.gov/asset/SSRF1',
              data: [{ nasa_id: 'SSRF1', media_type: 'image', title: 'Redirect Test' }]
            }]
          }
        });
      }
      if (u === 'https://images-api.nasa.gov/asset/SSRF1') {
        return mockJsonResponse({
          collection: { items: [{ href: 'https://images-assets.nasa.gov/image/SSRF1/img.png' }] }
        });
      }
      if (u === 'https://images-assets.nasa.gov/image/SSRF1/img.png') {
        return mockRedirectResponse('https://169.254.169.254/latest/meta-data/', 302);
      }
      throw new Error(`SSRF redirect should never reach ${u}`);
    };
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'ssrf redirect test',
        model: 'nasa',
        outputPath: path.join(tmpDir, 'ssrf_redir.png'),
        fetchFn: ssrfRedirectFetch
      }),
      (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED'
    );

    // Non-HTTPS download URL returned in Wikimedia response & HTTP downgrade redirect -> PROVIDER_SSRF_BLOCKED
    const httpWikimediaFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://commons.wikimedia.org/w/api.php')) {
        return mockJsonResponse({
          query: {
            pages: [{
              title: 'File:HttpOnly.png',
              imageinfo: [{
                url: 'http://upload.wikimedia.org/wikipedia/commons/a/HttpOnly.png',
                mime: 'image/png',
                extmetadata: { LicenseShortName: { value: 'CC0 1.0' } }
              }]
            }]
          }
        });
      }
      throw new Error(`HTTP URL should never be fetched: ${u}`);
    };
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'http wikimedia test',
        model: 'wikimedia',
        outputPath: path.join(tmpDir, 'http_wikimedia.png'),
        fetchFn: httpWikimediaFetch
      }),
      (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED'
    );

    const httpDowngradeRedirectFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [{
              href: 'https://images-assets.nasa.gov/image/HTTP1/collection.json',
              data: [{ nasa_id: 'HTTP1', media_type: 'image', title: 'HTTP Downgrade Test' }]
            }]
          }
        });
      }
      if (u === 'https://images-assets.nasa.gov/image/HTTP1/collection.json') {
        return mockJsonResponse(['https://images-assets.nasa.gov/image/HTTP1/img.png']);
      }
      if (u === 'https://images-assets.nasa.gov/image/HTTP1/img.png') {
        return mockRedirectResponse('http://images-assets.nasa.gov/image/HTTP1/img.png', 302);
      }
      throw new Error(`Downgraded HTTP redirect should never be fetched: ${u}`);
    };
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'http downgrade redirect test',
        model: 'nasa',
        outputPath: path.join(tmpDir, 'http_downgrade.png'),
        fetchFn: httpDowngradeRedirectFetch
      }),
      (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED'
    );

    // DNS rebinding guard: hostname resolves to metadata IP 169.254.169.254 -> PROVIDER_SSRF_BLOCKED
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'dns rebind test',
        model: 'nasa',
        outputPath: path.join(tmpDir, 'dns_rebind.png'),
        fetchFn: mockFetch,
        dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }]
      }),
      (err) => err && err.code === 'PROVIDER_SSRF_BLOCKED'
    );

    // Bounded download size (`VIDEOGEN_OPEN_MEDIA_MAX_BYTES`)
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'too large image',
        shot: { open_media_id: 'nasa:IMG999' },
        outputPath: path.join(tmpDir, 'too_large.png'),
        env: { VIDEOGEN_OPEN_MEDIA_MAX_BYTES: '64' },
        fetchFn: mockFetch
      }),
      (err) => err && err.code === 'PROVIDER_MEDIA_TOO_LARGE'
    );
    console.log('  [PASS] SSRF, redirect, DNS-rebinding & max-bytes guards verified.\n');

    // =========================================================================
    // Test 7: Attribution sidecars, cache-hit preservation, staging propagation & --max-paid-calls 0
    // =========================================================================
    console.log('Test 7: Cache-hit attribution, stage.js metadata propagation & --max-paid-calls 0...');
    const rendersDir = path.join(tmpDir, 'renders_e2e');
    const outputDir = path.join(tmpDir, 'output_e2e');
    let fetchCallCount = 0;
    const countedFetch = async (url, init) => {
      fetchCallCount++;
      return mockFetch(url, init);
    };

    const omStoryboard = {
      version: '2.0',
      project_name: 'open_media_space_ep',
      title: 'Space Stock Demo',
      mode: 'cinema_silent',
      tts: false,
      geometry: { aspect_ratio: '16:9', resolution: '1080p', fps: 24 },
      visuals: { provider: 'open-media', model: 'auto' },
      shots: [
        {
          id: 'shot_01',
          duration_sec: 3,
          open_media_id: 'nasa:PIA12345',
          prompt: 'Earth orbit view'
        },
        {
          id: 'shot_02',
          duration_sec: 3,
          open_media_id: 'archive:apollo11_launch_pd',
          prompt: 'Apollo 11 launch'
        }
      ]
    };

    // Run 1 with maxPaidCalls: 0 -> MUST SUCCEED with 0 paid calls consumed!
    const run1 = await providers.renderStoryboard(omStoryboard, {
      rendersDir,
      maxPaidCalls: 0,
      fetchFn: countedFetch,
      env: {}
    });
    assert.strictEqual(run1.failedCount, 0);
    assert.strictEqual(run1.paidCallsUsed, 0, 'open-media must NEVER consume paid-call budget');
    assert.strictEqual(run1.maxPaidCalls, 0);
    assert.strictEqual(run1.attributions.length, 2, 'renderStoryboard must collect attributions for both shots');
    assert.strictEqual(run1.attributions[0].shot_id, 'shot_01');
    assert.strictEqual(run1.attributions[0].source, 'nasa');
    assert.strictEqual(run1.attributions[1].shot_id, 'shot_02');
    assert.strictEqual(run1.attributions[1].source, 'archive');
    assert.ok(fetchCallCount > 0);

    // Run 2 (cache hit): 0 fetch calls AND attributions still preserved on results + summary!
    const callsAfterRun1 = fetchCallCount;
    const run2 = await providers.renderStoryboard(omStoryboard, {
      rendersDir,
      maxPaidCalls: 0,
      fetchFn: countedFetch,
      env: {}
    });
    assert.strictEqual(fetchCallCount, callsAfterRun1, 'Cache hit must issue 0 fetch calls');
    assert.strictEqual(run2.results.every(r => r.status === 'cached'), true);
    assert.strictEqual(run2.attributions.length, 2, 'Cache hit must preserve all attribution records');
    assert.strictEqual(run2.attributions[0].asset_id, 'PIA12345');
    assert.strictEqual(run2.attributions[1].asset_id, 'apollo11_launch_pd');

    // Hash invalidation when `open_media_id` changes
    const h1 = helpers.computeShotContentHash(omStoryboard.shots[0], { isShotImage: false, provider: 'open-media', model: 'auto' });
    const h2 = helpers.computeShotContentHash(
      { ...omStoryboard.shots[0], open_media_id: 'nasa:DIFFERENT_ID' },
      { isShotImage: false, provider: 'open-media', model: 'auto' }
    );
    assert.notStrictEqual(h1, h2, 'Changing shot.open_media_id must invalidate shot content hash');

    // Stage bundle auto-discovers sidecar attributions from rendersDir -> writes attributions[] into metadata.json
    const masterVideo = path.join(outputDir, 'open_media_space_ep_master.mp4');
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(masterVideo, mp4Nasa);

    const stagedWithAttr = stage.stagePublishBundle({
      videoPath: masterVideo,
      storyboard: omStoryboard,
      storyboardId: 'open_media_space_ep',
      channel: 'space_demo',
      rendersDir,
      outputDir,
      extractFallbackThumbnail: false
    });
    const stagedMeta = JSON.parse(fs.readFileSync(stagedWithAttr.metadataPath, 'utf8'));
    assert.ok(Array.isArray(stagedMeta.attributions) && stagedMeta.attributions.length === 2, 'Staged metadata.json must include attributions[]');
    assert.strictEqual(stagedMeta.attributions[0].provider, 'open-media');
    assert.strictEqual(stagedMeta.attributions[0].source, 'nasa');
    assert.strictEqual(stagedMeta.attributions[0].asset_id, 'PIA12345');
    assert.strictEqual(stagedMeta.attributions[1].source, 'archive');
    assert.strictEqual(stagedMeta.attributions[1].asset_id, 'apollo11_launch_pd');

    // Non-open-media staging must NOT inject an empty attributions field (backward compatibility)
    const plainStage = stage.stagePublishBundle({
      videoPath: masterVideo,
      storyboard: { project_name: 'plain_no_open_media' },
      storyboardId: 'plain_no_open_media',
      channel: 'default',
      rendersDir,
      outputDir,
      extractFallbackThumbnail: false
    });
    const plainMeta = JSON.parse(fs.readFileSync(plainStage.metadataPath, 'utf8'));
    assert.strictEqual(plainMeta.attributions, undefined, 'Non-open-media staging metadata must omit attributions');

    // Stale/orphaned attribution sidecar leak prevention:
    // (a) Explicit empty attributions[] passed to stagePublishBundle is authoritative (never re-merges disk sidecars)
    const explicitEmptyStage = stage.stagePublishBundle({
      videoPath: masterVideo,
      storyboard: omStoryboard,
      storyboardId: 'open_media_space_ep',
      channel: 'explicit_empty_check',
      attributions: [],
      rendersDir,
      outputDir,
      extractFallbackThumbnail: false
    });
    const explicitEmptyMeta = JSON.parse(fs.readFileSync(explicitEmptyStage.metadataPath, 'utf8'));
    assert.strictEqual(explicitEmptyMeta.attributions, undefined, 'Explicit attributions: [] must not merge stale disk sidecars');

    // (b) Removing shot_02 from storyboard scopes disk sidecar discovery to active shots only
    const trimmedStoryboard = {
      ...omStoryboard,
      shots: [omStoryboard.shots[0]]
    };
    const trimmedStage = stage.stagePublishBundle({
      videoPath: masterVideo,
      storyboard: trimmedStoryboard,
      storyboardId: 'open_media_space_ep',
      channel: 'trimmed_shots_check',
      rendersDir,
      outputDir,
      extractFallbackThumbnail: false
    });
    const trimmedMeta = JSON.parse(fs.readFileSync(trimmedStage.metadataPath, 'utf8'));
    assert.strictEqual(trimmedMeta.attributions.length, 1, 'Removed shot_02 sidecar must not leak into staged metadata');
    assert.strictEqual(trimmedMeta.attributions[0].shot_id, 'shot_01');

    // (c) Switching shot_02 to a non-open-media provider deletes its stale .attribution.json sidecar,
    //     and switching shot_01 modality from video (.mp4) to image (.png) deletes shot_01.mp4.attribution.json
    const epRenderDir = path.join(rendersDir, 'open_media_space_ep');
    providers.registerProvider({
      id: 'mock-non-om-test',
      name: 'Mock Non-Open-Media',
      requiresBridge: false,
      isPaid: false,
      capabilities: { image: true, video: true },
      generateImage: async ({ outputPath }) => {
        fs.writeFileSync(outputPath, pngWiki);
        return { path: outputPath };
      },
      generateVideo: async ({ outputPath }) => {
        fs.writeFileSync(outputPath, mp4Archive);
        return { path: outputPath };
      }
    });
    try {
      const switchedStoryboard = {
        ...omStoryboard,
        shots: [
          { id: 'shot_01', type: 'image', duration_sec: 3, provider: 'open-media', open_media_id: 'nasa:IMG999', prompt: 'Saturn rings' },
          { id: 'shot_02', duration_sec: 3, provider: 'mock-non-om-test', prompt: 'Synthetic replacement' }
        ]
      };
      const switchedRun = await providers.renderStoryboard(switchedStoryboard, {
        rendersDir,
        fetchFn: mockFetch,
        env: {}
      });
      assert.strictEqual(switchedRun.failedCount, 0);
      assert.strictEqual(switchedRun.attributions.length, 1);
      assert.strictEqual(switchedRun.attributions[0].shot_id, 'shot_01');
      assert.strictEqual(switchedRun.attributions[0].asset_id, 'IMG999');
      assert.strictEqual(
        fs.existsSync(path.join(epRenderDir, 'shot_02.mp4.attribution.json')),
        false,
        'Overwriting shot_02 with non-open-media provider must delete stale shot_02.mp4.attribution.json'
      );
      assert.strictEqual(
        fs.existsSync(path.join(epRenderDir, 'shot_01.mp4.attribution.json')),
        false,
        'Switching shot_01 from video (.mp4) to image (.png) must delete stale shot_01.mp4.attribution.json'
      );

      // Orphaned sidecar whose asset file was deleted must be ignored by collectAttributionsFromDir
      const orphanDir = path.join(tmpDir, 'orphan_renders');
      fs.mkdirSync(orphanDir, { recursive: true });
      openMedia.writeAttributionSidecar(path.join(orphanDir, 'ghost_shot.mp4'), {
        provider: 'open-media',
        source: 'nasa',
        asset_id: 'GHOST1',
        title: 'Deleted Asset',
        creator: 'NASA',
        license: 'NASA Public Domain',
        license_url: '',
        source_url: '',
        media_type: 'video',
        fetched_at: new Date().toISOString()
      });
      assert.deepStrictEqual(
        openMedia.collectAttributionsFromDir(orphanDir, [{ id: 'ghost_shot' }]),
        [],
        'collectAttributionsFromDir must ignore sidecars when the asset file does not exist'
      );
      assert.deepStrictEqual(
        openMedia.collectAttributionsFromDir(orphanDir, []),
        [],
        'collectAttributionsFromDir fallback sweep must also ignore sidecars without an existing asset file'
      );

      // Standalone staging from disk after provider/modality switch reflects only active shot_01 image attribution
      const postSwitchStage = stage.stagePublishBundle({
        videoPath: masterVideo,
        storyboard: switchedStoryboard,
        storyboardId: 'open_media_space_ep',
        channel: 'post_switch_check',
        rendersDir,
        outputDir,
        extractFallbackThumbnail: false
      });
      const postSwitchMeta = JSON.parse(fs.readFileSync(postSwitchStage.metadataPath, 'utf8'));
      assert.strictEqual(postSwitchMeta.attributions.length, 1);
      assert.strictEqual(postSwitchMeta.attributions[0].shot_id, 'shot_01');
      assert.strictEqual(postSwitchMeta.attributions[0].asset_id, 'IMG999');
    } finally {
      providers.unregisterProvider('mock-non-om-test');
    }
    console.log('  [PASS] Cache-hit attribution, stale sidecar cleanup, stage.js propagation & --max-paid-calls 0 verified.\n');

    // =========================================================================
    // Test 8: Schema & validator checks for `shots[].open_media_id`
    // =========================================================================
    console.log('Test 8: Schema v2 & storyboard_validator checks for shots[].open_media_id...');
    const schema = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'storyboards', 'schema_v2.json'), 'utf8'));
    assert.ok(schema.$defs.shot.properties.open_media_id, 'schema_v2.json must define shots[].open_media_id');

    const validLint = validator.lintStoryboard(omStoryboard, { projectDir: PROJECT_DIR, env: {} });
    assert.strictEqual(validLint.ok, true, `open-media storyboard must validate cleanly: ${JSON.stringify(validLint.errors)}`);
    assert.strictEqual(validLint.warnings.length, 0, `open-media shots should not trigger AI prompt guardrail warnings: ${JSON.stringify(validLint.warnings)}`);

    for (const badId of ['', '   ', 'nasa:../escape', 'wikimedia:dir\\file.png', '/etc/passwd', 'nasa:bad\0id']) {
      const badSb = {
        ...omStoryboard,
        shots: [{ id: 'shot_01', duration_sec: 3, open_media_id: badId, prompt: 'Test' }]
      };
      const badRes = validator.validateStoryboard(badSb);
      assert.strictEqual(badRes.valid, false, `Validator must reject unsafe open_media_id "${badId}"`);
    }
    console.log('  [PASS] Schema v2 & validator open_media_id rules verified.\n');

    // =========================================================================
    // Test 9: CLI integration (providers, init, validate, plan)
    // =========================================================================
    console.log('Test 9: CLI integration (providers, init --visual open-media, validate, plan)...');
    // 9a. ./videogen providers --json
    const provCli = runCli(['providers', '--json']);
    assert.strictEqual(provCli.status, 0, `providers --json failed: ${provCli.stderr}`);
    const provJson = JSON.parse(provCli.stdout);
    const omVideo = provJson.domains.video.find(p => p.id === 'open-media');
    const omImage = provJson.domains.image.find(p => p.id === 'open-media');
    assert.ok(omVideo, 'providers --json video domain must include open-media');
    assert.ok(omImage, 'providers --json image domain must include open-media');
    assert.strictEqual(omVideo.mode, 'headless-api');
    assert.strictEqual(omVideo.status, 'ready');
    assert.strictEqual(omVideo.recommended, 'zero_cost_stock');
    assert.deepStrictEqual(omVideo.models, ['auto', 'nasa', 'wikimedia', 'archive']);
    assert.ok(provJson.domains.video.findIndex(p => p.id === 'open-media') < provJson.domains.video.findIndex(p => p.id === 'google-flow'));

    // 9b. ./videogen init --visual open-media --json
    const initOut = path.join(tmpDir, 'cli_open_media_ep.json');
    const initCli = runCli([
      'init',
      '--slug', 'cli_open_media_ep',
      '--lang', 'en',
      '--visual', 'open-media',
      '--tts', 'none',
      '--aspect', '16:9',
      '--out', initOut,
      '--json'
    ]);
    assert.strictEqual(initCli.status, 0, `init --visual open-media failed: ${initCli.stderr}\n${initCli.stdout}`);
    const initJson = JSON.parse(initCli.stdout);
    assert.strictEqual(initJson.ok, true);
    assert.strictEqual(initJson.config.visual, 'open-media');

    const scaffoldedSb = JSON.parse(fs.readFileSync(initOut, 'utf8'));
    assert.strictEqual(scaffoldedSb.visuals.provider, 'open-media');
    assert.strictEqual(scaffoldedSb.visuals.model, 'auto');
    assert.strictEqual(scaffoldedSb.visuals.image_model, 'auto');

    // 9c. ./videogen validate --json
    const valCli = runCli(['validate', initOut, '--json']);
    assert.strictEqual(valCli.status, 0, `validate failed: ${valCli.stdout}`);
    const valJson = JSON.parse(valCli.stdout);
    assert.strictEqual(valJson.ok, true);
    assert.strictEqual(valJson.errors.length, 0);

    // 9d. ./videogen plan --json with --max-paid-calls 0
    const planCli = runCli(['plan', initOut, '--stage-only', '--max-paid-calls', '0', '--json']);
    assert.strictEqual(planCli.status, 0, `plan failed: ${planCli.stderr}\n${planCli.stdout}`);
    const planJson = JSON.parse(planCli.stdout);
    assert.strictEqual(planJson.ok, true);
    assert.strictEqual(planJson.readiness, 'ready');
    assert.strictEqual(planJson.summary.estimated_paid_calls, 0);
    assert.strictEqual(planJson.summary.max_paid_calls, 0);
    assert.strictEqual(planJson.summary.requires_cdp_render, false);
    assert.deepStrictEqual(planJson.summary.visual_providers, ['open-media']);
    const omReq = planJson.requirements.find(r => r.id === 'visual:open-media');
    assert.ok(omReq && omReq.ok === true && omReq.status === 'ready');

    // Direct API plan & capabilities check too
    const directCap = await capabilities.buildProvidersReport({
      env: {},
      skipGpuProbe: true,
      skipPythonProbe: true,
      probeCdpFn: async () => ({ online: false, browser: null, status: 'cdp_offline' })
    });
    assert.strictEqual(directCap.domains.video.find(p => p.id === 'open-media').status, 'ready');
    const directPlan = await planMod.planStoryboard(scaffoldedSb, { projectDir: PROJECT_DIR, stageOnly: true, env: {} });
    assert.strictEqual(directPlan.readiness, 'ready');
    assert.strictEqual(directPlan.summary.estimated_paid_calls, 0);
    assert.ok(initMod.ALLOWED_VISUALS.includes('open-media'));
    console.log('  [PASS] CLI providers/init/validate/plan integration verified.\n');

    console.log('=== ALL PR-5 KEYLESS OPEN-MEDIA PROVIDER TESTS PASSED ===');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] PR-5 open-media test suite failed:', err);
  process.exit(1);
});

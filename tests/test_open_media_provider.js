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
    const pngNasa = makeSyntheticPng(path.join(tmpDir, 'fix_nasa.png'), '#1E3A5F');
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
      ['CC0', 'wikimedia', 'CC0 1.0'],
      ['CC0 1.0', 'wikimedia', 'CC0 1.0'],
      ['https://creativecommons.org/publicdomain/zero/1.0/', 'archive', 'CC0 1.0'],
      ['CC BY 2.0', 'wikimedia', 'CC BY 2.0'],
      ['CC BY 3.0', 'wikimedia', 'CC BY 3.0'],
      ['CC BY 4.0', 'wikimedia', 'CC BY 4.0'],
      ['https://creativecommons.org/licenses/by/4.0/', 'archive', 'CC BY 4.0'],
      ['CC BY-SA 2.0', 'wikimedia', 'CC BY-SA 2.0'],
      ['CC BY-SA 3.0', 'wikimedia', 'CC BY-SA 3.0'],
      ['CC BY-SA 4.0', 'wikimedia', 'CC BY-SA 4.0'],
      ['https://creativecommons.org/licenses/by-sa/4.0/', 'archive', 'CC BY-SA 4.0']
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
      ['Fair use', 'wikimedia', 'restricted_license'],
      ['All rights reserved', 'archive', 'restricted_license'],
      ['Copyrighted free use', 'wikimedia', 'restricted_license'],
      ['Editorial use only', 'wikimedia', 'restricted_license'],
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
    console.log('  [PASS] NASA, Wikimedia, Internet Archive & auto source order verified.\n');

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
      (err) => err && err.code === 'OPEN_MEDIA_NO_LICENSED_MATCH' && Array.isArray(err.rejectedCandidates) && err.rejectedCandidates.length === 2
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

    // Non-HTTPS download URL returned in manifest -> PROVIDER_SSRF_BLOCKED
    const httpManifestFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://images-api.nasa.gov/search')) {
        return mockJsonResponse({
          collection: {
            items: [{
              href: 'https://images-api.nasa.gov/asset/HTTP1',
              data: [{ nasa_id: 'HTTP1', media_type: 'image', title: 'HTTP Test' }]
            }]
          }
        });
      }
      if (u === 'https://images-api.nasa.gov/asset/HTTP1') {
        return mockJsonResponse({
          collection: { items: [{ href: 'http://images-assets.nasa.gov/image/HTTP1/img.png' }] }
        });
      }
      throw new Error(`HTTP URL should never be fetched: ${u}`);
    };
    await assert.rejects(
      () => openMedia.generateImage({
        prompt: 'http manifest test',
        model: 'nasa',
        outputPath: path.join(tmpDir, 'http_manifest.png'),
        fetchFn: httpManifestFetch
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
    console.log('  [PASS] Cache-hit attribution, stage.js propagation & --max-paid-calls 0 verified.\n');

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

'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const config = require('../engine/config');
const bridge = require('../engine/bridge');
const doctor = require('../engine/doctor');
const providers = require('../engine/providers');
const helpers = require('../engine/providers/helpers');
const catalog = require('../engine/providers/catalog');
const gemini = require('../engine/providers/gemini');
const { validateStoryboard } = require('../engine/storyboard_validator');

console.log('=== RUNNING HEADLESS GEMINI API / OMNI 1.2 FLASH PROVIDER TEST SUITE ===\n');

const SAMPLE_GEMINI_KEY = ['AIza', 'SyMockGeminiHeadlessTestKey9876543210'].join('');
const SAMPLE_GEMINI_ENV = Object.fromEntries([['GEMINI' + '_API_KEY', SAMPLE_GEMINI_KEY]]);

function makeSolidPng(r, g, b, width = 48, height = 48) {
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

function createSyntheticMp4(outPath, { color = 'navy', duration = 2.0, withAudio = true } = {}) {
  const args = [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=24:d=${duration}`
  ];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=f=440:d=${duration}`);
  }
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
  if (withAudio) {
    args.push('-c:a', 'aac', '-shortest');
  } else {
    args.push('-an');
  }
  args.push(config.toWinPath(outPath));
  execFileSync('ffmpeg', args, { stdio: 'ignore' });
  return fs.readFileSync(outPath);
}

function countAudioStreams(mp4Path) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'a',
    '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0',
    config.toWinPath(mp4Path)
  ], { encoding: 'utf8' }).trim();
  if (!out) return 0;
  return out.split(/\r?\n/).filter(Boolean).length;
}

function assertNoDeprecatedTags(payload) {
  const serialized = JSON.stringify(payload);
  const forbidden = ['<FIRST_FRAME>', '<LAST_FRAME>', '<IMAGE_REF_', '<VIDEO_REF_', '[# Sources'];
  for (const tag of forbidden) {
    assert.ok(!serialized.includes(tag), `Interactions payload must NEVER contain deprecated tag "${tag}": ${serialized}`);
  }
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gemini-test-'));
  let mockServer = null;

  // Monkey-patch bridge.ensureBridge so ANY Chrome CDP invocation fails the test immediately
  const originalEnsureBridge = bridge.ensureBridge;
  let bridgeCallCount = 0;
  bridge.ensureBridge = async () => {
    bridgeCallCount++;
    throw new Error('BUG: headless gemini provider must NEVER invoke bridge.ensureBridge!');
  };

  try {
    // =========================================================================
    // Test 1: Zero Runtime Dependencies & Provider Registration Metadata
    // =========================================================================
    console.log('Test 1: package.json 0 runtime deps & gemini provider metadata/catalog...');
    const pkg = JSON.parse(fs.readFileSync(path.join(config.PROJECT_DIR, 'package.json'), 'utf8'));
    assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, 'package.json must have 0 runtime dependencies');

    const regGemini = providers.getProvider('gemini');
    assert.ok(regGemini, 'gemini provider must be registered in Unified Provider Registry');
    assert.strictEqual(regGemini.id, 'gemini');
    assert.strictEqual(regGemini.requiresBridge, false);
    assert.deepStrictEqual(regGemini.bridgeTabs, []);
    assert.deepStrictEqual(regGemini.capabilities, {
      image: true,
      video: true,
      video_ingredients: true,
      character_sheet: false,
      llm: true
    });

    // Ensure defaults for google-flow & gateway remain 100% unchanged
    assert.strictEqual(catalog.resolveGenerationTarget({}, {}, {}, {}).provider, 'google-flow');
    assert.strictEqual(catalog.resolveGenerationTarget({}, {}, {}, {}).modelId, 'omni-1.2');
    assert.strictEqual(catalog.resolveGenerationTarget({}, { render_mode: 'image' }, {}, {}).modelId, 'nano-banana-3');
    assert.strictEqual(catalog.resolveGenerationTarget({}, {}, { modality: 'llm' }, {}).provider, 'gateway');

    // Gemini default resolution when provider=gemini or gemini/* model is selected
    const gemVid = catalog.resolveGenerationTarget({}, {}, { provider: 'gemini', modality: 'video' }, {});
    assert.strictEqual(gemVid.provider, 'gemini');
    assert.strictEqual(gemVid.modelId, 'gemini-omni-1.2-flash');

    const gemImg = catalog.resolveGenerationTarget({}, {}, { provider: 'gemini', modality: 'image' }, {});
    assert.strictEqual(gemImg.provider, 'gemini');
    assert.strictEqual(gemImg.modelId, 'gemini-nano-banana-3');

    const gemLlm = catalog.resolveGenerationTarget({}, {}, { provider: 'gemini', modality: 'llm' }, {});
    assert.strictEqual(gemLlm.provider, 'gemini');
    assert.strictEqual(gemLlm.modelId, 'gemini-helium');

    const gemNeon = catalog.resolveGenerationTarget({}, {}, { llmModel: 'gemini-4-neon', modality: 'llm' }, {});
    assert.strictEqual(gemNeon.provider, 'gemini');
    assert.strictEqual(gemNeon.modelId, 'gemini-4-neon');

    const gemCarbon = catalog.resolveGenerationTarget({}, {}, { llmModel: 'gemini/gemini-4-carbon', modality: 'llm' }, {});
    assert.strictEqual(gemCarbon.provider, 'gemini');
    assert.strictEqual(gemCarbon.modelId, 'gemini-4-carbon');

    const gemNb21 = catalog.resolveGenerationTarget({}, {}, { imageModel: 'gemini-nano-banana-2.1', modality: 'image' }, {});
    assert.strictEqual(gemNb21.provider, 'gemini');
    assert.strictEqual(gemNb21.modelId, 'gemini-nano-banana-2.1');

    const gemLiteImg = catalog.resolveGenerationTarget({}, {}, { imageModel: 'gemini-3.1-flash-lite-image', modality: 'image' }, {});
    assert.strictEqual(gemLiteImg.provider, 'gemini');
    assert.strictEqual(gemLiteImg.modelId, 'gemini-3.1-flash-lite-image');
    console.log('  [PASS] Zero deps, metadata, and catalog defaults/models verified.\n');

    // =========================================================================
    // Prepare local test assets (PNG frames, 2s MP4 with audio, 12s MP4, etc.)
    // =========================================================================
    const frameStart = path.join(tmpDir, 'frame_start.png');
    const frameEnd = path.join(tmpDir, 'frame_end.png');
    fs.writeFileSync(frameStart, makeSolidPng(20, 80, 200));
    fs.writeFileSync(frameEnd, makeSolidPng(200, 90, 30));

    const refImages = [];
    for (let i = 0; i < 7; i++) {
      const p = path.join(tmpDir, `ref_img_${i}.png`);
      fs.writeFileSync(p, makeSolidPng(10 + i * 30, 50, 120));
      refImages.push(p);
    }

    const srcVideoWithAudio = path.join(tmpDir, 'source_2s_audio.mp4');
    createSyntheticMp4(srcVideoWithAudio, { color: 'blue', duration: 2.0, withAudio: true });
    assert.strictEqual(countAudioStreams(srcVideoWithAudio), 1, 'Synthetic source video must start with 1 audio stream');

    const srcVideoLong = path.join(tmpDir, 'source_12s.mp4');
    createSyntheticMp4(srcVideoLong, { color: 'purple', duration: 12.0, withAudio: false });

    const outVideoBufs = [
      createSyntheticMp4(path.join(tmpDir, 'out_clip_0.mp4'), { color: 'navy', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_1.mp4'), { color: 'darkgreen', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_2.mp4'), { color: 'maroon', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_3.mp4'), { color: 'teal', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_4.mp4'), { color: 'olive', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_5.mp4'), { color: 'indigo', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_6.mp4'), { color: 'brown', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_7.mp4'), { color: 'crimson', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_8.mp4'), { color: 'slategray', duration: 1.5 }),
      createSyntheticMp4(path.join(tmpDir, 'out_clip_9.mp4'), { color: 'darkorange', duration: 1.5 })
    ];
    let outClipCursor = 0;

    // =========================================================================
    // Start Loopback HTTP Mock Server (Interactions v1/v1beta + Resumable Files API)
    // =========================================================================
    const recordedRequests = [];
    const uploadedFiles = new Map(); // fileId -> { name, mimeType, bytes, pollsLeft, deleted }
    const uploadSessions = new Map(); // sessionId -> { displayName, mimeType }
    const interactions = new Map(); // interactionId -> { pollsLeft, finalResponse }
    const transientQueue = []; // array of { status, retryAfter?, body? }
    let forceBadUploadUrl = null;
    let forceUploadFileNamePrefix = '';
    let forceUploadUriOverride = null;
    let stallNextJsonBody = false;
    let stallNextDownloadBody = false;
    let stallNextUploadStartErrorBody = false;
    let nextFileCounter = 1;
    let nextSessionCounter = 1;
    let nextInteractionCounter = 1;

    mockServer = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        const rec = {
          method: req.method,
          pathname: parsedUrl.pathname,
          search: parsedUrl.search,
          headers: { ...req.headers },
          bodySize: rawBody.length,
          json: null
        };
        if (String(req.headers['content-type'] || '').includes('application/json') && rawBody.length > 0) {
          try { rec.json = JSON.parse(rawBody.toString('utf8')); } catch {}
        }
        recordedRequests.push(rec);

        // Enforce API key strictly in x-goog-api-key header, NEVER in query string
        assert.ok(!parsedUrl.searchParams.has('key') && !parsedUrl.searchParams.has('api_key'),
          `API key MUST NEVER be sent in URL query string: ${req.url}`);

        const apiKeyHdr = req.headers['x-goog-api-key'];
        if (!apiKeyHdr || apiKeyHdr !== SAMPLE_GEMINI_KEY) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          // Intentionally echo the presented key back to verify client redacts it!
          res.end(JSON.stringify({ error: { message: `Invalid x-goog-api-key: ${apiKeyHdr || 'missing'}` } }));
          return;
        }

        // Inject queued transient HTTP 429/503 responses for retry tests
        if (transientQueue.length > 0) {
          const fault = transientQueue.shift();
          const hdrs = { 'Content-Type': 'application/json' };
          if (fault.retryAfter !== undefined) hdrs['Retry-After'] = String(fault.retryAfter);
          res.writeHead(fault.status, hdrs);
          res.end(JSON.stringify(fault.body || { error: { message: `Transient fault ${fault.status}` } }));
          return;
        }

        // 1. Files API resumable start: POST /upload/v1beta/files
        if (req.method === 'POST' && parsedUrl.pathname === '/upload/v1beta/files') {
          if (stallNextUploadStartErrorBody) {
            stallNextUploadStartErrorBody = false;
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.write('{"error":{"message":"stalled');
            return;
          }
          if (forceBadUploadUrl) {
            const bad = forceBadUploadUrl;
            forceBadUploadUrl = null;
            res.writeHead(200, { 'x-goog-upload-url': bad });
            res.end();
            return;
          }
          const sessionId = `sess_${nextSessionCounter++}`;
          uploadSessions.set(sessionId, {
            displayName: (rec.json && rec.json.file && rec.json.file.display_name) || 'upload.bin',
            mimeType: req.headers['x-goog-upload-header-content-type'] || 'application/octet-stream'
          });
          const host = `http://127.0.0.1:${mockServer.address().port}`;
          res.writeHead(200, {
            'x-goog-upload-url': `${host}/upload/v1beta/session/${sessionId}`,
            'x-goog-upload-status': 'active'
          });
          res.end();
          return;
        }

        // 2. Files API resumable finalize: POST /upload/v1beta/session/:sessionId
        const sessMatch = parsedUrl.pathname.match(/^\/upload\/v1beta\/session\/([^/]+)$/);
        if (req.method === 'POST' && sessMatch) {
          const sess = uploadSessions.get(sessMatch[1]);
          if (!sess) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Unknown upload session' } }));
            return;
          }
          const fileId = `f${nextFileCounter++}`;
          const name = `${forceUploadFileNamePrefix}files/${fileId}`;
          forceUploadFileNamePrefix = '';
          const host = `http://127.0.0.1:${mockServer.address().port}`;
          const uri = forceUploadUriOverride || `${host}/v1beta/files/${fileId}`;
          forceUploadUriOverride = null;
          // Simulate PROCESSING -> ACTIVE polling for videos (2 polls) and immediate ACTIVE for images
          const isVideo = sess.mimeType.startsWith('video/');
          const state = isVideo ? 'PROCESSING' : 'ACTIVE';
          uploadedFiles.set(fileId, {
            name: `files/${fileId}`,
            uri,
            mimeType: sess.mimeType,
            bytes: Buffer.from(rawBody),
            pollsLeft: isVideo ? 2 : 0,
            deleted: false
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ file: { name, uri, mimeType: sess.mimeType, state } }));
          return;
        }

        // 3. Files API download: GET /(v1|v1beta)/files/:fileId:download?alt=media
        const dlMatch = parsedUrl.pathname.match(/^\/(?:v1beta|v1)\/files\/([a-zA-Z0-9_-]+):download$/);
        if (req.method === 'GET' && dlMatch) {
          const entry = uploadedFiles.get(dlMatch[1]);
          if (!entry) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'File not found' } }));
            return;
          }
          if (parsedUrl.searchParams.get('alt') !== 'media') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ name: entry.name, uri: entry.uri, mimeType: entry.mimeType }));
            return;
          }
          if (stallNextDownloadBody) {
            stallNextDownloadBody = false;
            res.writeHead(200, { 'Content-Type': entry.mimeType });
            res.write(entry.bytes.subarray(0, 64));
            return;
          }
          res.writeHead(200, {
            'Content-Type': entry.mimeType,
            'Content-Length': String(entry.bytes.length)
          });
          res.end(entry.bytes);
          return;
        }

        // 4. Files API status poll & delete: GET/DELETE /(v1|v1beta)/files/:fileId
        const fileMatch = parsedUrl.pathname.match(/^\/(?:v1beta|v1)\/files\/([a-zA-Z0-9_-]+)$/);
        if (fileMatch) {
          const entry = uploadedFiles.get(fileMatch[1]);
          if (!entry) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'File not found' } }));
            return;
          }
          if (req.method === 'DELETE') {
            entry.deleted = true;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
          }
          if (req.method === 'GET') {
            if (entry.pollsLeft > 0) {
              entry.pollsLeft--;
            }
            const state = entry.pollsLeft === 0 ? 'ACTIVE' : 'PROCESSING';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              name: entry.name,
              uri: entry.uri,
              mimeType: entry.mimeType,
              state
            }));
            return;
          }
        }

        // 5. Interactions API create: POST /v1/interactions or /v1beta/interactions
        if (req.method === 'POST' && (parsedUrl.pathname === '/v1/interactions' || parsedUrl.pathname === '/v1beta/interactions')) {
          if (stallNextJsonBody) {
            stallNextJsonBody = false;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"id":"stalled_inter","status":"completed"');
            return;
          }
          const body = rec.json || {};
          assertNoDeprecatedTags(body);
          const model = String(body.model || '');

          // Video interaction (gemini-omni-1.2-flash)
          if (model.includes('omni')) {
            const interId = `inter_vid_${nextInteractionCounter++}`;
            const promptParts = Array.isArray(body.input) ? body.input.filter(p => p.type === 'text') : [];
            const promptText = promptParts.map(p => p.text).join(' ');

            let finalResponse;
            if (promptText.includes('SIMULATE_REGIONAL_ZERO_TOKENS')) {
              finalResponse = {
                id: interId,
                status: 'completed',
                usage_metadata: { total_input_tokens: 120, total_output_tokens: 0 },
                steps: [{ type: 'model_output', content: [] }]
              };
            } else if (promptText.includes('SIMULATE_NULL_TOTAL_ZERO_OUTPUT_TOKENS')) {
              const outFileId = `outvid_${nextFileCounter++}`;
              const clipBuf = outVideoBufs[outClipCursor % outVideoBufs.length];
              outClipCursor++;
              const host = `http://127.0.0.1:${mockServer.address().port}`;
              const outUri = `${host}/v1beta/files/${outFileId}`;
              uploadedFiles.set(outFileId, {
                name: `files/${outFileId}`,
                uri: outUri,
                mimeType: 'video/mp4',
                bytes: clipBuf,
                pollsLeft: 0,
                deleted: false
              });
              finalResponse = {
                id: interId,
                status: 'completed',
                usage_metadata: { total_input_tokens: 120, total_output_tokens: null, output_tokens: 0 },
                steps: [{ type: 'model_output', content: [{ type: 'video', uri: outUri, mime_type: 'video/mp4' }] }]
              };
            } else if (promptText.includes('SIMULATE_EMPTY_VIDEO')) {
              finalResponse = {
                id: interId,
                status: 'completed',
                usage_metadata: { total_input_tokens: 120, total_output_tokens: 50 },
                steps: [{ type: 'model_output', content: [{ type: 'text', text: 'no video generated' }] }]
              };
            } else if (promptText.includes('SIMULATE_MALFORMED_VIDEO_URI')) {
              finalResponse = {
                id: interId,
                status: 'completed',
                usage_metadata: { total_input_tokens: 100, total_output_tokens: 512 },
                steps: [{ type: 'model_output', content: [{ type: 'video', uri: 'http://[bad-uri', mime_type: 'video/mp4' }] }]
              };
            } else {
              const outFileId = `outvid_${nextFileCounter++}`;
              const clipBuf = outVideoBufs[outClipCursor % outVideoBufs.length];
              outClipCursor++;
              const host = `http://127.0.0.1:${mockServer.address().port}`;
              let outUri = `${host}/v1beta/files/${outFileId}`;
              if (promptText.includes('SIMULATE_V1_FILE_URI')) {
                outUri = `${host}/v1/files/${outFileId}`;
              } else if (promptText.includes('SIMULATE_DOWNLOAD_NO_ALT_URI')) {
                outUri = `${host}/v1beta/files/${outFileId}:download`;
              }
              uploadedFiles.set(outFileId, {
                name: `files/${outFileId}`,
                uri: outUri,
                mimeType: 'video/mp4',
                bytes: clipBuf,
                pollsLeft: 0,
                deleted: false
              });
              finalResponse = {
                id: interId,
                status: 'completed',
                usage_metadata: { total_input_tokens: 100, total_output_tokens: 512 },
                steps: [
                  {
                    type: 'model_output',
                    content: [{ type: 'video', uri: outUri, mime_type: 'video/mp4' }]
                  }
                ]
              };
            }

            interactions.set(interId, { pollsLeft: 1, finalResponse });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: interId, status: 'in_progress' }));
            return;
          }

          // Image interaction (Nano Banana models)
          if (model.includes('nano-banana') || model.includes('flash-lite-image')) {
            const promptStr = typeof body.input === 'string'
              ? body.input
              : (Array.isArray(body.input) ? body.input.filter(p => p.type === 'text').map(p => p.text).join(' ') : '');
            if (promptStr.includes('SIMULATE_EMPTY_IMAGE')) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ id: `inter_img_${nextInteractionCounter++}`, status: 'completed', steps: [] }));
              return;
            }
            const pngBuf = makeSolidPng((nextInteractionCounter * 41) & 0xff, 120, 210);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              id: `inter_img_${nextInteractionCounter++}`,
              status: 'completed',
              steps: [{
                type: 'model_output',
                content: [{ type: 'image', data: pngBuf.toString('base64'), mime_type: 'image/png' }]
              }]
            }));
            return;
          }

          // LLM interaction (gemini-helium / gemini-4-neon / gemini-4-carbon)
          const hasImageInput = Array.isArray(body.input) && body.input.some(p => p.type === 'image');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: `inter_llm_${nextInteractionCounter++}`,
            model,
            status: 'completed',
            usage_metadata: { total_input_tokens: 42, total_output_tokens: 18 },
            steps: [
              { type: 'thought', signature: 'sig_1', summary: 'reasoning' },
              {
                type: 'model_output',
                content: [{
                  type: 'text',
                  text: hasImageInput
                    ? `VISION_OK:${model}:images=${body.input.filter(p => p.type === 'image').length}`
                    : `TEXT_OK:${model}:${body.system_instruction ? 'with_sys' : 'no_sys'}`
                }]
              }
            ]
          }));
          return;
        }

        // 6. Interactions API poll: GET /v1/interactions/:id
        const interMatch = parsedUrl.pathname.match(/^\/v1\/interactions\/([^/]+)$/);
        if (req.method === 'GET' && interMatch) {
          const item = interactions.get(decodeURIComponent(interMatch[1]));
          if (!item) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Interaction not found' } }));
            return;
          }
          if (item.pollsLeft > 0) {
            item.pollsLeft--;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: item.finalResponse.id, status: 'in_progress' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(item.finalResponse));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unhandled mock route: ${req.method} ${req.url}` } }));
      });
    });

    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const mockBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    const commonOpts = {
      baseUrl: mockBaseUrl,
      apiKey: SAMPLE_GEMINI_KEY,
      pollIntervalMs: 5,
      filePollIntervalMs: 5,
      retryBaseDelayMs: 5,
      timeoutMs: 30000
    };

    // =========================================================================
    // Test 2: T2V (3-15s, 720p/1080p/4k), First-Frame, First+Last-Frame Validation
    // =========================================================================
    console.log('Test 2: T2V (3-15s, 720p/1080p/4k), first-frame, first+last-frame & contract validation...');
    const t2vOut = path.join(tmpDir, 't2v_15s_4k.mp4');
    const t2vRes = await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Cinematic aerial tracking shot over misty pine forest at dawn',
      outputPath: t2vOut,
      ratio: '9:16',
      resolution: '4k',
      clipDuration: 15
    });
    assert.strictEqual(t2vRes.provider, 'gemini');
    assert.strictEqual(t2vRes.model, 'gemini-omni-1.2-flash');
    assert.ok(t2vRes.interactionId && t2vRes.probe.valid);
    assert.ok(fs.existsSync(t2vOut));

    const lastCreateReq = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1/interactions');
    assert.strictEqual(lastCreateReq.json.background, true);
    assert.strictEqual(lastCreateReq.json.store, true);
    assert.strictEqual(lastCreateReq.json.response_format.aspect_ratio, '9:16');
    assert.strictEqual(lastCreateReq.json.response_format.resolution, '4k');
    assert.strictEqual(lastCreateReq.json.response_format.duration, '15s');

    // First-frame (12s allowed)
    const ffOut = path.join(tmpDir, 'first_frame_12s.mp4');
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Ocean waves crash gently onto black volcanic sand',
      firstFrame: frameStart,
      clipDuration: 12,
      resolution: '1080p',
      outputPath: ffOut
    });
    const ffReq = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1/interactions');
    assert.strictEqual(ffReq.json.input[0].type, 'image');
    assert.strictEqual(ffReq.json.input[1].type, 'text');
    assert.ok(ffReq.json.input[1].text.includes('starting frame'), 'Must bind first frame with natural language');

    // First + Last frame (10s allowed)
    const flOut = path.join(tmpDir, 'first_last_10s.mp4');
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Smooth transition from sunrise to twilight',
      firstFrame: frameStart,
      lastFrame: frameEnd,
      clipDuration: 10,
      resolution: '720p',
      outputPath: flOut
    });
    const flReq = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1/interactions');
    assert.strictEqual(flReq.json.input[0].type, 'image');
    assert.strictEqual(flReq.json.input[1].type, 'image');
    assert.ok(flReq.json.input[2].text.includes('first image as the starting frame and the second image as the final frame'));

    // Loop (identical first_frame & last_frame uploads file only ONCE)
    const uploadsBeforeLoop = recordedRequests.filter(r => r.pathname === '/upload/v1beta/files').length;
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Seamless spinning crystal sphere',
      firstFrame: frameStart,
      lastFrame: frameStart,
      clipDuration: 6,
      outputPath: path.join(tmpDir, 'loop_6s.mp4')
    });
    const uploadsAfterLoop = recordedRequests.filter(r => r.pathname === '/upload/v1beta/files').length;
    assert.strictEqual(uploadsAfterLoop - uploadsBeforeLoop, 1, 'Identical first_frame and last_frame must upload file only once');

    // Pre-flight rejections (MUST fail BEFORE uploading any files!)
    const reqsBeforeInvalid = recordedRequests.length;
    await assert.rejects(
      () => gemini.generateVideo({ ...commonOpts, prompt: 'Invalid last only', lastFrame: frameEnd, outputPath: path.join(tmpDir, 'bad1.mp4') }),
      /first_frame/i
    );
    await assert.rejects(
      () => gemini.generateVideo({ ...commonOpts, prompt: 'Invalid 12s two-frame', firstFrame: frameStart, lastFrame: frameEnd, clipDuration: 12, outputPath: path.join(tmpDir, 'bad2.mp4') }),
      /3-10 seconds/i
    );
    await assert.rejects(
      () => gemini.generateVideo({ ...commonOpts, prompt: 'Invalid duration 2s', clipDuration: 2, outputPath: path.join(tmpDir, 'bad3.mp4') }),
      /between 3 and 15/i
    );
    await assert.rejects(
      () => gemini.generateVideo({ ...commonOpts, prompt: 'Invalid duration 16s', clipDuration: 16, outputPath: path.join(tmpDir, 'bad4.mp4') }),
      /between 3 and 15/i
    );
    assert.strictEqual(recordedRequests.length, reqsBeforeInvalid, 'Pre-flight contract failures must make ZERO network/upload calls');
    console.log('  [PASS] T2V, first-frame, first+last-frame, and fail-fast validations verified.\n');

    // =========================================================================
    // Test 3: R2V Reference Images (max 6) & Reference Videos (3 on 3-10s, 1 on 11-15s, blocked on edit/extend)
    // =========================================================================
    console.log('Test 3: R2V reference image & video limits...');
    // 6 reference images on 15s clip -> VALID
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Studio sequence featuring characters and props from the reference images',
      ingredients: refImages.slice(0, 6).map(p => ({ type: 'image', path: p })),
      clipDuration: 15,
      outputPath: path.join(tmpDir, 'r2v_6_imgs_15s.mp4')
    });

    // 7 reference images -> REJECTED fail-fast
    const reqsBeforeR2vFail = recordedRequests.length;
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Too many images',
        ingredients: refImages.map(p => ({ type: 'image', path: p })),
        clipDuration: 10,
        outputPath: path.join(tmpDir, 'bad_7_imgs.mp4')
      }),
      /at most 6 reference images/i
    );

    // 3 reference videos on 10s -> VALID; 4 on 10s -> REJECTED; 2 on 15s -> REJECTED; 1 on 15s -> VALID
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: '4 ref videos on 10s',
        ingredients: [
          { type: 'video', path: srcVideoWithAudio },
          { type: 'video', path: srcVideoWithAudio },
          { type: 'video', path: srcVideoWithAudio },
          { type: 'video', path: srcVideoWithAudio }
        ],
        clipDuration: 10,
        outputPath: path.join(tmpDir, 'bad_4_vids.mp4')
      }),
      /at most 3 reference video/i
    );
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: '2 ref videos on 15s',
        ingredients: [
          { type: 'video', path: srcVideoWithAudio },
          { type: 'video', path: srcVideoWithAudio }
        ],
        clipDuration: 15,
        outputPath: path.join(tmpDir, 'bad_2_vids_15s.mp4')
      }),
      /at most 1 reference video/i
    );
    // Ref videos rejected on edit & extend
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Ref video on extend',
        extendFrom: srcVideoWithAudio,
        ingredients: [{ type: 'video', path: srcVideoWithAudio }],
        clipDuration: 8,
        outputPath: path.join(tmpDir, 'bad_ref_on_extend.mp4')
      }),
      /Reference videos are allowed only for new video generation/i
    );
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Ref video on edit',
        sourceVideo: srcVideoWithAudio,
        ingredients: [{ type: 'video', path: srcVideoWithAudio }],
        clipDuration: 8,
        outputPath: path.join(tmpDir, 'bad_ref_on_edit.mp4')
      }),
      /Reference videos are allowed only for new video generation/i
    );
    assert.strictEqual(recordedRequests.length, reqsBeforeR2vFail, 'All invalid R2V configs must reject before HTTP upload');

    // 1 reference video on 15s clip -> VALID
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Cellist performing with camera framing from the reference video',
      ingredients: [{ type: 'video', path: srcVideoWithAudio }],
      clipDuration: 15,
      outputPath: path.join(tmpDir, 'r2v_1_vid_15s.mp4')
    });
    console.log('  [PASS] R2V reference image/video limits & fail-fast guards verified.\n');

    // =========================================================================
    // Test 4: strip_audio FFmpeg Pre-Process + Files PROCESSING->ACTIVE + Remote Cleanup
    // =========================================================================
    console.log('Test 4: strip_audio FFmpeg pre-process, Files PROCESSING->ACTIVE polling & remote cleanup...');
    const filesBeforeStrip = uploadedFiles.size;
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Transform this video to watercolor animation with fresh ambient soundscape',
      sourceVideo: srcVideoWithAudio,
      stripAudio: true,
      clipDuration: 8,
      outputPath: path.join(tmpDir, 'edited_stripped.mp4')
    });

    // Find the uploaded source video entry (not the output video)
    const uploadedEntries = Array.from(uploadedFiles.entries()).slice(filesBeforeStrip);
    const uploadedSrc = uploadedEntries.find(([id, entry]) => !id.startsWith('outvid_') && entry.mimeType === 'video/mp4');
    assert.ok(uploadedSrc, 'Stripped source video must have been uploaded to Files API');
    const [uploadedSrcId, uploadedSrcMeta] = uploadedSrc;

    // Verify uploaded video bytes actually have ZERO audio streams via ffprobe!
    const verifyStrippedPath = path.join(tmpDir, 'verify_uploaded_stripped.mp4');
    fs.writeFileSync(verifyStrippedPath, uploadedSrcMeta.bytes);
    assert.strictEqual(countAudioStreams(verifyStrippedPath), 0, 'Uploaded video with strip_audio=true must have 0 audio streams');
    assert.strictEqual(uploadedSrcMeta.pollsLeft, 0, 'Client must have polled PROCESSING -> ACTIVE until ACTIVE');
    assert.strictEqual(uploadedSrcMeta.deleted, true, 'Uploaded remote file must be deleted in finally block');
    assert.ok(
      recordedRequests.some(r => r.method === 'DELETE' && r.pathname === `/v1beta/files/${uploadedSrcId}`),
      'DELETE /v1beta/files/:id must have been issued'
    );

    // Local source video > 10s rejected fail-fast; strip_audio on remote URI rejected fail-fast
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Extend too-long local video',
        extendFrom: srcVideoLong,
        clipDuration: 8,
        outputPath: path.join(tmpDir, 'bad_long_src.mp4')
      }),
      /<= 10 seconds/i
    );
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Strip remote URI',
        sourceVideo: 'files/remote123',
        stripAudio: true,
        clipDuration: 8,
        outputPath: path.join(tmpDir, 'bad_strip_uri.mp4')
      }),
      /cannot be applied to a remote/i
    );
    console.log('  [PASS] strip_audio FFmpeg stripping, PROCESSING->ACTIVE polling, >10s cap & DELETE cleanup verified.\n');

    // =========================================================================
    // Test 5: Prompt-Based Extension (extend_from & previous_interaction_id) with Ref Images & Omitted task
    // =========================================================================
    console.log('Test 5: extend_from & previous_interaction_id extension flows (video_config.task omitted)...');
    const extRes1 = await gemini.generateVideo({
      ...commonOpts,
      prompt: 'The traveler from the reference image enters the misty bridge',
      extendFrom: srcVideoWithAudio,
      ingredients: [{ type: 'image', path: refImages[0] }],
      clipDuration: 10,
      outputPath: path.join(tmpDir, 'extended_1.mp4')
    });
    const extReq1 = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1/interactions');
    assert.strictEqual(extReq1.json.generation_config, undefined, 'video_config.task MUST remain unset for prompt-based extension with ref images');
    assert.ok(extReq1.json.input.some(p => p.type === 'text' && p.text.startsWith('Extend this video.')), 'Must prepend natural-language extension cue');

    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'Extend this video as the lantern illuminates the archway',
      previousInteractionId: extRes1.interactionId,
      ingredients: [{ type: 'image', path: refImages[1] }],
      clipDuration: 8,
      outputPath: path.join(tmpDir, 'extended_2.mp4')
    });
    const extReq2 = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1/interactions');
    assert.strictEqual(extReq2.json.previous_interaction_id, extRes1.interactionId);
    assert.strictEqual(extReq2.json.generation_config, undefined, 'video_config.task must stay omitted on previous_interaction_id extension');

    // Extension > 10s per turn rejected fail-fast
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Extend too long',
        previousInteractionId: extRes1.interactionId,
        clipDuration: 12,
        outputPath: path.join(tmpDir, 'bad_ext_12s.mp4')
      }),
      /3-10 seconds per turn/i
    );
    console.log('  [PASS] Prompt-based extension & previous_interaction_id flows verified.\n');

    // =========================================================================
    // Test 6: Regional Restriction / Empty Output Fail-Closed (No Corrupt MP4 Written)
    // =========================================================================
    console.log('Test 6: Regional restriction / empty video output fail-closed...');
    const regOut1 = path.join(tmpDir, 'regional_zero_tokens.mp4');
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'SIMULATE_REGIONAL_ZERO_TOKENS edit scene',
        sourceVideo: srcVideoWithAudio,
        clipDuration: 6,
        outputPath: regOut1
      }),
      (err) => err.code === 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT'
        && err.fatal === true
        && err.retryable === false
        && err.regionalRestricted === true
        && /EEA|Switzerland|United Kingdom/i.test(err.message)
    );
    assert.strictEqual(fs.existsSync(regOut1), false, 'Must NEVER write empty/corrupt MP4 on regional zero-token output');

    const regOut2 = path.join(tmpDir, 'regional_empty_video.mp4');
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'SIMULATE_EMPTY_VIDEO edit scene',
        clipDuration: 6,
        outputPath: regOut2
      }),
      (err) => err.code === 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT' && err.regionalRestricted === true
    );
    assert.strictEqual(fs.existsSync(regOut2), false, 'Must NEVER write empty/corrupt MP4 when video payload is absent');
    console.log('  [PASS] Regional empty-output fail-closed & zero corrupt files verified.\n');

    // =========================================================================
    // Test 7: Image Generation (Nano Banana 3 v1 vs v1beta opt-in & omit max_output_tokens)
    // =========================================================================
    console.log('Test 7: gemini-nano-banana-3 v1/v1beta routing & max_output_tokens omission...');
    // Standard 2K -> v1, omits max_output_tokens even if maxTokens passed
    const imgV1Path = path.join(tmpDir, 'nb3_v1.png');
    const imgV1Res = await gemini.generateImage({
      ...commonOpts,
      model: 'gemini-nano-banana-3',
      prompt: 'Minimalist ceramic teapot on slate table',
      imageSize: '2K',
      ratio: '16:9',
      maxTokens: 2048,
      outputPath: imgV1Path
    });
    assert.strictEqual(imgV1Res.apiVersion, 'v1');
    assert.ok(fs.existsSync(imgV1Path));
    const imgV1Req = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname.endsWith('/interactions'));
    assert.strictEqual(imgV1Req.pathname, '/v1/interactions');
    assert.strictEqual(imgV1Req.json.generation_config?.max_output_tokens, undefined, 'max_output_tokens MUST be omitted for gemini-nano-banana-3');

    // Transparent PNG / 8K / upscale / hard-mask annotations -> auto v1beta opt-in
    const imgBetaPath = path.join(tmpDir, 'nb3_beta.png');
    const imgBetaRes = await gemini.generateImage({
      ...commonOpts,
      model: 'gemini-nano-banana-3',
      prompt: 'Brass compass icon',
      background: 'transparent',
      mimeType: 'image/png',
      imageSize: '8K',
      thinkingLevel: 'high',
      maxTokens: 4096,
      outputPath: imgBetaPath
    });
    assert.strictEqual(imgBetaRes.apiVersion, 'v1beta');
    const imgBetaReq = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname.endsWith('/interactions'));
    assert.strictEqual(imgBetaReq.pathname, '/v1beta/interactions');
    assert.strictEqual(imgBetaReq.json.response_format.background, 'transparent');
    assert.strictEqual(imgBetaReq.json.response_format.mime_type, 'image/png');
    assert.strictEqual(imgBetaReq.json.response_format.image_size, '8K');
    assert.strictEqual(imgBetaReq.json.generation_config.max_output_tokens, undefined, 'max_output_tokens MUST remain omitted on v1beta NB3');

    // Hard-mask annotations auto-trigger v1beta
    const maskRes = await gemini.generateImage({
      ...commonOpts,
      model: 'gemini-nano-banana-3',
      prompt: 'Replace masked region with gold leaf',
      images: [
        { path: frameStart, annotations: [{ type: 'image_metadata', reference_type: 'base_image' }] },
        { path: frameEnd, annotations: [{ type: 'image_metadata', reference_type: 'mask' }] }
      ],
      outputPath: path.join(tmpDir, 'nb3_mask.png')
    });
    assert.strictEqual(maskRes.apiVersion, 'v1beta');

    // Invalid thinkingLevel='low' on NB3 & empty image output fail closed
    await assert.rejects(
      () => gemini.generateImage({ ...commonOpts, model: 'gemini-nano-banana-3', prompt: 'Bad thinking', thinkingLevel: 'low', outputPath: path.join(tmpDir, 'bad_tl.png') }),
      /thinking_level/i
    );
    const emptyImgPath = path.join(tmpDir, 'empty_img.png');
    await assert.rejects(
      () => gemini.generateImage({ ...commonOpts, prompt: 'SIMULATE_EMPTY_IMAGE', outputPath: emptyImgPath }),
      /empty or invalid image/i
    );
    assert.strictEqual(fs.existsSync(emptyImgPath), false, 'Empty image must not write output file');
    console.log('  [PASS] Nano Banana 3 v1/v1beta opt-in, max_output_tokens omission & fail-closed checks verified.\n');

    // =========================================================================
    // Test 8: LLM (gemini-helium default, gemini-4-neon, gemini-4-carbon) Text & Vision
    // =========================================================================
    console.log('Test 8: gemini-helium / gemini-4-neon / gemini-4-carbon text & multimodal vision...');
    const txtRes = await providers.generateText({
      ...commonOpts,
      provider: 'gemini',
      system: 'Be concise.',
      prompt: 'Summarize this scene.',
      env: SAMPLE_GEMINI_ENV
    });
    assert.strictEqual(txtRes.provider, 'gemini');
    assert.strictEqual(txtRes.model, 'gemini-helium');
    assert.strictEqual(txtRes.text, 'TEXT_OK:gemini-helium:with_sys');

    const visRes = await providers.generateText({
      ...commonOpts,
      provider: 'gemini',
      model: 'gemini-4-neon',
      prompt: 'Describe this frame',
      images: [frameStart],
      env: SAMPLE_GEMINI_ENV
    });
    assert.strictEqual(visRes.model, 'gemini-4-neon');
    assert.strictEqual(visRes.text, 'VISION_OK:gemini-4-neon:images=1');

    // Vision SSRF / symlink / max-bytes guards
    await assert.rejects(
      () => gemini.generateText({ ...commonOpts, prompt: 'SSRF', images: ['http://169.254.169.254/latest/meta-data/'] }),
      /SSRF|Refusing untrusted remote image/i
    );
    await assert.rejects(
      () => gemini.generateText({ ...commonOpts, prompt: 'Oversize', images: [frameStart], maxVisionImageBytes: 10 }),
      /exceeds size limit/i
    );
    if (process.platform !== 'win32') {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gem-outside-'));
      const allowedOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-gem-allowed-'));
      try {
        const outsidePng = path.join(outsideDir, 'secret.png');
        fs.writeFileSync(outsidePng, makeSolidPng(1, 2, 3));
        const escapingLink = path.join(allowedOnlyDir, 'escape.png');
        fs.symlinkSync(outsidePng, escapingLink);
        await assert.rejects(
          () => gemini.generateText({
            ...commonOpts,
            prompt: 'Symlink escape',
            images: [escapingLink],
            allowedRoots: [allowedOnlyDir]
          }),
          /symlink escaping/i
        );
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
        fs.rmSync(allowedOnlyDir, { recursive: true, force: true });
      }
    }
    console.log('  [PASS] Gemini LLM text, multimodal vision & path/SSRF guards verified.\n');

    // =========================================================================
    // Test 9: 429/503 Retry/Backoff, Header-Only Auth, Key Redaction & SSRF Refusal
    // =========================================================================
    console.log('Test 9: 429/503 retries, header-only key, error redaction & SSRF baseUrl lock...');
    transientQueue.push(
      { status: 429, retryAfter: '0.01' },
      { status: 503 }
    );
    const retriedRes = await gemini.generateText({
      ...commonOpts,
      model: 'gemini-4-carbon',
      prompt: 'Retry resilience check'
    });
    assert.strictEqual(retriedRes.text, 'TEXT_OK:gemini-4-carbon:no_sys');

    // API key redaction when server returns 401 echoing key
    const badSecretKey = ['AIza', 'SyBadEchoSecretKey00000000000000000'].join('');
    await assert.rejects(
      () => gemini.generateText({
        ...commonOpts,
        apiKey: badSecretKey,
        prompt: 'Auth fail check'
      }),
      (err) => err.code === 'PROVIDER_AUTH_ERROR'
        && err.status === 401
        && err.fatal === true
        && !err.message.includes(badSecretKey)
        && err.message.includes('[REDACTED]')
    );

    // Missing API key fails fast
    await assert.rejects(
      () => gemini.generateText({ baseUrl: mockBaseUrl, apiKey: '', env: {}, prompt: 'No key' }),
      (err) => err.code === 'PROVIDER_AUTH_ERROR' && err.fatal === true
    );

    // SSRF: non-default remote base URL & metadata IP refused
    for (const badBase of ['https://evil.example.com', 'http://169.254.169.254', 'http://10.0.0.5:8080', 'file:///etc/passwd']) {
      assert.throws(
        () => gemini.validateBaseUrl(badBase),
        (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true,
        `Must block non-default baseUrl: ${badBase}`
      );
    }
    // Cross-origin x-goog-upload-url rejected during resumable upload
    forceBadUploadUrl = 'https://evil.example.com/steal-key';
    await assert.rejects(
      () => gemini.uploadGeminiFile(frameStart, commonOpts),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    // Untrusted https://.../files/... URLs must NEVER be mistaken for trusted Gemini File URIs
    await assert.rejects(
      () => gemini.generateVideo({ ...commonOpts, prompt: 'Evil file URI', firstFrame: 'https://evil.example.com/files/pwned', outputPath: path.join(tmpDir, 'bad_uri.mp4') }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    await assert.rejects(
      () => gemini.generateText({ ...commonOpts, prompt: 'Evil vision URI', images: ['https://evil.example.com/files/pwned'] }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    console.log('  [PASS] Retry/backoff, redaction, missing-key & SSRF guards verified.\n');

    // =========================================================================
    // Test 10: Full Storyboard Validation, Pure-Headless renderStoryboard (0 CDP calls), Doctor & CLI
    // =========================================================================
    console.log('Test 10: Storyboard validator, renderStoryboard pure headless (0 CDP), doctor & ./videogen providers...');
    const geminiSb = {
      project_name: 'gemini_headless_demo',
      provider: 'gemini',
      model: 'gemini-omni-1.2-flash',
      aspect_ratio: '16:9',
      resolution: '720p',
      shots: [
        {
          id: 'shot_01',
          duration_seconds: 8,
          first_frame: frameStart,
          last_frame: frameEnd,
          prompt: 'Smooth cinematic dolly transition across sunlit courtyard'
        },
        {
          id: 'shot_02',
          duration_seconds: 6,
          extend_from: srcVideoWithAudio,
          strip_audio: true,
          ingredients: [{ type: 'image', path: refImages[0] }],
          prompt: 'Continue the scene with gentle footsteps and wind chimes'
        }
      ]
    };

    const sbValidation = validateStoryboard(geminiSb);
    assert.strictEqual(sbValidation.valid, true, `Gemini storyboard must validate cleanly: ${sbValidation.errors.join('; ')}`);

    // Path traversal in new shot fields must be rejected by validator
    const badSb = {
      project_name: 'bad_trav',
      shots: [{ id: 's1', first_frame: '../../etc/passwd', prompt: 'x' }]
    };
    assert.strictEqual(validateStoryboard(badSb).valid, false, 'Validator must reject path traversal in first_frame');

    assert.strictEqual(providers.storyboardRequiresBridge(geminiSb), false, 'Gemini storyboard must NOT require Chrome CDP bridge');
    assert.deepStrictEqual(providers.getRequiredBridgeTabs(geminiSb), [], 'Gemini storyboard must require 0 CDP tabs');

    const renderRes = await providers.renderStoryboard(geminiSb, {
      ...commonOpts,
      rendersDir: path.join(tmpDir, 'renders_headless'),
      env: SAMPLE_GEMINI_ENV
    });
    assert.strictEqual(renderRes.failedCount, 0);
    assert.strictEqual(renderRes.results.length, 2);
    assert.strictEqual(renderRes.results[0].status, 'rendered');
    assert.strictEqual(renderRes.results[1].status, 'rendered');
    assert.strictEqual(bridgeCallCount, 0, 'ZERO Chrome CDP bridge calls allowed for headless Gemini renders');

    // Second render hits cache without issuing new Gemini Interactions requests
    const interactionsBeforeCache = recordedRequests.filter(r => r.method === 'POST' && r.pathname === '/v1/interactions').length;
    const cachedRes = await providers.renderStoryboard(geminiSb, {
      ...commonOpts,
      rendersDir: path.join(tmpDir, 'renders_headless'),
      env: SAMPLE_GEMINI_ENV
    });
    assert.strictEqual(cachedRes.results[0].status, 'cached');
    assert.strictEqual(cachedRes.results[1].status, 'cached');
    const interactionsAfterCache = recordedRequests.filter(r => r.method === 'POST' && r.pathname === '/v1/interactions').length;
    assert.strictEqual(interactionsAfterCache, interactionsBeforeCache, 'Cached Gemini shots must not re-call Interactions API');

    // Resuming a fully cached Gemini storyboard without GEMINI_API_KEY must skip cached shots cleanly
    const cachedNoKeyRes = await providers.renderStoryboard(geminiSb, {
      baseUrl: mockBaseUrl,
      rendersDir: path.join(tmpDir, 'renders_headless'),
      env: {}
    });
    assert.strictEqual(cachedNoKeyRes.failedCount, 0);
    assert.strictEqual(cachedNoKeyRes.results[0].status, 'cached');
    assert.strictEqual(cachedNoKeyRes.results[1].status, 'cached');

    // Partially cached storyboard with an uncached shot and missing key must still fail fast upfront
    const partialSb = {
      ...geminiSb,
      shots: [
        geminiSb.shots[0],
        { id: 'shot_03_uncached', duration_seconds: 6, prompt: 'Fresh uncached shot' }
      ]
    };
    await assert.rejects(
      () => providers.renderStoryboard(partialSb, {
        baseUrl: mockBaseUrl,
        rendersDir: path.join(tmpDir, 'renders_headless'),
        env: {}
      }),
      (err) => err.code === 'PROVIDER_AUTH_ERROR' && err.fatal === true
    );

    // =========================================================================
    // Test 11: v1 File URI Download, :download?alt=media, Malformed URI, v1/files Name & Credentials
    // =========================================================================
    console.log('Test 11: /v1/files download, :download missing ?alt=media, malformed URI, v1/files name & credential rejection...');
    const v1UriOut = path.join(tmpDir, 'out_v1_uri.mp4');
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'SIMULATE_V1_FILE_URI ocean horizon',
      clipDuration: 6,
      outputPath: v1UriOut
    });
    assert.ok(fs.existsSync(v1UriOut), 'Video output from /v1/files/<id> URI must download bytes, not metadata JSON');
    const lastV1DlReq = [...recordedRequests].reverse().find(r => r.method === 'GET' && r.pathname.startsWith('/v1/files/') && r.pathname.endsWith(':download'));
    assert.ok(lastV1DlReq && lastV1DlReq.search.includes('alt=media'), 'Download URL for /v1/files/<id> must append :download?alt=media');

    const dlNoAltOut = path.join(tmpDir, 'out_dl_no_alt.mp4');
    await gemini.generateVideo({
      ...commonOpts,
      prompt: 'SIMULATE_DOWNLOAD_NO_ALT_URI sunrise cliffs',
      clipDuration: 6,
      outputPath: dlNoAltOut
    });
    assert.ok(fs.existsSync(dlNoAltOut), 'Video output from :download URI missing ?alt=media must append alt=media');

    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'SIMULATE_MALFORMED_VIDEO_URI broken uri',
        clipDuration: 6,
        outputPath: path.join(tmpDir, 'bad_malformed_uri.mp4')
      }),
      (err) => err.code === 'PROVIDER_INVALID_RESPONSE' && err.provider === 'gemini'
    );

    forceUploadFileNamePrefix = 'v1/';
    const v1Uploaded = await gemini.uploadGeminiFile(frameStart, commonOpts);
    assert.ok(v1Uploaded.name.startsWith('files/'), `v1/files/<id> must normalize to files/<id>, got ${v1Uploaded.name}`);
    assert.strictEqual(await gemini.deleteGeminiFile(`v1/${v1Uploaded.name}`, commonOpts), true);

    forceUploadUriOverride = `http://user:pass@127.0.0.1:${mockServer.address().port}/v1beta/files/credleak`;
    await assert.rejects(
      () => gemini.uploadGeminiFile(frameStart, commonOpts),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );

    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Credentialed URI firstFrame',
        firstFrame: 'https://user:pass@generativelanguage.googleapis.com/v1beta/files/abc123',
        outputPath: path.join(tmpDir, 'bad_cred_ff.mp4')
      }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    await assert.rejects(
      () => gemini.generateImage({
        ...commonOpts,
        prompt: 'Credentialed URI image',
        images: [{ uri: 'https://user:pass@generativelanguage.googleapis.com/v1beta/files/abc123' }],
        outputPath: path.join(tmpDir, 'bad_cred_img.png')
      }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    console.log('  [PASS] v1/v1beta File URI download, normalization & credential rejection verified.\n');

    // =========================================================================
    // Test 12: generateText Multi-Turn Role Preservation & Array System Messages
    // =========================================================================
    console.log('Test 12: generateText multi-turn roles (user/model) & array-valued system messages...');
    await gemini.generateText({
      ...commonOpts,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Rule A.' }, { type: 'text', text: 'Rule B.' }] },
        { role: 'user', content: 'My name is Ada.' },
        { role: 'assistant', content: 'Hello Ada!' },
        { role: 'user', content: [{ type: 'text', text: 'Describe this frame' }, { type: 'image', path: frameStart }] }
      ]
    });
    const multiTurnReq = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1/interactions');
    assert.strictEqual(multiTurnReq.json.system_instruction, 'Rule A.\nRule B.');
    assert.ok(Array.isArray(multiTurnReq.json.input) && multiTurnReq.json.input.length === 3, 'Multi-turn messages must emit 3 turn objects');
    assert.deepStrictEqual(multiTurnReq.json.input[0], { role: 'user', content: 'My name is Ada.' });
    assert.deepStrictEqual(multiTurnReq.json.input[1], { role: 'model', content: 'Hello Ada!' });
    assert.strictEqual(multiTurnReq.json.input[2].role, 'user');
    assert.ok(Array.isArray(multiTurnReq.json.input[2].content) && multiTurnReq.json.input[2].content.length === 2);
    assert.strictEqual(multiTurnReq.json.input[2].content[0].type, 'text');
    assert.strictEqual(multiTurnReq.json.input[2].content[1].type, 'image');
    console.log('  [PASS] Multi-turn role boundaries and array system content verified.\n');

    // =========================================================================
    // Test 13: Mid-Body Stream Deadline Timeout Guards
    // =========================================================================
    console.log('Test 13: Deadline AbortController aborts mid-body stalls in JSON, upload & download...');
    stallNextJsonBody = true;
    await assert.rejects(
      () => gemini.generateText({ ...commonOpts, prompt: 'Stalled JSON body', timeoutMs: 120, maxRetries: 0 }),
      (err) => err.code === 'PROVIDER_TIMEOUT' && err.provider === 'gemini'
    );

    stallNextUploadStartErrorBody = true;
    await assert.rejects(
      () => gemini.uploadGeminiFile(frameStart, { ...commonOpts, timeoutMs: 120, maxRetries: 0 }),
      (err) => err.code === 'PROVIDER_TIMEOUT' && err.provider === 'gemini'
    );

    stallNextDownloadBody = true;
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'Stalled media download body',
        clipDuration: 6,
        timeoutMs: 250,
        maxRetries: 0,
        outputPath: path.join(tmpDir, 'stalled_dl.mp4')
      }),
      (err) => err.code === 'PROVIDER_TIMEOUT' && err.provider === 'gemini'
    );
    console.log('  [PASS] Mid-body deadline aborts verified across JSON, upload start, and download streams.\n');

    // =========================================================================
    // Test 14: Shared-Boundary SSRF Classification for Local Media Inputs
    // =========================================================================
    console.log('Test 14: Untrusted URLs in extend_from, source_video, { path } & uploadGeminiFile fail closed as PROVIDER_SSRF_BLOCKED...');
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'SSRF extend_from',
        extendFrom: 'https://evil.example.com/clip.mp4',
        clipDuration: 6,
        outputPath: path.join(tmpDir, 'ssrf_ext.mp4')
      }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'SSRF source_video',
        sourceVideo: 'http://169.254.169.254/latest/meta-data/',
        clipDuration: 6,
        outputPath: path.join(tmpDir, 'ssrf_src.mp4')
      }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    await assert.rejects(
      () => gemini.generateImage({
        ...commonOpts,
        prompt: 'SSRF object path',
        images: [{ path: 'https://evil.example.com/secret.png' }],
        outputPath: path.join(tmpDir, 'ssrf_obj_img.png')
      }),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    await assert.rejects(
      () => gemini.uploadGeminiFile('https://evil.example.com/secret.png', commonOpts),
      (err) => err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    console.log('  [PASS] Shared-boundary SSRF fail-closed classification verified.\n');

    // =========================================================================
    // Test 15: computeShotContentHash Coverage for Gemini Image & Video Options
    // =========================================================================
    console.log('Test 15: computeShotContentHash invalidates on Gemini image/video options & stays backward-compatible...');
    const baseImgShot = { id: 'img_01', image_prompt: 'Ceramic bowl on oak table' };
    const hImgBase = helpers.computeShotContentHash(baseImgShot, {
      isShotImage: true,
      resolution: '1080p',
      ratio: '16:9',
      provider: 'gemini',
      model: 'gemini-nano-banana-3'
    });
    const hImgNoRes = helpers.computeShotContentHash(baseImgShot, {
      isShotImage: true,
      ratio: '16:9',
      provider: 'gemini',
      model: 'gemini-nano-banana-3'
    });
    assert.strictEqual(hImgBase, hImgNoRes, 'Default 1080p resolution must not alter legacy image hashes');

    const imgVariants = [
      { ...baseImgShot, image_size: '2K' },
      { ...baseImgShot, resolution: '4k' },
      { ...baseImgShot, background: 'transparent' },
      { ...baseImgShot, mime_type: 'image/png' },
      { ...baseImgShot, thinking_level: 'high' },
      { ...baseImgShot, image_config: { task: 'upscale' } },
      { ...baseImgShot, task: 'svg_layering' },
      { ...baseImgShot, images: [frameStart] },
      { ...baseImgShot, images: [{ path: frameStart, annotations: [{ type: 'image_metadata', reference_type: 'mask' }] }] }
    ];
    for (const variant of imgVariants) {
      const hVar = helpers.computeShotContentHash(variant, {
        isShotImage: true,
        resolution: variant.resolution || '1080p',
        ratio: '16:9',
        provider: 'gemini',
        model: 'gemini-nano-banana-3'
      });
      assert.notStrictEqual(hVar, hImgBase, `Image hash must change for option set: ${JSON.stringify(variant)}`);
    }

    const baseVidShot = { id: 'vid_01', prompt: 'Tracking shot through bamboo grove' };
    const hVidBase = helpers.computeShotContentHash(baseVidShot, {
      isShotImage: false,
      resolution: '720p',
      ratio: '16:9',
      clipDuration: 8,
      provider: 'gemini',
      model: 'gemini-omni-1.2-flash'
    });
    const hVidTask = helpers.computeShotContentHash({ ...baseVidShot, video_task: 'edit' }, {
      isShotImage: false,
      resolution: '720p',
      ratio: '16:9',
      clipDuration: 8,
      provider: 'gemini',
      model: 'gemini-omni-1.2-flash'
    });
    assert.notStrictEqual(hVidTask, hVidBase, 'Video hash must change when shot.video_task changes');

    // End-to-end cache invalidation in renderStoryboard when Gemini image shot background changes
    const imgCacheDir = path.join(tmpDir, 'renders_img_cache');
    const imgSb1 = {
      project_name: 'gemini_img_cache_test',
      provider: 'gemini',
      render_mode: 'image',
      model: 'gemini-nano-banana-3',
      shots: [{ id: 'shot_img_01', image_prompt: 'Minimalist glass vase', image_size: '2K' }]
    };
    const imgRun1 = await providers.renderStoryboard(imgSb1, { ...commonOpts, rendersDir: imgCacheDir, env: SAMPLE_GEMINI_ENV });
    assert.strictEqual(imgRun1.results[0].status, 'rendered');
    const imgRun2 = await providers.renderStoryboard(imgSb1, { ...commonOpts, rendersDir: imgCacheDir, env: SAMPLE_GEMINI_ENV });
    assert.strictEqual(imgRun2.results[0].status, 'cached');
    const imgSbChanged = {
      ...imgSb1,
      shots: [{ ...imgSb1.shots[0], background: 'transparent', mime_type: 'image/png' }]
    };
    const imgRun3 = await providers.renderStoryboard(imgSbChanged, { ...commonOpts, rendersDir: imgCacheDir, env: SAMPLE_GEMINI_ENV });
    assert.strictEqual(imgRun3.results[0].status, 'rendered', 'Changing shot.background/mime_type must invalidate cached image');
    console.log('  [PASS] Gemini image/video shot cache hash coverage & end-to-end invalidation verified.\n');

    // =========================================================================
    // Test 16: Nullable Alias Fields Do Not Mask Fallbacks in Cache Hash or Validation
    // =========================================================================
    console.log('Test 16: Explicit null fields must not mask fallback aliases in computeShotContentHash & gemini...');
    const hImgNullShotRes = helpers.computeShotContentHash(
      { id: 'img_null_res', image_prompt: 'Ceramic bowl', resolution: null },
      { isShotImage: true, resolution: '4k', ratio: '16:9', provider: 'gemini', model: 'gemini-nano-banana-3' }
    );
    const hImg4kShotRes = helpers.computeShotContentHash(
      { id: 'img_null_res', image_prompt: 'Ceramic bowl', resolution: '4k' },
      { isShotImage: true, resolution: '4k', ratio: '16:9', provider: 'gemini', model: 'gemini-nano-banana-3' }
    );
    const hImg1080p = helpers.computeShotContentHash(
      { id: 'img_null_res', image_prompt: 'Ceramic bowl' },
      { isShotImage: true, resolution: '1080p', ratio: '16:9', provider: 'gemini', model: 'gemini-nano-banana-3' }
    );
    assert.strictEqual(hImgNullShotRes, hImg4kShotRes, 'shot.resolution: null must fall back to storyboard resolution "4k" in image cache hash');
    assert.notStrictEqual(hImgNullShotRes, hImg1080p, 'Storyboard 4k resolution must differ from 1080p even when shot.resolution is null');

    const hVidNullSourceAlias = helpers.computeShotContentHash(
      { id: 'vid_alias', prompt: 'Edit clip', source_video: null, video: srcVideoWithAudio },
      { isShotImage: false, resolution: '720p', ratio: '16:9', clipDuration: 6, provider: 'gemini', model: 'gemini-omni-1.2-flash' }
    );
    const hVidDirectSource = helpers.computeShotContentHash(
      { id: 'vid_alias', prompt: 'Edit clip', source_video: srcVideoWithAudio },
      { isShotImage: false, resolution: '720p', ratio: '16:9', clipDuration: 6, provider: 'gemini', model: 'gemini-omni-1.2-flash' }
    );
    const hVidNoSource = helpers.computeShotContentHash(
      { id: 'vid_alias', prompt: 'Edit clip', source_video: null },
      { isShotImage: false, resolution: '720p', ratio: '16:9', clipDuration: 6, provider: 'gemini', model: 'gemini-omni-1.2-flash' }
    );
    assert.strictEqual(hVidNullSourceAlias, hVidDirectSource, 'shot.source_video: null must fall back to shot.video in video cache hash');
    assert.notStrictEqual(hVidNullSourceAlias, hVidNoSource, 'shot.video must not be dropped from hash when shot.source_video is null');

    // validateRequest must NOT skip validateVideoContract checks on shot.video when shot.source_video is null
    assert.throws(
      () => gemini.validateRequest({
        ...commonOpts,
        modality: 'video',
        shot: { id: 'vid_long_alias', source_video: null, video: srcVideoLong, duration_seconds: 6 }
      }),
      /<= 10 seconds/i,
      'shot.source_video: null must not bypass >10s pre-flight check on shot.video'
    );
    assert.throws(
      () => gemini.validateVideoContract({
        ...commonOpts,
        shot: { id: 'vid_dur_alias', duration_seconds: null, duration: 16 }
      }),
      /between 3 and 15/i,
      'shot.duration_seconds: null must not mask shot.duration in validateVideoContract'
    );

    // usage_metadata { total_output_tokens: null, output_tokens: 0 } must still fail closed as regional empty output
    await assert.rejects(
      () => gemini.generateVideo({
        ...commonOpts,
        prompt: 'SIMULATE_NULL_TOTAL_ZERO_OUTPUT_TOKENS test',
        clipDuration: 6,
        outputPath: path.join(tmpDir, 'null_total_zero_out.mp4')
      }),
      (err) => err.code === 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT' && err.fatal === true && err.regionalRestricted === true
    );

    // generateImage with options.background: null / mimeType: null must fall back to shot.background / shot.mime_type
    const nullOptsImgRes = await gemini.generateImage({
      ...commonOpts,
      prompt: 'Transparent ceramic cup',
      background: null,
      mimeType: null,
      shot: { background: 'transparent', mime_type: 'image/png' },
      outputPath: path.join(tmpDir, 'null_opts_img.png')
    });
    assert.strictEqual(nullOptsImgRes.apiVersion, 'v1beta', 'options.background/mimeType null must fall back to shot fields and opt into v1beta');
    const nullOptsImgReq = [...recordedRequests].reverse().find(r => r.method === 'POST' && r.pathname === '/v1beta/interactions');
    assert.strictEqual(nullOptsImgReq.json.response_format.background, 'transparent');
    assert.strictEqual(nullOptsImgReq.json.response_format.mime_type, 'image/png');
    console.log('  [PASS] Null-safe fallback resolution across cache hashes, contract validation, token checks & image options verified.\n');

    // doctor.checkOptionalProviders & ./videogen providers list gemini cleanly and never print GEMINI_API_KEY
    const docHealthConfigured = await doctor.checkOptionalProviders({ silent: true, env: SAMPLE_GEMINI_ENV });
    assert.strictEqual(docHealthConfigured.gemini.configured, true);
    assert.strictEqual(docHealthConfigured.gemini.ready, true);
    assert.ok(!JSON.stringify(docHealthConfigured.gemini).includes(SAMPLE_GEMINI_KEY), 'doctor health must never leak GEMINI_API_KEY');

    const docHealthUnconf = await doctor.checkOptionalProviders({ silent: true, env: {} });
    assert.strictEqual(docHealthUnconf.gemini.configured, false);
    assert.strictEqual(docHealthUnconf.gemini.status, 'unconfigured');

    const cliOut = execFileSync(process.execPath, [path.join(config.PROJECT_DIR, 'videogen'), 'providers'], {
      encoding: 'utf8',
      env: { ...process.env, ...SAMPLE_GEMINI_ENV }
    });
    assert.ok(cliOut.includes('gemini'), './videogen providers must list gemini');
    assert.ok(!cliOut.includes(SAMPLE_GEMINI_KEY), './videogen providers must NEVER print GEMINI_API_KEY');

    // Final global assertions across all recorded loopback requests
    assert.ok(recordedRequests.length > 0);
    for (const r of recordedRequests) {
      assert.ok(!r.search.includes('key=') && !r.search.includes(SAMPLE_GEMINI_KEY), `Found key leak in query string: ${r.pathname}${r.search}`);
      if (r.json) assertNoDeprecatedTags(r.json);
    }
    assert.strictEqual(bridgeCallCount, 0, 'Total Chrome CDP bridge calls must remain 0');
    console.log('  [PASS] Storyboard validator, headless renderStoryboard (0 CDP), caching, doctor & CLI verified.\n');

    console.log('=== ALL GEMINI PROVIDER TESTS PASSED ===');
  } finally {
    bridge.ensureBridge = originalEnsureBridge;
    if (mockServer) {
      if (typeof mockServer.closeAllConnections === 'function') mockServer.closeAllConnections();
      await new Promise(resolve => mockServer.close(resolve));
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});

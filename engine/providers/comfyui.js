'use strict';

/**
 * Native loopback ComfyUI API adapter. Only exported API-format workflow
 * graphs are accepted. Never forwards credentials, follows redirects, or
 * repeats a POST /prompt whose outcome may be unknown.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const lifecycle = require('../lifecycle');
const { probeImageStream, probeVideoStream } = require('../compositor');
const helpers = require('./helpers');

const DEFAULT_URL = 'http://127.0.0.1:8188';
const DEFAULT_TIMEOUT_MS = 600000;
const DEFAULT_MAX_BYTES = 250 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

function error(message, code = 'COMFYUI_CONFIG_ERROR') {
  return helpers.createProviderError(message, { code, provider: 'comfyui', fatal: true, retryable: false });
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateEndpoint(raw = DEFAULT_URL) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw error('COMFYUI_URL must be a valid loopback HTTP(S) origin.');
  }
  if (!['http:', 'https:'].includes(url.protocol) ||
      !(/^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/.test(url.hostname)) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw error('COMFYUI_URL must be a loopback HTTP(S) origin without credentials, path, query or fragment.', 'PROVIDER_SSRF_BLOCKED');
  }
  // Canonicalize localhost to a literal loopback address so DNS is never
  // involved in the actual request. IPv6 callers can use [::1].
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.origin;
}

function setting(options, key) {
  const shot = options.shot || {};
  const sb = options.storyboard || {};
  return shot[key] ?? shot.visuals?.[key] ?? sb[key] ?? sb.visuals?.[key];
}

/** Use an explicitly configured environment path, or a path inside the user's project. */
function readWorkflow(options) {
  const env = options.env || process.env;
  const fromStoryboard = setting(options, 'comfyui_workflow');
  const raw = fromStoryboard ?? env.COMFYUI_WORKFLOW;
  if (typeof raw !== 'string' || !raw.trim() || path.extname(raw.trim()).toLowerCase() !== '.json') {
    throw error('Set shot.comfyui_workflow, visuals.comfyui_workflow, or COMFYUI_WORKFLOW to an exported API-format workflow JSON.');
  }

  const projectDir = options.projectDir || config.PROJECT_DIR;
  const sbDir = options.sbPath ? path.dirname(path.resolve(options.sbPath)) : projectDir;
  const candidates = path.isAbsolute(raw.trim()) ? [path.resolve(raw.trim())] :
    (fromStoryboard === undefined ? [path.resolve(projectDir, raw.trim())] :
      [path.resolve(sbDir, raw.trim()), path.resolve(projectDir, raw.trim())]);
  const resolved = candidates.find(candidate => fs.existsSync(candidate));
  if (!resolved) throw error('Configured ComfyUI workflow JSON was not found.');

  try {
    const real = fs.realpathSync(resolved);
    if (fromStoryboard !== undefined && ![projectDir, sbDir].some(root => {
      const realRoot = fs.realpathSync(root);
      return config.isPathContained(realRoot, real);
    })) {
      throw error('Storyboard ComfyUI workflow must be inside the project or storyboard directory.');
    }
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) throw error('ComfyUI workflow must be a JSON file of at most 4 MiB.');
    const bytes = fs.readFileSync(real);
    if (bytes.length > MAX_JSON_BYTES) throw error('ComfyUI workflow must be a JSON file of at most 4 MiB.');
    return JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    if (err.code === 'COMFYUI_CONFIG_ERROR') throw err;
    throw error('Cannot read the configured ComfyUI workflow as JSON.');
  }
}

function prepareRequest(options = {}) {
  const env = options.env || process.env;
  const origin = validateEndpoint(env.COMFYUI_URL || DEFAULT_URL);
  const shot = options.shot || {};
  if ([options.firstFrame, options.lastFrame, options.extendFrom, options.sourceVideo,
      options.previousInteractionId, shot.first_frame, shot.last_frame, shot.extend_from,
      shot.source_video, shot.video, shot.previous_interaction_id, shot.reference_video,
      options.first_frame, options.last_frame, options.extend_from, options.source_video,
      options.previous_interaction_id, options.stripAudio, shot.strip_audio].some(Boolean) ||
      [options.ingredients, options.images, shot.ingredients, shot.characters, shot.images]
        .some(value => Array.isArray(value) && value.length > 0)) {
    throw error('ComfyUI adapter supports prompt-based generation only. Configure input media in the local workflow; storyboard reference media or strip_audio options are not supported yet.');
  }
  const workflow = readWorkflow(options);
  if (!isObject(workflow) || !Object.keys(workflow).length ||
      !Object.values(workflow).every(node => isObject(node) &&
        typeof node.class_type === 'string' && isObject(node.inputs))) {
    throw error('ComfyUI requires an API-format graph (Export API), not the UI workflow format.');
  }
  const outputNode = setting(options, 'comfyui_output_node');
  if (outputNode !== undefined && (!['number', 'string'].includes(typeof outputNode) ||
      !Object.hasOwn(workflow, String(outputNode)))) {
    throw error('comfyui_output_node must identify a node in the workflow graph.');
  }

  const prompt = String(options.prompt ?? options.shot?.image_prompt ??
    options.shot?.flow_prompt ?? options.shot?.prompt ?? '');
  const seed = options.shot?.seed ?? Number.parseInt(crypto.createHash('sha256')
    .update(JSON.stringify([prompt, options.shot?.id || ''])).digest('hex').slice(0, 8), 16);
  const duration = options.clipDuration ?? options.shot?.duration_sec ?? options.shot?.duration_seconds ?? options.shot?.duration;
  let promptUsed = false;
  function fill(value) {
    if (typeof value === 'string') {
      if (value === '{{seed}}') {
        if (!Number.isSafeInteger(seed) || seed < 0) throw error('ComfyUI seed must be a non-negative safe integer.');
        return seed;
      }
      if (value === '{{duration_sec}}') {
        if (!Number.isFinite(duration) || duration <= 0) throw error('ComfyUI duration_sec placeholder needs a positive duration.');
        return duration;
      }
      if (value === '{{ratio}}') return options.ratio || options.shot?.aspect_ratio || options.shot?.ratio || '16:9';
      if (value === '{{resolution}}') return options.resolution || options.shot?.resolution || '1080p';
      if (value.includes('{{prompt}}')) {
        promptUsed = true;
        return value.replaceAll('{{prompt}}', () => prompt);
      }
    }
    if (Array.isArray(value)) return value.map(fill);
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry)]));
    return value;
  }
  const graph = Object.fromEntries(Object.entries(workflow).map(([id, node]) => [
    id, { ...node, inputs: fill(node.inputs) }
  ]));
  if (!promptUsed) throw error('Place {{prompt}} in a workflow node input so the storyboard prompt is used.');

  const cacheKey = crypto.createHash('sha256').update(JSON.stringify([origin, graph, outputNode ?? null])).digest('hex');
  return { origin, graph, outputNode: outputNode === undefined ? null : String(outputNode), cacheKey };
}

function positiveInteger(raw, fallback, label) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647) throw error(`${label} must be a positive integer up to 2147483647.`);
  return value;
}

async function requestBytes(origin, endpoint, { method = 'GET', payload, fetchFn = fetch, deadline, maxBytes = MAX_JSON_BYTES }) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw error('ComfyUI request timed out.', 'COMFYUI_TIMEOUT');
  try {
    const response = await fetchFn(new URL(endpoint, origin), {
      method, redirect: 'error', signal: AbortSignal.timeout(remaining),
      ...(payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {})
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw error(`ComfyUI HTTP ${response.status} for ${method}.`, 'COMFYUI_HTTP_ERROR');
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel();
      throw error('ComfyUI response exceeds configured byte limit.', 'COMFYUI_RESPONSE_TOO_LARGE');
    }
    const chunks = [];
    let size = 0;
    // Native fetch's timeout also covers the streamed response body.
    for await (const chunk of response.body || []) {
      size += chunk.length;
      if (size > maxBytes) throw error('ComfyUI response exceeds configured byte limit.', 'COMFYUI_RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, size);
  } catch (err) {
    if (err.provider === 'comfyui') throw err;
    if (Date.now() >= deadline || err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw error('ComfyUI request timed out.', 'COMFYUI_TIMEOUT');
    }
    throw error('ComfyUI connection failed or returned a redirect. POST requests are not retried.', 'COMFYUI_HTTP_ERROR');
  }
}

async function requestJson(origin, endpoint, options) {
  const bytes = await requestBytes(origin, endpoint, options);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw error('ComfyUI returned invalid JSON.', 'COMFYUI_INVALID_RESPONSE');
  }
}

function selectOutput(history, modality, nodeId) {
  const ext = modality === 'image' ? '.png' : '.mp4';
  const matches = [];
  const outputs = isObject(history.outputs) ? history.outputs : {};
  for (const [id, output] of Object.entries(outputs)) {
    if (nodeId !== null && id !== nodeId) continue;
    for (const key of ['images', 'gifs', 'videos']) {
      for (const file of Array.isArray(output?.[key]) ? output[key] : []) {
        if (file?.type === 'output' && typeof file.filename === 'string' &&
            path.extname(file.filename).toLowerCase() === ext) {
          matches.push(file);
        }
      }
    }
  }
  if (matches.length !== 1) {
    throw error(`Expected exactly one saved ${ext} output; set comfyui_output_node and use a single-output workflow.`, 'COMFYUI_OUTPUT_ERROR');
  }
  const file = matches[0];
  const rawSubfolder = file.subfolder ?? '';
  const subfolder = typeof rawSubfolder === 'string' ? rawSubfolder.replace(/\\/g, '/') : null;
  if (!file.filename || /[/\\:\x00]/.test(file.filename) || /^\.{1,2}$/.test(file.filename) ||
      subfolder === null || subfolder.startsWith('/') || /[:\x00]/.test(subfolder) ||
      subfolder.split('/').some(part => part === '..')) {
    throw error('ComfyUI returned an unsafe output path.', 'PROVIDER_SSRF_BLOCKED');
  }
  return '/view?' + new URLSearchParams({ filename: file.filename, subfolder, type: 'output' }).toString();
}

async function generate(modality, options) {
  const env = options.env || process.env;
  const prepared = options.preparedRequest || prepareRequest(options);
  const timeout = positiveInteger(options.timeoutMs ?? env.COMFYUI_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 'COMFYUI_TIMEOUT_MS');
  const pollMs = positiveInteger(options.pollIntervalMs, 1000, 'pollIntervalMs');
  const maxBytes = positiveInteger(env.COMFYUI_MAX_MEDIA_BYTES, DEFAULT_MAX_BYTES, 'COMFYUI_MAX_MEDIA_BYTES');
  const requestOptions = { deadline: Date.now() + timeout, fetchFn: options.fetchFn || fetch };
  const origin = validateEndpoint(prepared.origin);
  const extension = modality === 'image' ? '.png' : '.mp4';
  if (typeof options.outputPath !== 'string' || path.extname(options.outputPath).toLowerCase() !== extension) {
    throw error(`ComfyUI ${modality} output path must end in ${extension}.`);
  }

  const ack = await requestJson(origin, '/prompt', {
    ...requestOptions, method: 'POST', payload: { prompt: prepared.graph, client_id: crypto.randomUUID() }
  });
  if (!ack || typeof ack.prompt_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(ack.prompt_id) || ack.error ||
      (isObject(ack.node_errors) && Object.keys(ack.node_errors).length)) {
    throw error('ComfyUI did not accept the workflow prompt.', 'COMFYUI_INVALID_RESPONSE');
  }
  let history;
  for (;;) {
    const data = await requestJson(origin, '/history/' + encodeURIComponent(ack.prompt_id), requestOptions);
    history = data?.[ack.prompt_id];
    if (history) {
      if (history.status?.status_str !== 'success' || history.status?.completed !== true) {
        throw error('ComfyUI workflow execution did not complete successfully.', 'COMFYUI_EXECUTION_ERROR');
      }
      break;
    }
    if (Date.now() >= requestOptions.deadline) throw error('ComfyUI workflow timed out.', 'COMFYUI_TIMEOUT');
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, requestOptions.deadline - Date.now())));
  }

  const bytes = await requestBytes(origin, selectOutput(history, modality, prepared.outputNode), { ...requestOptions, maxBytes });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-comfyui-'));
  try {
    const tmpFile = path.join(tmp, 'media' + extension);
    fs.writeFileSync(tmpFile, bytes);
    const probe = modality === 'image' ? probeImageStream(tmpFile) : probeVideoStream(tmpFile, { minBytes: 1000 });
    if (!probe.valid || (modality === 'image' && probe.codec !== 'png') ||
        (modality === 'video' && bytes.subarray(4, 8).toString() !== 'ftyp')) {
      throw error(`ComfyUI output is not a valid ${extension} file.`, 'COMFYUI_OUTPUT_ERROR');
    }
    const seen = modality === 'image' ? options.seenHashes : options.seenVideoHashes;
    const hash = crypto.createHash('md5').update(bytes).digest('hex');
    if (seen?.has(hash)) throw error('ComfyUI output repeats another shot. Change the prompt or seed.', 'COMFYUI_DUPLICATE_OUTPUT');
    lifecycle.writeFileAtomically(options.outputPath, bytes);
    seen?.add(hash);
    return { file: options.outputPath, provider: 'comfyui', prompt_id: ack.prompt_id };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function healthCheck(options = {}) {
  const env = options.env || process.env;
  let origin;
  try {
    origin = validateEndpoint(env.COMFYUI_URL || DEFAULT_URL);
  } catch (err) {
    return { id: 'comfyui', configured: false, ready: false, status: 'invalid_config', detail: err.message };
  }
  try {
    const data = await requestJson(origin, '/system_stats', { deadline: Date.now() + 1500, fetchFn: options.fetchFn || fetch });
    if (!isObject(data) || !isObject(data.system)) throw error('ComfyUI system_stats returned unexpected data.');
    return { id: 'comfyui', configured: true, ready: true, status: 'configured', detail: 'Local ComfyUI reachable; configure an API-format workflow for each modality.' };
  } catch {
    return { id: 'comfyui', configured: true, ready: false, status: 'error', detail: 'Local ComfyUI not reachable; start it and check COMFYUI_URL.' };
  }
}

module.exports = {
  id: 'comfyui',
  name: 'Local ComfyUI',
  requiresBridge: false,
  isPaid: false,
  capabilities: { image: true, video: true, video_ingredients: false, character_sheet: false, llm: false },
  prepareRenderRequest: prepareRequest,
  validateRequest(options) { if (!options.preparedRequest) prepareRequest(options); return true; },
  generateImage(options) { return generate('image', options); },
  generateVideo(options) { return generate('video', options); },
  healthCheck,
  validateEndpoint
};

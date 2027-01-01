'use strict';

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const providers = require('../engine/providers');
const compositor = require('../engine/compositor');

const execAsync = promisify(execFile);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videogen-comfyui-test-'));
const cli = path.resolve(__dirname, '../videogen');
const workflowPath = path.join(root, 'workflow.json');
const overridePath = path.join(root, 'override.json');
const storyboardPath = path.join(root, 'storyboard.json');
const png = path.join(root, 'source.png');
const mp4 = path.join(root, 'source.mp4');
let server, url, requestLog, mode, historyPolls;

const graph = {
  '1': { class_type: 'CLIPTextEncode', inputs: { text: 'prefix {{prompt}}', seed: '{{seed}}' } },
  '2': { class_type: 'SaveImage', inputs: { filename_prefix: 'synthetic' } }
};
const storyboard = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../examples/storyboards/hello_world_offline.json'), 'utf8'));
storyboard.project_name = storyboard.project.id = 'comfyui-test';
storyboard.visuals = { provider: 'comfyui', comfyui_workflow: 'workflow.json' };
storyboard.shots = [storyboard.shots[0]];
storyboard.timeline = { shots_count: 1, duration_per_shot_sec: 2, total_duration_sec: 2 };
delete storyboard.title_card;
delete storyboard.closing_card;

function reset(nextMode = 'image') {
  mode = nextMode;
  requestLog = [];
  historyPolls = 0;
}
function json(res, value) {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value));
}
function callOptions(extra = {}) {
  return {
    provider: 'comfyui', prompt: 'A literal $& and "quote" and 🌈',
    shot: { id: 'shot-one', seed: 7 }, storyboard,
    sbPath: storyboardPath, env: { COMFYUI_URL: url }, pollIntervalMs: 5,
    timeoutMs: 2000, maxPaidCalls: 0, ...extra
  };
}

before(async () => {
  fs.writeFileSync(workflowPath, JSON.stringify(graph));
  fs.writeFileSync(overridePath, JSON.stringify({ ...graph, '1': { ...graph['1'], inputs: { text: '{{prompt}}', seed: '{{seed}}', duration: '{{duration_sec}}' } } }));
  fs.writeFileSync(storyboardPath, JSON.stringify(storyboard));
  // Synthetic geometric still and silent video, no provider/model or network.
  execFileSync('ffmpeg', ['-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=1', '-frames:v', '1', png], { stdio: 'ignore' });
  execFileSync('ffmpeg', ['-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=1', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4], { stdio: 'ignore' });
  reset();
  server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    for await (const chunk of req) body += chunk;
    requestLog.push({ method: req.method, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body: body ? JSON.parse(body) : null });
    if (parsed.pathname === '/system_stats') return json(res, { system: { os: 'test' }, devices: [] });
    if (parsed.pathname === '/prompt') {
      if (mode === 'redirect') {
        res.writeHead(302, { Location: '/not-allowed' });
        return res.end();
      }
      if (mode === 'submit-error') {
        res.writeHead(503);
        return res.end();
      }
      return json(res, { prompt_id: 'comfy-job', node_errors: {} });
    }
    if (parsed.pathname === '/history/comfy-job') {
      historyPolls++;
      if (mode === 'timeout' || historyPolls === 1) return json(res, {});
      if (mode === 'execution-error') return json(res, { 'comfy-job': { status: { status_str: 'error', completed: false }, outputs: {} } });
      let file = { filename: mode === 'video' ? 'test clip.mp4' : 'test image.png', subfolder: 'nested output', type: 'output' };
      if (mode === 'unsafe') file = { ...file, subfolder: '../hidden' };
      if (mode === 'windows-folder') file = { ...file, subfolder: 'nested\\output' };
      const outputs = { '2': { [mode === 'video' ? 'gifs' : 'images']: [file] } };
      if (mode === 'multiple') outputs['1'] = { images: [{ ...file, filename: 'another.png' }] };
      return json(res, { 'comfy-job': { status: { status_str: 'success', completed: true }, outputs } });
    }
    if (parsed.pathname === '/view') {
      if (mode === 'invalid-file') return res.end('not a PNG or video');
      return res.end(fs.readFileSync(mode === 'video' ? mp4 : png));
    }
    res.writeHead(404);
    return res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('registered free provider has image and video, workflow model default, no bridge', () => {
  const p = providers.getProvider('comfyui');
  assert.ok(p);
  assert.equal(p.isPaid, false);
  assert.equal(p.requiresBridge, false);
  assert.equal(p.capabilities.image, true);
  assert.equal(p.capabilities.video, true);
  assert.equal(providers.resolveGenerationTarget({}, storyboard, {modality: 'image'}, {}).qualifiedModel, 'comfyui/workflow');
  assert.equal(providers.resolveGenerationTarget({}, storyboard, {modality: 'video'}, {}).qualifiedModel, 'comfyui/workflow');
});

test('loopback image POST, poll, download, proper JSON prompt and numeric seed', async () => {
  reset();
  const outputPath = path.join(root, 'image.png');
  await providers.generateImage(callOptions({ outputPath }));
  assert.deepEqual(fs.readFileSync(outputPath), fs.readFileSync(png));
  assert.equal(compositor.probeImageStream(outputPath).valid, true);
  assert.deepEqual(requestLog.map(r => r.path), ['/prompt', '/history/comfy-job', '/history/comfy-job', '/view']);
  assert.equal(requestLog[0].body.prompt['1'].inputs.text, 'prefix A literal $& and "quote" and 🌈');
  assert.equal(requestLog[0].body.prompt['1'].inputs.seed, 7);
  assert.deepEqual(requestLog[3].query, { filename: 'test image.png', subfolder: 'nested output', type: 'output' });
});

test('video via saved MP4 in history gifs, shot workflow overrides storyboard and budget stays zero', async () => {
  reset('video');
  const outputPath = path.join(root, 'video.mp4');
  await providers.generateVideo(callOptions({
    outputPath, clipDuration: 2,
    shot: { id: 'shot-one', seed: 9, comfyui_workflow: 'override.json' }
  }));
  assert.deepEqual(fs.readFileSync(outputPath), fs.readFileSync(mp4));
  assert.equal(compositor.probeVideoStream(outputPath).valid, true);
  assert.equal(requestLog[0].body.prompt['1'].inputs.text, 'A literal $& and "quote" and 🌈');
  assert.equal(requestLog[0].body.prompt['1'].inputs.duration, 2);
  assert.equal(requestLog.filter(r => r.method === 'POST').length, 1);
});

test('environment workflow fallback, deterministic seed and workflow-content-sensitive cache key', () => {
  const p = providers.getProvider('comfyui');
  const opts = callOptions({ storyboard: {}, env: { COMFYUI_URL: url, COMFYUI_WORKFLOW: workflowPath }, shot: { id: 'shot' } });
  const a = p.prepareRenderRequest(opts);
  assert.equal(a.graph['1'].inputs.seed, p.prepareRenderRequest(opts).graph['1'].inputs.seed);
  fs.writeFileSync(workflowPath, JSON.stringify({ ...graph, '2': { class_type: 'SaveImage', inputs: { filename_prefix: 'changed' } } }));
  try {
    assert.notEqual(a.cacheKey, p.prepareRenderRequest(opts).cacheKey);
  } finally {
    fs.writeFileSync(workflowPath, JSON.stringify(graph));
  }
});

test('rejects external endpoints and invalid workflow before network', async () => {
  reset();
  const outputPath = path.join(root, 'never.png');
  for (const endpoint of ['http://10.0.0.1:8188', 'https://example.test', 'http://user:password@127.0.0.1', url + '/wrong']) {
    await assert.rejects(providers.generateImage(callOptions({ outputPath, env: { COMFYUI_URL: endpoint } })), err => err.code === 'PROVIDER_SSRF_BLOCKED');
  }
  await assert.rejects(providers.generateImage(callOptions({ outputPath, storyboard: {} })), err => err.code === 'COMFYUI_CONFIG_ERROR');
  await assert.rejects(providers.generateImage(callOptions({ outputPath,
    preparedRequest: { origin: 'https://example.test', graph } })), err => err.code === 'PROVIDER_SSRF_BLOCKED');
  assert.equal(requestLog.length, 0);
  assert.equal(fs.existsSync(outputPath), false);
});

test('rejects media references and unsafe template paths before submission', async () => {
  reset();
  const outputPath = path.join(root, 'never.png');
  const uiWorkflow = path.join(root, 'ui-workflow.json');
  fs.writeFileSync(uiWorkflow, JSON.stringify({ nodes: [], links: [] }));
  await assert.rejects(providers.generateImage(callOptions({ outputPath, shot: { comfyui_workflow: 'ui-workflow.json' } })), err => err.code === 'COMFYUI_CONFIG_ERROR');
  await assert.rejects(providers.generateImage(callOptions({ outputPath, shot: { first_frame: 'frame.png' } })), err => err.code === 'COMFYUI_CONFIG_ERROR');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'comfyui-outside-'));
  try {
    const outsideGraph = path.join(outside, 'workflow.json');
    fs.writeFileSync(outsideGraph, JSON.stringify(graph));
    const p = providers.getProvider('comfyui');
    assert.throws(() => p.prepareRenderRequest(callOptions({ projectDir: root, shot: { comfyui_workflow: outsideGraph } })), err => err.code === 'COMFYUI_CONFIG_ERROR');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
  assert.equal(requestLog.length, 0);
});

test('accepts a safe Windows relative output subfolder from ComfyUI', async () => {
  reset('windows-folder');
  const outputPath = path.join(root, 'windows-folder.png');
  await providers.generateImage(callOptions({ outputPath }));
  assert.equal(requestLog.find(r => r.path === '/view').query.subfolder, 'nested/output');
  assert.equal(compositor.probeImageStream(outputPath).valid, true);
});

test('redirect or uncertain submission fails closed without a second POST or redirect request', async () => {
  const outputPath = path.join(root, 'never.png');
  for (const next of ['redirect', 'submit-error']) {
    reset(next);
    await assert.rejects(providers.generateImage(callOptions({ outputPath })), err => err.code === 'COMFYUI_HTTP_ERROR');
    assert.deepEqual(requestLog.map(r => r.path), ['/prompt']);
    assert.equal(fs.existsSync(outputPath), false);
  }
});

test('failure and timeout preserve existing output and never download', async () => {
  const outputPath = path.join(root, 'preserve.png');
  fs.writeFileSync(outputPath, 'old');
  reset('execution-error');
  await assert.rejects(providers.generateImage(callOptions({ outputPath })), err => err.code === 'COMFYUI_EXECUTION_ERROR');
  reset('timeout');
  await assert.rejects(providers.generateImage(callOptions({ outputPath, timeoutMs: 70 })), err => err.code === 'COMFYUI_TIMEOUT');
  assert.equal(fs.readFileSync(outputPath, 'utf8'), 'old');
  assert.equal(requestLog.filter(r => r.method === 'POST').length, 1);
  assert.equal(requestLog.some(r => r.path === '/view'), false);
});

test('corrupt, excessive or unsafe outputs cannot replace previous media', async () => {
  const outputPath = path.join(root, 'preserve.png');
  fs.writeFileSync(outputPath, 'old');
  reset('invalid-file');
  await assert.rejects(providers.generateImage(callOptions({ outputPath })), err => err.code === 'COMFYUI_OUTPUT_ERROR');
  reset();
  await assert.rejects(providers.generateImage(callOptions({ outputPath, env: { COMFYUI_URL: url, COMFYUI_MAX_MEDIA_BYTES: 100 } })), err => err.code === 'COMFYUI_RESPONSE_TOO_LARGE');
  reset('unsafe');
  await assert.rejects(providers.generateImage(callOptions({ outputPath })), err => err.code === 'PROVIDER_SSRF_BLOCKED');
  assert.equal(requestLog.some(r => r.path === '/view'), false);
  assert.equal(fs.readFileSync(outputPath, 'utf8'), 'old');
});

test('ambiguous results fail unless user selects a workflow output node', async () => {
  reset('multiple');
  const outputPath = path.join(root, 'selected.png');
  await assert.rejects(providers.generateImage(callOptions({ outputPath })), err => err.code === 'COMFYUI_OUTPUT_ERROR');
  reset('multiple');
  await providers.generateImage(callOptions({ outputPath, shot: { comfyui_output_node: '2' } }));
  assert.ok(fs.existsSync(outputPath));
  assert.equal(requestLog.find(r => r.path === '/view').query.filename, 'test image.png');
});

test('actual providers and plan CLI report local readiness, no paid calls and missing workflow blocker', async () => {
  reset();
  const env = { ...process.env, COMFYUI_URL: url };
  delete env.COMFYUI_WORKFLOW;
  const run = args => execAsync(process.execPath, [cli, ...args], {cwd: root, env, timeout: 30000, maxBuffer: 4 * 1024 * 1024});
  const report = JSON.parse((await run(['providers','--json'])).stdout);
  assert.equal(report.domains.image.find(p => p.id === 'comfyui').status, 'ready');
  assert.equal(report.domains.video.find(p => p.id === 'comfyui').status, 'ready');
  const plan = JSON.parse((await run(['plan', storyboardPath, '--stage-only', '--max-paid-calls','0','--json'])).stdout);
  assert.equal(plan.summary.estimated_paid_calls, 0);
  assert.equal(plan.requirements.find(p => p.id === 'visual:comfyui').status, 'ready');
  assert.equal(plan.summary.visual_providers[0], 'comfyui');
  assert.equal(requestLog.some(r => r.method === 'POST'), false);
  const missing = path.join(root, 'missing-workflow.json');
  const invalid = { ...storyboard, visuals: { provider: 'comfyui' } };
  fs.writeFileSync(missing, JSON.stringify(invalid));
  let failed;
  try {
    failed = JSON.parse((await run(['plan', missing, '--stage-only', '--json'])).stdout);
  } catch (err) {
    failed = JSON.parse(err.stdout);
  }
  assert.equal(failed.readiness, 'needs_setup');
  assert.ok(failed.requirements.some(p => p.id.startsWith('config:/shots/') && p.status === 'invalid_config'));
  assert.equal(requestLog.some(r => r.method === 'POST'), false);
});

test('init --visual comfyui scaffolds the canonical local workflow provider', async () => {
  const here = path.join(root, 'init-test');
  fs.mkdirSync(here);
  const env = { ...process.env, COMFYUI_URL: url };
  const result = await execAsync(process.execPath, [cli, 'init', '--slug', 'demo', '--visual', 'comfyui', '--tts', 'none', '--json'], { cwd: here, env, timeout: 30000 });
  assert.equal(JSON.parse(result.stdout).ok, true);
  const created = JSON.parse(fs.readFileSync(path.join(here, 'storyboards', 'demo.json'), 'utf8'));
  assert.equal(created.visuals.provider, 'comfyui');
  assert.equal(created.visuals.model, 'workflow');
});

test('actual render CLI renders one silent local video and repeats from cache', async () => {
  reset('video');
  const cliSb = { ...storyboard, project_name: 'comfyui-cli', project: { ...storyboard.project, id: 'comfyui-cli' } };
  const input = path.join(root, 'cli-storyboard.json');
  fs.writeFileSync(input, JSON.stringify(cliSb));
  const env = { ...process.env, COMFYUI_URL: url, COMFYUI_TIMEOUT_MS: '5000' };
  const run = () => execAsync(process.execPath, [cli, 'render', input, '--max-paid-calls', '0'], { cwd: root, env, timeout: 30000 });
  await run();
  const output = path.join(root, 'renders', 'comfyui-cli', 'shot_01.mp4');
  assert.equal(compositor.probeVideoStream(output).valid, true);
  assert.equal(requestLog.filter(r => r.method === 'POST').length, 1);
  reset('video');
  await run();
  assert.equal(requestLog.filter(r => r.method === 'POST').length, 0);
});

test('renderStoryboard executes the ComfyUI workflow, reuses warm cache and invalidates changed template', async () => {
  reset('video');
  const opts = { ...callOptions(), sbPath: storyboardPath, rendersDir: path.join(root, 'cache'), maxPaidCalls: 0 };
  await providers.renderStoryboard(storyboard, opts);
  assert.equal(requestLog.filter(r => r.method === 'POST').length, 1);
  reset('video');
  await providers.renderStoryboard(storyboard, opts);
  assert.equal(requestLog.filter(r => r.method === 'POST').length, 0);
  fs.writeFileSync(workflowPath, JSON.stringify({ ...graph, '2': { ...graph['2'], inputs: { filename_prefix: 'updated' } } }));
  try {
    reset('video');
    await providers.renderStoryboard(storyboard, opts);
    assert.equal(requestLog.filter(r => r.method === 'POST').length, 1);
  } finally {
    fs.writeFileSync(workflowPath, JSON.stringify(graph));
  }
});

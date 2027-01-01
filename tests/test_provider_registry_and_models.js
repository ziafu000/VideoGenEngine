const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const config = require('../engine/config');
const lifecycle = require('../engine/lifecycle');
const flow = require('../engine/flow');
const explainer = require('../engine/explainer');
const thumbnail = require('../engine/thumbnail');
const doctor = require('../engine/doctor');
const providers = require('../engine/providers');
const helpers = require('../engine/providers/helpers');
const catalog = require('../engine/providers/catalog');
const gateway = require('../engine/providers/gateway');

console.log('=== RUNNING UNIFIED PROVIDER REGISTRY & FLOW MODELS TEST SUITE ===\n');

function makeSolidPng(r, g, b, width = 64, height = 64) {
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

function createSyntheticMp4Buffer(tmpDir, name = 'mock_gw.mp4', color = 'navy') {
  const out = path.join(tmpDir, name);
  execFileSync('ffmpeg', [
    '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=24:d=1.0`,
    '-f', 'lavfi', '-i', 'sine=f=440:d=1.0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    config.toWinPath(out)
  ], { stdio: 'ignore' });
  return fs.readFileSync(out);
}

const FLOW_SLIDER_SECONDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function splitSelectorChain(selector) {
  const parts = [];
  let cur = '';
  let inBracket = false;
  for (const ch of selector.trim()) {
    if (ch === '[') inBracket = true;
    else if (ch === ']') inBracket = false;
    if (!inBracket && /\s/.test(ch)) {
      if (cur) {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function matchesSimpleSelector(el, simple) {
  let rest = simple.trim();
  if (!rest) return false;
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  while (rest.length > 0) {
    if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classes.has(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)"(?:\s+(i))?)?\]/);
      if (!m) return false;
      const [, attrName, op, expected, caseFlag] = m;
      const actual = el.getAttribute(attrName);
      if (actual === null || actual === undefined) return false;
      if (op === '=') {
        const ok = caseFlag ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
        if (!ok) return false;
      } else if (op === '*=') {
        const ok = caseFlag ? actual.toLowerCase().includes(expected.toLowerCase()) : actual.includes(expected);
        if (!ok) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelectorChain(el, selector) {
  const parts = splitSelectorChain(selector);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
  let cur = el.parent;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesSimpleSelector(cur, parts[i])) {
      cur = cur.parent;
    }
    if (!cur) return false;
    cur = cur.parent;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  return String(selectorList || '')
    .split(',')
    .some(sel => matchesSelectorChain(el, sel));
}

class FakeEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.bubbles = Boolean(opts.bubbles);
  }
}

class FakeElement {
  constructor(tagName, opts = {}) {
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.classes = new Set(opts.classes || []);
    this.attrs = new Map(Object.entries(opts.attrs || {}));
    this.innerText = opts.innerText !== undefined ? opts.innerText : '';
    this.textContent = opts.textContent !== undefined ? opts.textContent : this.innerText;
    this.disabled = Boolean(opts.disabled);
    this.parent = null;
    this.children = [];
    this.onClick = opts.onClick || null;
    this.onEvent = opts.onEvent || null;
    this.scrollTop = 0;
    this.classList = {
      contains: (cls) => this.classes.has(cls)
    };
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  setAttribute(name, val) {
    this.attrs.set(name, String(val));
  }

  closest(selectorList) {
    let cur = this;
    while (cur) {
      if (matchesSelectorList(cur, selectorList)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  click() {
    if (this.disabled) return;
    if (typeof this.onClick === 'function') this.onClick(this);
  }

  dispatchEvent(ev) {
    if (typeof this.onEvent === 'function') this.onEvent(ev, this);
    return true;
  }

  getBoundingClientRect() {
    return { x: 100, y: 100, width: 120, height: 36 };
  }

  querySelectorAll(selectorList) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (matchesSelectorList(ch, selectorList)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList) {
    return this.querySelectorAll(selectorList)[0] || null;
  }
}

class FakeHTMLInputElement extends FakeElement {
  constructor(opts = {}) {
    super('INPUT', opts);
    this.min = opts.min !== undefined ? String(opts.min) : '0';
    this.max = opts.max !== undefined ? String(opts.max) : '12';
    this._value = opts.value !== undefined ? String(opts.value) : '7';
  }
}

Object.defineProperty(FakeHTMLInputElement.prototype, 'value', {
  configurable: true,
  enumerable: true,
  get() {
    return this._value;
  },
  set(v) {
    this._value = String(v);
  }
});

class FakeFlowDomCdp {
  constructor(state = {}) {
    this.state = {
      mode: state.mode || 'image',
      ratio: state.ratio || '16:9',
      resolution: state.resolution || '720p',
      subMode: state.subMode || 'ingredients',
      activeModelDisplay: state.activeModelDisplay || 'Nano Banana Pro',
      emptyModelTriggerAfterClick: Boolean(state.emptyModelTriggerAfterClick),
      dropdownOptions: state.dropdownOptions || [
        { rawText: '🍌 Nano Banana Pro\nSẽ ngừng hoạt động vào ngày 22 thg 12', selectedDisplay: 'Nano Banana Pro' },
        { rawText: '🍌 Nano Banana 2 Lite', selectedDisplay: 'Nano Banana 2 Lite' },
        { rawText: '🍌 Nano Banana 2.1', selectedDisplay: 'Nano Banana 2.1' },
        { rawText: '🍌 Nano Banana 3', selectedDisplay: 'Nano Banana 3' }
      ],
      hasRatioDropdown: Boolean(state.hasRatioDropdown),
      hasSlider: Boolean(state.hasSlider),
      sliderIndex: state.sliderIndex !== undefined ? state.sliderIndex : 7,
      sliderEvents: [],
      popoverOpen: Boolean(state.popoverOpen),
      modelDropdownOpen: false,
      ratioDropdownOpen: false,
      popoverOpenedCount: 0,
      dropdownOpenedCount: 0,
      clickedModelIndices: [],
      clickedRatio: null,
      escapePresses: 0
    };
    this._verifiedFlowSettings = null;
  }

  isOpen() { return true; }
  retain() { return this; }
  close() {}
  async clickMouse() {}

  async send(method, params = {}) {
    if (method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown' && params.windowsVirtualKeyCode === 27) {
      this.state.escapePresses++;
      if (this.state.modelDropdownOpen) {
        this.state.modelDropdownOpen = false;
      } else if (this.state.ratioDropdownOpen) {
        this.state.ratioDropdownOpen = false;
      } else if (this.state.popoverOpen) {
        this.state.popoverOpen = false;
      }
    }
    return {};
  }

  getTriggerText() {
    const ratioTok = `crop_${this.state.ratio.replace(':', '_')}`;
    if (this.state.mode === 'video') {
      const sec = FLOW_SLIDER_SECONDS[this.state.sliderIndex] || 10;
      return `Video · ${this.state.resolution} · ${sec} giây ${ratioTok} x1`;
    }
    return `🍌 ${this.state.activeModelDisplay} ${ratioTok} x1`;
  }

  buildDocument() {
    const root = new FakeElement('BODY');
    const st = this.state;

    const triggerBtn = new FakeElement('BUTTON', {
      classes: ['settings-trigger-button', 'prompt-settings-trigger'],
      innerText: this.getTriggerText(),
      onClick: () => {
        st.popoverOpen = true;
        st.popoverOpenedCount++;
      }
    });
    root.appendChild(triggerBtn);

    if (st.popoverOpen) {
      const settingsPane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });

      settingsPane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.mode === 'image' ? 'true' : 'false' },
        innerText: 'Hình ảnh',
        onClick: () => { st.mode = 'image'; }
      }));
      settingsPane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.mode === 'video' ? 'true' : 'false' },
        innerText: 'Video',
        onClick: () => { st.mode = 'video'; }
      }));
      settingsPane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.subMode === 'ingredients' ? 'true' : 'false' },
        innerText: 'Thành phần',
        onClick: () => { st.subMode = 'ingredients'; }
      }));
      settingsPane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.subMode === 'frames' ? 'true' : 'false' },
        innerText: 'Khung hình',
        onClick: () => { st.subMode = 'frames'; }
      }));

      if (st.hasRatioDropdown && st.mode === 'image') {
        settingsPane.appendChild(new FakeElement('BUTTON', {
          attrs: { 'aria-label': 'Tỷ lệ khung hình' },
          innerText: `${st.ratio} arrow_drop_down`,
          onClick: () => { st.ratioDropdownOpen = true; }
        }));
      } else {
        for (const r of ['16:9', '9:16']) {
          settingsPane.appendChild(new FakeElement('BUTTON', {
            attrs: { role: 'radio', 'aria-checked': st.ratio === r ? 'true' : 'false' },
            innerText: r,
            onClick: () => {
              st.ratio = r;
              st.clickedRatio = r;
            }
          }));
        }
      }

      const modelTriggerText = st.emptyModelTriggerAfterClick && st.clickedModelIndices.length > 0
        ? ''
        : `${st.activeModelDisplay} arrow_drop_down`;
      settingsPane.appendChild(new FakeElement('BUTTON', {
        attrs: { 'aria-label': 'Chọn nhóm mô hình' },
        innerText: modelTriggerText,
        onClick: () => {
          st.modelDropdownOpen = true;
          st.dropdownOpenedCount++;
        }
      }));

      for (const resLabel of ['720p', '360p']) {
        settingsPane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'radio', 'aria-checked': st.resolution === resLabel ? 'true' : 'false' },
          innerText: resLabel,
          onClick: () => { st.resolution = resLabel; }
        }));
      }

      if (st.hasSlider) {
        const slider = new FakeHTMLInputElement({
          attrs: { type: 'range' },
          min: '0',
          max: String(FLOW_SLIDER_SECONDS.length - 1),
          value: String(st.sliderIndex),
          onEvent: (ev, el) => {
            st.sliderEvents.push(ev.type);
            const parsedIdx = Number(el.value);
            if (Number.isInteger(parsedIdx) && parsedIdx >= 0 && parsedIdx < FLOW_SLIDER_SECONDS.length) {
              st.sliderIndex = parsedIdx;
            }
          }
        });
        settingsPane.appendChild(slider);
      }

      settingsPane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': 'true' },
        innerText: 'x1'
      }));

      root.appendChild(settingsPane);
    }

    if (st.ratioDropdownOpen) {
      const ratioPane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
      for (const r of ['16:9', '9:16', '1:1']) {
        ratioPane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'menuitemradio' },
          innerText: `${r} aspect`,
          onClick: () => {
            st.ratio = r;
            st.clickedRatio = r;
            st.ratioDropdownOpen = false;
          }
        }));
      }
      root.appendChild(ratioPane);
    }

    if (st.modelDropdownOpen) {
      const menuPane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
      st.dropdownOptions.forEach((opt, idx) => {
        menuPane.appendChild(new FakeElement('BUTTON', {
          attrs: {
            role: 'menuitem',
            ...(opt.disabled ? { 'aria-disabled': 'true' } : {})
          },
          disabled: Boolean(opt.disabled),
          innerText: opt.rawText,
          onClick: () => {
            st.clickedModelIndices.push(idx);
            if (!opt.keepStale) {
              st.activeModelDisplay = opt.selectedDisplay;
              st.modelDropdownOpen = false;
            }
          }
        }));
      });
      root.appendChild(menuPane);
    }

    return root;
  }

  async evaluate(expr) {
    const doc = this.buildDocument();
    const sandbox = {
      document: doc,
      window: { HTMLInputElement: FakeHTMLInputElement },
      location: { href: this.state.url || 'https://flow.google.com/project/test-proj-123' },
      Event: FakeEvent,
      setTimeout,
      Promise,
      Array,
      Object,
      String,
      Number,
      Math,
      Boolean,
      RegExp,
      JSON
    };
    return await vm.runInNewContext(String(expr), sandbox);
  }
}

(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-providers-test-'));
  let mockServer = null;

  try {
    // =========================================================================
    // Test 1: Zero runtime dependencies invariant
    // =========================================================================
    console.log('Test 1: package.json remains zero-dependency pure headless...');
    const pkg = JSON.parse(fs.readFileSync(path.join(config.PROJECT_DIR, 'package.json'), 'utf8'));
    assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, 'Core package.json must have zero runtime dependencies');
    console.log('  [PASS] Zero runtime npm dependencies verified.\n');

    // =========================================================================
    // Test 2: 5-Level Override Chain (CLI > Shot > Storyboard > .env > Default)
    // =========================================================================
    console.log('Test 2: 5-level override chain & legacy backward compatibility...');
    const emptyEnv = {};

    // Level 5: Defaults
    const defImg = catalog.resolveGenerationTarget({}, { render_mode: 'image' }, {}, emptyEnv);
    assert.strictEqual(defImg.provider, 'google-flow');
    assert.strictEqual(defImg.modelId, 'nano-banana-3');
    assert.strictEqual(defImg.model, 'Nano Banana 3');
    assert.strictEqual(defImg.sources.provider, 'default');
    assert.strictEqual(defImg.sources.model, 'default');

    const defVid = catalog.resolveGenerationTarget({}, {}, {}, emptyEnv);
    assert.strictEqual(defVid.provider, 'google-flow');
    assert.strictEqual(defVid.modelId, 'omni-1.2');
    assert.strictEqual(defVid.model, 'Omni 1.2 Flash');
    assert.strictEqual(defVid.sources.model, 'default');

    const defLlm = catalog.resolveGenerationTarget({}, {}, { modality: 'llm' }, emptyEnv);
    assert.strictEqual(defLlm.provider, 'gateway');
    assert.strictEqual(defLlm.modelId, 'gpt-4o-mini');

    // Level 4: .env overrides Default
    const customEnv = {
      VIDEOGEN_DEFAULT_PROVIDER: 'gateway',
      VIDEOGEN_DEFAULT_VIDEO_MODEL: 'fal-ai/kling-v2',
      VIDEOGEN_DEFAULT_IMAGE_MODEL: 'openai/gpt-image-1',
      VIDEOGEN_DEFAULT_LLM_MODEL: 'anthropic/claude-3-5-haiku'
    };
    const envVid = catalog.resolveGenerationTarget({}, {}, {}, customEnv);
    assert.strictEqual(envVid.provider, 'gateway');
    assert.strictEqual(envVid.modelId, 'fal-ai/kling-v2');
    assert.strictEqual(envVid.sources.provider, 'env');
    assert.strictEqual(envVid.sources.model, 'env');

    const envImg = catalog.resolveGenerationTarget({}, { render_mode: 'image' }, {}, customEnv);
    assert.strictEqual(envImg.provider, 'gateway');
    assert.strictEqual(envImg.modelId, 'openai/gpt-image-1');

    const envLlm = catalog.resolveGenerationTarget({}, {}, { modality: 'llm' }, customEnv);
    assert.strictEqual(envLlm.modelId, 'anthropic/claude-3-5-haiku');

    // Level 3: Storyboard overrides .env (including legacy engine: nano_banana_pro & model: Omni 1.1 Flash)
    const sbLegacyImg = catalog.resolveGenerationTarget({}, { engine: 'nano_banana_pro' }, {}, { VIDEOGEN_DEFAULT_IMAGE_MODEL: 'nano-banana-3' });
    assert.strictEqual(sbLegacyImg.modality, 'image');
    assert.strictEqual(sbLegacyImg.modelId, 'nano-banana-pro');
    assert.strictEqual(sbLegacyImg.model, 'Nano Banana Pro');
    assert.strictEqual(sbLegacyImg.sources.model, 'storyboard');

    const sbLegacyVid = catalog.resolveGenerationTarget({}, { project: { model: 'Omni 1.1 Flash' } }, {}, { VIDEOGEN_DEFAULT_VIDEO_MODEL: 'omni-1.2' });
    assert.strictEqual(sbLegacyVid.modelId, 'omni-1.1-flash');
    assert.strictEqual(sbLegacyVid.model, 'Omni 1.1 Flash');
    assert.strictEqual(sbLegacyVid.sources.model, 'storyboard');

    // Level 2: Shot overrides Storyboard
    const shotOverride = catalog.resolveGenerationTarget(
      { model: 'gateway/fal-ai/kling-v2' },
      { provider: 'google-flow', model: 'Omni 1.1 Flash' },
      {},
      customEnv
    );
    assert.strictEqual(shotOverride.provider, 'gateway');
    assert.strictEqual(shotOverride.modelId, 'fal-ai/kling-v2');
    assert.strictEqual(shotOverride.sources.provider, 'shot');
    assert.strictEqual(shotOverride.sources.model, 'shot');

    // Level 1: CLI overrides Shot, Storyboard, .env, Default
    const cliOverride = catalog.resolveGenerationTarget(
      { provider: 'gateway', model: 'fal-ai/kling-v2' },
      { provider: 'google-flow', model: 'Omni 1.1 Flash' },
      { provider: 'google-flow', model: 'google-flow/omni-1.2' },
      customEnv
    );
    assert.strictEqual(cliOverride.provider, 'google-flow');
    assert.strictEqual(cliOverride.modelId, 'omni-1.2');
    assert.strictEqual(cliOverride.sources.provider, 'cli');
    assert.strictEqual(cliOverride.sources.model, 'cli');

    // <provider>/<model> syntax with nested slashes & pass-through models
    const gwNested = catalog.resolveGenerationTarget({}, { render_mode: 'image' }, { imageModel: 'gateway/openai/gpt-image-1' }, emptyEnv);
    assert.strictEqual(gwNested.provider, 'gateway');
    assert.strictEqual(gwNested.modelId, 'openai/gpt-image-1');
    assert.strictEqual(gwNested.qualifiedModel, 'gateway/openai/gpt-image-1');

    const passthrough = catalog.resolveGenerationTarget({}, {}, { model: 'google-flow/Omni 1.3 Experimental' }, emptyEnv);
    assert.strictEqual(passthrough.provider, 'google-flow');
    assert.strictEqual(passthrough.model, 'Omni 1.3 Experimental');
    assert.strictEqual(passthrough.spec.isCatalogEntry, false);
    assert.deepStrictEqual(passthrough.spec.domLabels, ['Omni 1.3 Experimental']);

    // Cross-modality & cross-provider isolation regressions
    const videoSbWithOmni = { project: { model: 'Omni 1.1 Flash' }, visuals: { provider: 'google-flow' } };
    const thumbOnVideoSb = catalog.resolveGenerationTarget({}, videoSbWithOmni, { modality: 'image' }, emptyEnv);
    assert.strictEqual(thumbOnVideoSb.provider, 'google-flow');
    assert.strictEqual(thumbOnVideoSb.modelId, 'nano-banana-3', 'Image modality must not inherit video project.model');
    assert.strictEqual(catalog.resolveModelSpec('Omni 1.1 Flash', { modality: 'image', provider: 'google-flow' }), null);

    // Mixed-modality storyboard: generic CLI video model must not break embedded image shot
    const mixedShotImg = catalog.resolveGenerationTarget(
      { id: 'shot_01', type: 'image', image_prompt: 'Still frame' },
      videoSbWithOmni,
      { model: 'Omni 1.2 Flash' },
      emptyEnv
    );
    assert.strictEqual(mixedShotImg.modality, 'image');
    assert.strictEqual(mixedShotImg.modelId, 'nano-banana-3');

    // Explicit wrong-modality overrides MUST throw [Provider Config Error] rather than silently falling back
    assert.throws(
      () => catalog.resolveGenerationTarget({}, {}, { imageModel: 'Omni 1.1 Flash', modality: 'image' }, emptyEnv),
      /Provider Config Error/i
    );
    assert.throws(
      () => catalog.resolveGenerationTarget({}, {}, { videoModel: 'Nano Banana 3', modality: 'video' }, emptyEnv),
      /Provider Config Error/i
    );
    assert.throws(
      () => catalog.resolveGenerationTarget({}, videoSbWithOmni, { model: 'Nano Banana 3' }, emptyEnv),
      /Provider Config Error/i
    );
    await assert.rejects(
      () => providers.generateImage({ prompt: 'Test', outputPath: path.join(tmpDir, 'bad_mod.png'), imageModel: 'Omni 1.1 Flash', env: emptyEnv }),
      /Provider Config Error/i
    );
    await assert.rejects(
      () => providers.generateVideo({ prompt: 'Test', outputPath: path.join(tmpDir, 'bad_mod.mp4'), videoModel: 'Nano Banana 3', env: emptyEnv }),
      /Provider Config Error/i
    );
    await assert.rejects(
      () => thumbnail.generateThumbnails({ prompt: 'Test', imageModel: 'Omni 1.1 Flash', count: 1, env: emptyEnv }),
      /Provider Config Error/i
    );
    await assert.rejects(
      () => providers.renderStoryboard(
        { project_name: 'bad_cli_mod', shots: [{ id: 'shot_01', flow_prompt: 'Video prompt' }] },
        { model: 'Nano Banana 3', rendersDir: path.join(tmpDir, 'renders_bad_mod'), env: emptyEnv }
      ),
      /Provider Config Error/i
    );

    // LLM must NOT inherit VIDEOGEN_DEFAULT_PROVIDER=google-flow or visual sb.provider
    const llmWithFlowEnv = catalog.resolveGenerationTarget({}, { provider: 'google-flow' }, { modality: 'llm' }, {
      VIDEOGEN_DEFAULT_PROVIDER: 'google-flow',
      VIDEOGEN_DEFAULT_LLM_MODEL: 'gpt-4o-mini'
    });
    assert.strictEqual(llmWithFlowEnv.provider, 'gateway');
    assert.strictEqual(llmWithFlowEnv.modelId, 'gpt-4o-mini');

    // Switching provider at a higher level must ignore lower-level models owned by another provider
    const gwOverExplainer = catalog.resolveGenerationTarget(
      {},
      { render_mode: 'image', provider: 'google-flow', image_model: 'Nano Banana 3' },
      { provider: 'gateway' },
      emptyEnv
    );
    assert.strictEqual(gwOverExplainer.provider, 'gateway');
    assert.strictEqual(gwOverExplainer.modelId, 'gpt-image-1');

    const flowSbOverGwEnv = catalog.resolveGenerationTarget(
      {},
      { render_mode: 'image', provider: 'google-flow' },
      {},
      customEnv
    );
    assert.strictEqual(flowSbOverGwEnv.provider, 'google-flow');
    assert.strictEqual(flowSbOverGwEnv.modelId, 'nano-banana-3');

    // Narrowed PROVIDER_ALIASES must not strip non-canonical prefixes like flow/ or litellm/
    assert.deepStrictEqual(catalog.parseModelRef('flow/custom-model'), { provider: null, model: 'flow/custom-model' });
    assert.deepStrictEqual(catalog.parseModelRef('litellm/gpt-4o'), { provider: null, model: 'litellm/gpt-4o' });
    assert.deepStrictEqual(Object.keys(catalog.PROVIDER_ALIASES).sort(), ['comfyui', 'gateway', 'gemini', 'google-flow', 'open-media']);

    // Veo 3.1 variant separation & image_mode inference & normalizeModelId prefix stripping
    const veoFast = catalog.resolveModelSpec('Veo 3.1 - Fast', { modality: 'video', provider: 'google-flow' });
    const veoQuality = catalog.resolveModelSpec('Veo 3.1 - Quality', { modality: 'video', provider: 'google-flow' });
    assert.strictEqual(veoFast.id, 'veo-3.1-fast');
    assert.strictEqual(veoQuality.id, 'veo-3.1-quality');
    assert.strictEqual(
      catalog.findMatchingDomModelIndex(['Veo 3.1 - Fast', 'Veo 3.1 - Quality', 'Veo 3.1 - Lite'], veoQuality),
      1,
      'Veo 3.1 - Quality must match index 1, not tie with Veo 3.1 - Fast'
    );
    assert.strictEqual(catalog.scoreDomModelMatch('Veo 3.1 - Lite', veoFast), 0);
    assert.strictEqual(catalog.inferModality({}, { visuals: { engine: 'image_mode' } }), 'image');
    assert.strictEqual(catalog.normalizeModelId('google-flow/omni-1.2'), 'omni-1.2');
    console.log('  [PASS] 5-level precedence, modality/provider isolation, Veo variants & aliases verified.\n');

    // =========================================================================
    // Test 3: Cache Hash Invalidation on Provider / Model Switch
    // =========================================================================
    console.log('Test 3: computeShotContentHash & shouldSkipCachedVideo invalidation on model/provider switch...');
    const shotA = { id: 'shot_01', flow_prompt: 'Wide tracking shot across misty forest' };
    const hOmni12 = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Omni 1.2' });
    const hOmni12Flash = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Omni 1.2 Flash' });
    const hOmni12Prefixed = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'google-flow/omni-1.2' });
    const hOmni11 = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Omni 1.1 Flash' });
    const hVeoFast = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Veo 3.1 - Fast' });
    const hVeoQuality = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'google-flow', model: 'Veo 3.1 - Quality' });
    const hGateway = flow.computeShotContentHash(shotA, { isShotImage: false, resolution: '720p', provider: 'gateway', model: 'Omni 1.2 Flash' });

    assert.strictEqual(hOmni12, hOmni12Flash, 'Equivalent model aliases must produce identical content hash');
    assert.strictEqual(hOmni12, hOmni12Prefixed, 'Provider-prefixed model ref must hash identically to bare model ID');
    assert.notStrictEqual(hOmni12, hOmni11, 'Switching model from Omni 1.1 Flash to Omni 1.2 must invalidate content hash');
    assert.notStrictEqual(hVeoFast, hVeoQuality, 'Switching between Veo 3.1 Fast and Quality must invalidate content hash');
    assert.notStrictEqual(hOmni12, hGateway, 'Switching provider must invalidate content hash');

    const cachedMp4 = path.join(tmpDir, 'cached_shot.mp4');
    const cachedHashFile = path.join(tmpDir, '.cached_shot.hash');
    fs.writeFileSync(cachedMp4, createSyntheticMp4Buffer(tmpDir, 'cached_src.mp4', 'green'));
    fs.writeFileSync(cachedHashFile, hOmni11, 'utf8');

    const skipSameModel = flow.shouldSkipCachedVideo(cachedMp4, cachedHashFile, hOmni11, false);
    assert.strictEqual(skipSameModel.skip, true);
    const skipSwitchedModel = flow.shouldSkipCachedVideo(cachedMp4, cachedHashFile, hOmni12, false);
    assert.strictEqual(skipSwitchedModel.skip, false);
    assert.strictEqual(skipSwitchedModel.reason, 'content_hash_changed');
    console.log('  [PASS] Provider/model cache hash invalidation verified.\n');

    // =========================================================================
    // Test 4: Capability Fail-Fast Guards & Multi-Provider Storyboard Routing
    // =========================================================================
    console.log('Test 4: Pre-render capability fail-fast guards & multi-provider routing...');

    // 4a. Video shot with characters/ingredients on gateway MUST fail fast
    await assert.rejects(
      () => providers.renderStoryboard({
        project_name: 'cap_fail_test',
        shots: [{ id: 'shot_01', characters: ['Hero_A'], flow_prompt: 'Test prompt' }]
      }, { provider: 'gateway', model: 'fal-ai/kling-v2', rendersDir: path.join(tmpDir, 'renders_cap') }),
      /Provider Capability Error.*video_ingredients/i
    );

    // 4b. Character sheet on gateway MUST fail fast
    await assert.rejects(
      () => providers.createCharacterAssets({
        characters: [{ name: 'Hero', portrait_prompt: 'Portrait' }]
      }, { provider: 'gateway' }),
      /Provider Capability Error.*character_sheet/i
    );

    // 4c. LLM text on google-flow MUST fail fast
    await assert.rejects(
      () => providers.generateText({ prompt: 'Hello', provider: 'google-flow' }),
      /Provider Capability Error.*llm/i
    );

    // 4d. Unknown provider MUST fail fast listing registered providers
    assert.throws(
      () => providers.resolveProvider('nonexistent-provider-xyz'),
      /google-flow.*gateway/i
    );

    // 4e. Removed unused alias exports must stay absent
    assert.strictEqual(providers.generateVision, undefined);
    assert.strictEqual(gateway.generateVision, undefined);
    assert.strictEqual(flow.selectCharacterModelNanoBananaPro, undefined);
    assert.strictEqual(thumbnail.classifyThumbnailRefusal, undefined);
    console.log('  [PASS] Capability fail-fast guards & canonical exports verified.\n');

    // =========================================================================
    // Test 5: flow.js Generic DOM Model Selection & Preflight Unit Tests (vm-backed DOM)
    // =========================================================================
    console.log('Test 5: flow.js generic selectFlowModel, ensureFlowSettings & ensureVideoSettings...');

    // 5a. Image preflight MUST NOT skip when trigger shows Nano Banana Pro but Nano Banana 3 is requested
    const imgCdp = new FakeFlowDomCdp({
      mode: 'image',
      ratio: '16:9',
      activeModelDisplay: 'Nano Banana Pro',
      hasRatioDropdown: true
    });
    await flow.ensureFlowSettings({ mode: 'image', ratio: '9:16', model: 'Nano Banana 3', cdp: imgCdp });
    assert.strictEqual(imgCdp.state.dropdownOpenedCount, 1, 'Must open model dropdown to switch from Pro to Nano Banana 3');
    assert.deepStrictEqual(imgCdp.state.clickedModelIndices, [3], 'Must select index 3 (Nano Banana 3)');
    assert.strictEqual(imgCdp.state.clickedRatio, '9:16', 'Must select 9:16 via aspect ratio dropdown');
    assert.ok(imgCdp.getTriggerText().includes('Nano Banana 3'), 'Trigger must confirm Nano Banana 3');

    // Subsequent call with exact same model + ratio skips popover!
    const opensBefore = imgCdp.state.popoverOpenedCount;
    await flow.ensureFlowSettings({ mode: 'image', ratio: '9:16', model: 'nano-banana-3', cdp: imgCdp });
    assert.strictEqual(imgCdp.state.popoverOpenedCount, opensBefore, 'Matching trigger model + ratio should skip popover');

    // Backward-compatible switch back to Nano Banana Pro (even with deprecation notice suffix)
    await flow.ensureFlowSettings({ mode: 'image', ratio: '16:9', model: 'Nano Banana Pro', cdp: imgCdp });
    assert.deepStrictEqual(imgCdp.state.clickedModelIndices, [3, 0], 'Must select index 0 (Nano Banana Pro with deprecation notice)');

    // 5b. Video preflight with Omni 1.2 Flash + duration slider + backward-compatible Omni 1.1 Flash
    const vidCdp = new FakeFlowDomCdp({
      mode: 'video',
      ratio: '16:9',
      resolution: '720p',
      activeModelDisplay: 'Veo 3.1 - Lite',
      hasSlider: true,
      sliderIndex: 7,
      dropdownOptions: [
        { rawText: 'Omni 1.2 Flash', selectedDisplay: 'Omni 1.2 Flash' },
        { rawText: 'Omni 1.1 Flash', selectedDisplay: 'Omni 1.1 Flash' },
        { rawText: 'Veo 3.1 - Lite', selectedDisplay: 'Veo 3.1 - Lite' }
      ]
    });
    await flow.ensureVideoSettings({ ratio: '16:9', resolution: '720p', clipDuration: 6, duration: '6 giây', model: 'omni-1.2', cdp: vidCdp });
    assert.deepStrictEqual(vidCdp.state.clickedModelIndices, [0], 'omni-1.2 alias must select Omni 1.2 Flash');
    assert.strictEqual(vidCdp.state.sliderIndex, 3, 'Executed Flow slider script must map 6s -> index 3 in 3..15s range');
    assert.ok(vidCdp.state.sliderEvents.includes('input') && vidCdp.state.sliderEvents.includes('change'), 'Slider script must dispatch input & change events');
    assert.ok(vidCdp.getTriggerText().includes('6 giây'), 'Trigger must reflect updated 6 giây duration from slider events');

    // Backward-compatible switch to Omni 1.1 Flash when available in dropdown
    await flow.ensureVideoSettings({ ratio: '16:9', resolution: '720p', clipDuration: 10, duration: '10 giây', model: 'Omni 1.1 Flash', cdp: vidCdp });
    assert.deepStrictEqual(vidCdp.state.clickedModelIndices, [0, 1], 'Must switch to Omni 1.1 Flash and not skip due to model change');
    assert.strictEqual(vidCdp.state.sliderIndex, 7, '10s must map back to index 7');

    // 5c. Fail-fast when requested model is absent from live dropdown (lists discovered options!)
    const missingModelCdp = new FakeFlowDomCdp({
      mode: 'video',
      popoverOpen: true,
      activeModelDisplay: 'Omni 1.2 Flash',
      dropdownOptions: [
        { rawText: 'Omni 1.2 Flash', selectedDisplay: 'Omni 1.2 Flash' },
        { rawText: 'Veo 3.1 - Lite', selectedDisplay: 'Veo 3.1 - Lite' }
      ]
    });
    await assert.rejects(
      () => flow.selectFlowModel(missingModelCdp, 'Omni 1.1 Flash', { modality: 'video', scope: 'overlay', dropdownWaitMs: 5, selectWaitMs: 5 }),
      /Không tìm thấy model "Omni 1\.1 Flash".*Omni 1\.2 Flash, Veo 3\.1 - Lite/
    );
    assert.strictEqual(missingModelCdp.state.modelDropdownOpen, false, 'Must close dropdown via Escape on missing model');

    // 5d. Fail-closed when post-click trigger is empty or unchanged (and dismiss lingering dropdown via Escape)
    const emptyAfterCdp = new FakeFlowDomCdp({
      mode: 'video',
      popoverOpen: true,
      activeModelDisplay: 'Veo 3.1 - Lite',
      emptyModelTriggerAfterClick: true,
      dropdownOptions: [
        { rawText: 'Omni 1.2 Flash', selectedDisplay: 'Omni 1.2 Flash', keepStale: true },
        { rawText: 'Veo 3.1 - Lite', selectedDisplay: 'Veo 3.1 - Lite' }
      ]
    });
    const emptyRes = await flow.selectFlowModel(emptyAfterCdp, 'omni-1.2', { modality: 'video', scope: 'overlay', dropdownWaitMs: 5, selectWaitMs: 5 });
    assert.strictEqual(emptyRes.ok, false, 'Empty post-click trigger must fail closed (ok: false)');
    assert.strictEqual(emptyAfterCdp.state.modelDropdownOpen, false, 'Must dismiss open dropdown via Escape on !verifiedAfter');
    assert.ok(emptyAfterCdp.state.escapePresses >= 1);

    // 5e. Cross-modality guard in ensureFlowSettings rejects video model cleanly
    await assert.rejects(
      () => flow.ensureFlowSettings({ mode: 'image', model: 'Omni 1.1 Flash', cdp: imgCdp }),
      /Flow Preflight Error/i
    );

    // 5f. createCharacterAssets completes post-loop project return without ReferenceError on flowProjectUrl
    const charRes = await flow.createCharacterAssets(
      {
        flow_project_url: 'https://flow.google.com/project/test-proj-123',
        characters: [{ name: 'Hero' }]
      },
      { cdp: imgCdp }
    );
    assert.deepStrictEqual(charRes, { created: [], skipped: [] });
    console.log('  [PASS] Generic Flow DOM selector (vm-executed), preflight verification, slider & fail-closed guards verified.\n');

    // =========================================================================
    // Test 6: Local HTTP Mock Server Tests for gateway.js (Image, Video, LLM, SSRF, Key Redaction)
    // =========================================================================
    console.log('Test 6: gateway.js local HTTP mock server (Image, Video async poll, LLM Text+Vision, SSRF, Key Redaction)...');
    const SECRET_TEST_KEY = ['sk', 'proj', 'MockGatewaySecretKey9876543210ABCDEF'].join('-');
    const pngBuf1 = makeSolidPng(20, 120, 220);
    const pngBuf2 = makeSolidPng(220, 80, 40);
    const mp4Buf = createSyntheticMp4Buffer(tmpDir, 'mock_video_payload.mp4', 'blue');

    let pollHits = 0;
    const seenRequests = [];

    mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch {}
        seenRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body: jsonBody });

        if (req.url === '/v1/images/generations' && req.method === 'POST') {
          if (jsonBody && jsonBody.prompt === 'USE_URL_MODE') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${mockServer.address().port}/media/img2.png` }] }));
            return;
          }
          if (jsonBody && jsonBody.prompt === 'REDIRECT_TO_INTERNAL') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${mockServer.address().port}/redirect-internal` }] }));
            return;
          }
          if (jsonBody && jsonBody.prompt === 'TRIGGER_SECRET_LEAK_ERROR') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `Invalid key ${SECRET_TEST_KEY} with Bearer ${SECRET_TEST_KEY}` } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: pngBuf1.toString('base64') }] }));
          return;
        }

        if (req.url === '/redirect-internal') {
          res.writeHead(302, { Location: `http://127.0.0.1:${internalServerPort}/secret-cdp` });
          res.end();
          return;
        }

        if (req.url === '/media/img2.png') {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(pngBuf2);
          return;
        }

        if (req.url === '/v1/videos/generations' && req.method === 'POST') {
          if (jsonBody && jsonBody.prompt === 'FAIL_JOB') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'job_fail_1', status: 'queued' }));
            return;
          }
          if (jsonBody && jsonBody.prompt === 'COMPLETED_NO_ARTIFACT') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'job_empty_1', status: 'queued' }));
            return;
          }
          pollHits = 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_ok_1', status: 'queued' }));
          return;
        }

        if (req.url === '/v1/videos/generations/job_empty_1' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_empty_1', status: 'completed' }));
          return;
        }

        if (req.url === '/v1/videos/generations/job_ok_1' && req.method === 'GET') {
          pollHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (pollHits < 2) {
            res.end(JSON.stringify({ id: 'job_ok_1', status: 'processing' }));
          } else {
            res.end(JSON.stringify({
              id: 'job_ok_1',
              status: 'completed',
              video_url: `http://127.0.0.1:${mockServer.address().port}/media/video_ok.mp4`
            }));
          }
          return;
        }

        if (req.url === '/v1/videos/generations/job_fail_1' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_fail_1', status: 'failed', error: { message: `Policy rejected for ${SECRET_TEST_KEY}` } }));
          return;
        }

        if (req.url === '/media/video_ok.mp4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4' });
          res.end(mp4Buf);
          return;
        }

        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-mock',
            model: jsonBody.model,
            choices: [{
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: Array.isArray(jsonBody.messages[jsonBody.messages.length - 1].content)
                  ? 'VISION_OK'
                  : 'TEXT_OK'
              }
            }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
          }));
          return;
        }

        res.writeHead(404);
        res.end('not found');
      });
    });

    let internalHits = 0;
    let internalServerPort = 9222;
    const internalServer = http.createServer((req, res) => {
      internalHits++;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('INTERNAL_SECRET');
    });
    await new Promise(resolve => internalServer.listen(0, '127.0.0.1', resolve));
    internalServerPort = internalServer.address().port;

    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
    const mockBaseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    const mockEnv = {
      VIDEOGEN_GATEWAY_URL: mockBaseUrl,
      VIDEOGEN_GATEWAY_API_KEY: SECRET_TEST_KEY,
      VIDEOGEN_GATEWAY_TIMEOUT_MS: '15000',
      VIDEOGEN_GATEWAY_POLL_INTERVAL_MS: '20'
    };

    // 6a. SSRF & URL Security checks (including IPv6 hex IPv4-mapped, fe80::/10, cross-origin https loopback, and pre-hop redirect blocking)
    assert.throws(() => gateway.validateGatewayUrl('http://api.openai.com'), /loopback/i);
    assert.throws(() => gateway.validateGatewayUrl('file:///etc/passwd'), /giao thức/i);
    assert.throws(() => gateway.validateGatewayUrl('https://169.254.169.254/latest'), /metadata|nội bộ/i);
    assert.throws(() => gateway.validateGatewayUrl('https://[::ffff:169.254.169.254]/latest'), /metadata|nội bộ/i);
    assert.throws(() => gateway.validateGatewayUrl('https://[febf::1]/v1'), /metadata|nội bộ/i);
    assert.throws(() => gateway.validateGatewayUrl('https://10.0.0.5/v1'), /metadata|nội bộ/i);
    assert.throws(() => gateway.validateGatewayUrl('https://user:pass@gateway.example.com'), /xác thực/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('http://evil.example.com/a.mp4', mockBaseUrl), /HTTP không an toàn/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('https://127.0.0.1:9222/json', 'https://ai-gateway.vercel.sh'), /loopback/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('https://localhost:9222/json', 'https://ai-gateway.vercel.sh'), /loopback/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('https://localhost.:9222/json', 'https://ai-gateway.vercel.sh'), /loopback/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('https://sub.localhost.:9222/json', 'https://ai-gateway.vercel.sh'), /loopback/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('https://[::ffff:127.0.0.1]:9222/json', 'https://ai-gateway.vercel.sh'), /loopback/i);
    assert.throws(() => gateway.validateMediaDownloadUrl('https://[::ffff:169.254.169.254]/latest', 'https://ai-gateway.vercel.sh'), /metadata|nội bộ/i);
    assert.strictEqual(gateway.validateGatewayUrl('http://localhost.:4000/v1'), 'http://localhost.:4000/v1');
    assert.strictEqual(gateway.validateGatewayUrl('https://ai-gateway.vercel.sh/'), 'https://ai-gateway.vercel.sh');
    assert.strictEqual(gateway.validateGatewayUrl(mockBaseUrl), mockBaseUrl);

    // Redirect to another loopback port MUST be blocked BEFORE hitting internalServer
    await assert.rejects(
      () => providers.generateImage({
        prompt: 'REDIRECT_TO_INTERNAL',
        outputPath: path.join(tmpDir, 'gw_ssrf_redir.png'),
        provider: 'gateway',
        model: 'openai/gpt-image-1',
        env: mockEnv
      }),
      /HTTP không an toàn|loopback/i
    );
    assert.strictEqual(internalHits, 0, 'SSRF redirect target must NEVER receive a network request');
    await new Promise(resolve => internalServer.close(resolve));

    // 6b. generateImage (b64_json & URL modes) via unified providers.generateImage
    const gwImg1 = path.join(tmpDir, 'gw_img_b64.png');
    const imgRes1 = await providers.generateImage({
      prompt: 'Minimalist mountain sunrise',
      outputPath: gwImg1,
      provider: 'gateway',
      model: 'openai/gpt-image-1',
      ratio: '16:9',
      env: mockEnv
    });
    assert.ok(fs.existsSync(gwImg1) && fs.statSync(gwImg1).size === pngBuf1.length);
    assert.strictEqual(imgRes1.provider, 'gateway');
    assert.strictEqual(imgRes1.model, 'openai/gpt-image-1');

    const gwImg2 = path.join(tmpDir, 'gw_img_url.png');
    await providers.generateImage({
      prompt: 'USE_URL_MODE',
      outputPath: gwImg2,
      model: 'gateway/openai/gpt-image-1',
      ratio: '9:16',
      env: mockEnv
    });
    assert.ok(fs.existsSync(gwImg2) && fs.statSync(gwImg2).size === pngBuf2.length);

    // Base URLs ending in /v1 MUST NOT produce /v1/v1/...
    const mockEnvWithV1 = { ...mockEnv, VIDEOGEN_GATEWAY_URL: `${mockBaseUrl}/v1` };
    const gwImgV1 = path.join(tmpDir, 'gw_img_v1_base.png');
    await providers.generateImage({
      prompt: 'Base URL ending with /v1 test',
      outputPath: gwImgV1,
      provider: 'gateway',
      model: 'openai/gpt-image-1',
      env: mockEnvWithV1
    });
    assert.ok(fs.existsSync(gwImgV1) && fs.statSync(gwImgV1).size === pngBuf1.length);
    const txtV1Res = await providers.generateText({
      prompt: 'Base URL /v1 chat test',
      model: 'gateway/openai/gpt-4o-mini',
      env: mockEnvWithV1
    });
    assert.strictEqual(txtV1Res.text, 'TEXT_OK');

    // 6c. API key MUST be redacted from error messages
    let caughtSecretErr = '';
    try {
      await providers.generateImage({
        prompt: 'TRIGGER_SECRET_LEAK_ERROR',
        outputPath: path.join(tmpDir, 'gw_err.png'),
        provider: 'gateway',
        model: 'openai/gpt-image-1',
        env: mockEnv
      });
    } catch (e) {
      caughtSecretErr = e.message;
    }
    assert.ok(caughtSecretErr.includes('HTTP 401'), 'Must propagate HTTP 401 status');
    assert.ok(!caughtSecretErr.includes(SECRET_TEST_KEY), 'API key must NEVER appear in error messages');
    assert.ok(caughtSecretErr.includes('[REDACTED]'), 'Redacted marker must replace secret key');

    // 6d. generateVideo (async submit -> processing -> completed -> ffprobe verified)
    const gwVid = path.join(tmpDir, 'gw_vid.mp4');
    const vidRes = await providers.generateVideo({
      prompt: 'Ocean waves crashing at dusk',
      outputPath: gwVid,
      provider: 'gateway',
      model: 'fal-ai/kling-v2',
      ratio: '16:9',
      resolution: '720p',
      clipDuration: 5,
      env: mockEnv
    });
    assert.ok(fs.existsSync(gwVid));
    assert.strictEqual(vidRes.probe.valid, true);
    assert.strictEqual(vidRes.probe.width, 320);
    assert.strictEqual(pollHits, 2, 'Must poll until completed');

    // 6e. generateVideo failure with redacted secret
    let caughtVidErr = '';
    try {
      await providers.generateVideo({
        prompt: 'FAIL_JOB',
        outputPath: path.join(tmpDir, 'gw_vid_fail.mp4'),
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        env: mockEnv
      });
    } catch (e) {
      caughtVidErr = e.message;
    }
    assert.ok(caughtVidErr.includes('thất bại'));
    assert.ok(!caughtVidErr.includes(SECRET_TEST_KEY), 'API key must never leak in async video failure');

    // Completed video job without URL/b64 MUST report missing artifact (not Timeout)
    await assert.rejects(
      () => providers.generateVideo({
        prompt: 'COMPLETED_NO_ARTIFACT',
        outputPath: path.join(tmpDir, 'gw_vid_empty.mp4'),
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        env: mockEnv
      }),
      /không trả về URL hoặc b64_json/i
    );

    // renderStoryboard MUST fail fast on missing gateway URL, missing gateway video model, and HTTP 401
    await assert.rejects(
      () => providers.renderStoryboard({
        project_name: 'gw_missing_url',
        shots: [{ id: 'shot_01', type: 'image', image_prompt: 'Test' }]
      }, { provider: 'gateway', rendersDir: path.join(tmpDir, 'renders_cfg_err'), env: {} }),
      /Provider Config Error.*VIDEOGEN_GATEWAY_URL/i
    );
    await assert.rejects(
      () => providers.renderStoryboard({
        project_name: 'gw_missing_vid_model',
        shots: [{ id: 'shot_01', type: 'video', flow_prompt: 'Test' }]
      }, { provider: 'gateway', rendersDir: path.join(tmpDir, 'renders_cfg_err2'), env: mockEnv }),
      /Provider Config Error.*model/i
    );
    await assert.rejects(
      () => providers.renderStoryboard({
        project_name: 'gw_auth_401',
        shots: [{ id: 'shot_01', type: 'image', image_prompt: 'TRIGGER_SECRET_LEAK_ERROR' }]
      }, { provider: 'gateway', rendersDir: path.join(tmpDir, 'renders_401'), env: mockEnv }),
      /Gateway HTTP 401/i
    );

    // 6f. generateText (text + multimodal vision)
    const txtRes = await providers.generateText({
      system: 'You are a concise QA helper.',
      prompt: 'Summarize this frame.',
      model: 'gateway/openai/gpt-4o-mini',
      env: mockEnv
    });
    assert.strictEqual(txtRes.text, 'TEXT_OK');
    assert.strictEqual(txtRes.provider, 'gateway');

    const visionRes = await providers.generateText({
      prompt: 'Inspect this rendered frame for artifacts.',
      images: [{ path: gwImg1 }, { url: 'https://example.invalid/frame.png' }],
      model: 'gateway/openai/gpt-4o-mini',
      env: mockEnv
    });
    assert.strictEqual(visionRes.text, 'VISION_OK');
    const lastChatReq = seenRequests.filter(r => r.url === '/v1/chat/completions').pop();
    const userContent = lastChatReq.body.messages[0].content;
    assert.ok(Array.isArray(userContent) && userContent.length === 3, 'Vision payload must contain text + 2 image_url parts');
    assert.ok(userContent[1].image_url.url.startsWith('data:image/png;base64,'), 'Local file image must be encoded as data URI');
    assert.strictEqual(userContent[2].image_url.url, 'https://example.invalid/frame.png');

    // 6g. Multi-provider renderStoryboard (custom mock provider + gateway in same storyboard)
    let customCalls = 0;
    providers.registerProvider({
      id: 'mock-local',
      name: 'Mock Local Provider',
      capabilities: { image: true, video: false, video_ingredients: false, character_sheet: false, llm: false },
      async generateImage({ outputPath }) {
        customCalls++;
        const buf = makeSolidPng(90, 90, 90);
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, buf);
        return { path: outputPath, size: buf.length, provider: 'mock-local', model: 'mock-v1' };
      }
    });
    try {
      const multiRenderDir = path.join(tmpDir, 'multi_renders');
      const multiRes = await providers.renderStoryboard({
        project_name: 'multi_prov_demo',
        shots: [
          { id: 'shot_01', type: 'image', provider: 'mock-local', model: 'mock-v1', image_prompt: 'Scene 1' },
          { id: 'shot_02', type: 'video', model: 'gateway/fal-ai/kling-v2', flow_prompt: 'Scene 2' }
        ]
      }, { rendersDir: multiRenderDir, env: mockEnv });
      assert.strictEqual(customCalls, 1);
      assert.strictEqual(multiRes.results.length, 2);
      assert.strictEqual(multiRes.results[0].status, 'rendered');
      assert.strictEqual(multiRes.results[1].status, 'rendered');
      assert.ok(fs.existsSync(path.join(multiRenderDir, 'multi_prov_demo', 'shot_01.png')));
      assert.ok(fs.existsSync(path.join(multiRenderDir, 'multi_prov_demo', 'shot_02.mp4')));

      // Verify flow.renderStoryboard delegates cleanly through Unified Provider Registry
      const delegDir = path.join(tmpDir, 'flow_deleg_renders');
      const delegRes = await flow.renderStoryboard({
        project_name: 'deleg_demo',
        shots: [{ id: 'shot_01', type: 'image', image_prompt: 'Scene via wrapper' }]
      }, { provider: 'mock-local', model: 'mock-v1', rendersDir: delegDir });
      assert.strictEqual(customCalls, 2);
      assert.strictEqual(delegRes.results[0].status, 'rendered');
      assert.strictEqual(delegRes.results[0].model, 'mock-v1');

      // Image-only storyboard without top-level render_mode must not fail on video model resolution in renderStoryboard
      const imgOnlyRes = await providers.renderStoryboard({
        project_name: 'img_only_no_render_mode',
        project: { model: 'Nano Banana 3' },
        shots: [{ id: 'shot_01', provider: 'mock-local', model: 'mock-v1', image_prompt: 'Still scene' }]
      }, { rendersDir: delegDir, env: emptyEnv });
      assert.strictEqual(imgOnlyRes.results[0].status, 'rendered');
      assert.strictEqual(customCalls, 3);

      // Custom registered provider <provider>/<model> prefix must work in resolveGenerationTarget, thumbnail, and explainer
      const customTarget = providers.resolveGenerationTarget({}, {}, { imageModel: 'mock-local/v1', modality: 'image' }, emptyEnv);
      assert.strictEqual(customTarget.provider, 'mock-local');
      assert.strictEqual(customTarget.modelId, 'v1');

      const customExpSb = explainer.createExplainerStoryboard({
        title: 'Custom Provider Explainer',
        seriesId: 'exp_custom',
        episodeId: 'ep01',
        transcriptText: 'One concise visual clause.',
        imageModel: 'mock-local/v1'
      });
      assert.strictEqual(customExpSb.provider, 'mock-local');
      assert.strictEqual(customExpSb.image_model, 'v1');

      const customThumbPid = `test_custom_thumb_${Date.now()}`;
      const customThumbOutDir = path.join(config.PROJECT_DIR, 'assets', 'thumbnails', customThumbPid);
      const customThumbDlDir = config.WIN_DOWNLOADS_DIR ? path.join(config.WIN_DOWNLOADS_DIR, `thumbnails_${customThumbPid}`) : null;
      const customThumbDestDir = config.DEST_FINAL ? path.join(config.DEST_FINAL, 'thumbnails', customThumbPid) : null;
      try {
        const customThumbs = await thumbnail.generateThumbnails({
          prompt: 'Custom provider thumbnail',
          projectId: customThumbPid,
          count: 1,
          imageModel: 'mock-local/v1',
          env: emptyEnv
        });
        assert.strictEqual(customThumbs.length, 1);
        assert.strictEqual(customThumbs[0].provider, 'mock-local');
        assert.strictEqual(customCalls, 4);
      } finally {
        if (fs.existsSync(customThumbOutDir)) fs.rmSync(customThumbOutDir, { recursive: true, force: true });
        if (customThumbDlDir && fs.existsSync(customThumbDlDir)) fs.rmSync(customThumbDlDir, { recursive: true, force: true });
        if (customThumbDestDir && fs.existsSync(customThumbDestDir)) fs.rmSync(customThumbDestDir, { recursive: true, force: true });
      }
    } finally {
      providers.unregisterProvider('mock-local');
    }
    console.log('  [PASS] gateway.js image/video/llm/vision, SSRF guard, key redaction & multi-provider storyboard verified.\n');

    // =========================================================================
    // Test 7: Callers (explainer, thumbnail, doctor, CLI ./videogen providers)
    // =========================================================================
    console.log('Test 7: explainer.js, thumbnail.js, doctor.js & ./videogen providers CLI...');

    // 7a. explainer emits generic render_mode + provider + Nano Banana 3 (no hardcoded nano_banana_pro)
    const expSb = explainer.createExplainerStoryboard({
      title: 'Test Explainer Generic',
      seriesId: 'exp_generic',
      episodeId: 'ep01',
      transcriptText: 'Your brain reacts in milliseconds.'
    });
    assert.strictEqual(expSb.render_mode, 'image');
    assert.strictEqual(expSb.provider, 'google-flow');
    assert.strictEqual(expSb.image_model, 'Nano Banana 3');
    assert.strictEqual(expSb.engine, undefined, 'explainer must no longer hardcode engine: nano_banana_pro');

    // 7b. thumbnail.generateThumbnails routed through gateway provider (zero Chrome CDP needed!)
    const thumbPid = `test_gw_thumb_${Date.now()}`;
    const thumbOutDir = path.join(config.PROJECT_DIR, 'assets', 'thumbnails', thumbPid);
    const thumbDlDir = config.WIN_DOWNLOADS_DIR ? path.join(config.WIN_DOWNLOADS_DIR, `thumbnails_${thumbPid}`) : null;
    const thumbDestDir = config.DEST_FINAL ? path.join(config.DEST_FINAL, 'thumbnails', thumbPid) : null;
    try {
      const thumbs = await thumbnail.generateThumbnails({
        prompt: 'Bold 2D comic thumbnail',
        projectId: thumbPid,
        count: 1,
        provider: 'gateway',
        imageModel: 'openai/gpt-image-1',
        env: mockEnv
      });
      assert.strictEqual(thumbs.length, 1);
      assert.strictEqual(thumbs[0].provider, 'gateway');
      assert.ok(fs.existsSync(thumbs[0].local), 'Upscaled 1080p thumbnail JPG must exist');
    } finally {
      if (fs.existsSync(thumbOutDir)) fs.rmSync(thumbOutDir, { recursive: true, force: true });
      if (thumbDlDir && fs.existsSync(thumbDlDir)) fs.rmSync(thumbDlDir, { recursive: true, force: true });
      if (thumbDestDir && fs.existsSync(thumbDestDir)) fs.rmSync(thumbDestDir, { recursive: true, force: true });
    }

    // 7c. doctor.checkOptionalProviders & Zero-Leak gateway key pattern detection
    const gwHealth = await gateway.healthCheck({ env: mockEnv });
    assert.strictEqual(gwHealth.ready, true);
    assert.strictEqual(gwHealth.hasApiKey, true);
    assert.ok(!JSON.stringify(gwHealth).includes(SECRET_TEST_KEY), 'healthCheck must never expose API key');

    const unconfHealth = await gateway.healthCheck({ env: {} });
    assert.strictEqual(unconfHealth.configured, false);
    assert.strictEqual(unconfHealth.status, 'unconfigured');

    const leakPatterns = doctor.buildLeakPatterns(config.PROJECT_DIR);
    assert.ok(leakPatterns.some(p => p.regex.test(SECRET_TEST_KEY)), 'doctor Zero-Leak must detect sk-proj-* gateway key patterns');
    assert.ok(leakPatterns.some(p => p.regex.test(['vck', '0123456789abcdefghijkl'].join('_'))), 'doctor Zero-Leak must detect Vercel AI Gateway key patterns');

    // 7d. CLI `./videogen providers` runs cleanly and never leaks API key
    const cliPath = path.join(config.PROJECT_DIR, 'videogen');
    const provOut = execFileSync(process.execPath, [cliPath, 'providers'], {
      encoding: 'utf8',
      env: { ...process.env, ...mockEnv }
    });
    assert.ok(provOut.includes('google-flow'), './videogen providers must list google-flow');
    assert.ok(provOut.includes('gateway'), './videogen providers must list gateway');
    assert.ok(provOut.includes('nano-banana-3'), './videogen providers must display default image model');
    assert.ok(provOut.includes('omni-1.2'), './videogen providers must display default video model');
    assert.ok(!provOut.includes(SECRET_TEST_KEY), './videogen providers must NEVER print VIDEOGEN_GATEWAY_API_KEY');
    console.log('  [PASS] explainer, thumbnail, doctor & ./videogen providers CLI verified.\n');

    // =========================================================================
    // Test 8: F-09 Shared fetchWithRetry, Deadline Clamping & Structured Errors
    // =========================================================================
    console.log('Test 8: F-09 fetchWithRetry (429 Retry-After, 502/503/504, transient network, no retry on 4xx/abort, deadline clamp) & gateway polling resilience...');

    // 8a. Structured provider error taxonomy + secret redaction
    const fakeGoogleKey = ['AIza', 'SyMockRedactionTestKey1234567890'].join('');
    const redactedErr = helpers.createProviderError(
      `Failed x-goog-api-key: ${fakeGoogleKey} and ?key=${fakeGoogleKey} Bearer ${SECRET_TEST_KEY}`,
      { code: 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT', status: 403, provider: 'gemini', regionalRestricted: true, apiKey: SECRET_TEST_KEY }
    );
    assert.strictEqual(redactedErr.code, 'GEMINI_REGIONAL_OR_EMPTY_OUTPUT');
    assert.strictEqual(redactedErr.status, 403);
    assert.strictEqual(redactedErr.statusCode, 403);
    assert.strictEqual(redactedErr.fatal, true);
    assert.strictEqual(redactedErr.retryable, false);
    assert.strictEqual(redactedErr.regionalRestricted, true);
    assert.ok(!redactedErr.message.includes(fakeGoogleKey), 'Google API key must be redacted');
    assert.ok(!redactedErr.message.includes(SECRET_TEST_KEY), 'Bearer/provider secret must be redacted');
    assert.strictEqual(helpers.isFatalProviderError(redactedErr), true);

    const benignIdentifiers = 'task_processor_01 disk_space_full mask_layer_01.png svg-icon-renderer my-api-gateway my_api_endpoint';
    assert.strictEqual(
      helpers.redactProviderSecrets(benignIdentifiers),
      benignIdentifiers,
      'Word-boundary secret redaction must not corrupt ordinary identifiers or filenames'
    );
    const vckToken = ['vck', '0123456789abcdefghijkl'].join('_');
    const mixedMsg = `file=mask_layer_01.png token=${vckToken} key=${SECRET_TEST_KEY}`;
    const mixedRedacted = helpers.redactProviderSecrets(mixedMsg);
    assert.ok(mixedRedacted.includes('mask_layer_01.png'));
    assert.ok(!mixedRedacted.includes(vckToken) && !mixedRedacted.includes(SECRET_TEST_KEY));

    // 8b. fetchWithRetry retries 429 (with numeric Retry-After), 502, 503, 504 and transient network errors
    const retryDelays = [];
    let attemptCounter = 0;
    const fakeResponses = [
      { ok: false, status: 429, headers: new Headers({ 'retry-after': '0.05' }), body: { cancel: async () => {} } },
      { ok: false, status: 502, headers: new Headers(), body: { cancel: async () => {} } },
      { ok: false, status: 503, headers: new Headers(), body: { cancel: async () => {} } },
      { ok: true, status: 200, headers: new Headers(), text: async () => '{"ok":true}' }
    ];
    const retryRes = await helpers.fetchWithRetry('https://api.example.test/retry', {}, {
      maxRetries: 3,
      timeoutMs: 5000,
      baseDelayMs: 10,
      rng: () => 0.5,
      sleepFn: async (ms) => { retryDelays.push(ms); },
      fetchFn: async () => fakeResponses[attemptCounter++]
    });
    assert.strictEqual(retryRes.status, 200);
    assert.strictEqual(attemptCounter, 4);
    assert.strictEqual(retryDelays[0], 50, 'Must honor numeric Retry-After header (0.05s = 50ms)');
    assert.ok(retryDelays[1] >= 10 && retryDelays[2] >= retryDelays[1], 'Exponential backoff must grow across attempts');

    // 8c. fetchWithRetry retries transient network errors (ECONNRESET, UND_ERR_SOCKET, bare TypeError: fetch failed)
    let netAttempts = 0;
    const netErrors = [
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } }),
      new TypeError('fetch failed')
    ];
    const netRes = await helpers.fetchWithRetry('https://api.example.test/net', {}, {
      maxRetries: 3,
      timeoutMs: 5000,
      baseDelayMs: 5,
      sleepFn: async () => {},
      fetchFn: async () => {
        if (netAttempts < netErrors.length) throw netErrors[netAttempts++];
        netAttempts++;
        return { ok: true, status: 200, headers: new Headers() };
      }
    });
    assert.strictEqual(netRes.status, 200);
    assert.strictEqual(netAttempts, 4);

    // 8d. fetchWithRetry NEVER retries 400, 401, 403, 404, 422
    for (const fatalStatus of [400, 401, 403, 404, 422]) {
      let calls = 0;
      const nonRetryRes = await helpers.fetchWithRetry('https://api.example.test/fatal', {}, {
        maxRetries: 3,
        timeoutMs: 5000,
        sleepFn: async () => {},
        fetchFn: async () => {
          calls++;
          return { ok: false, status: fatalStatus, headers: new Headers() };
        }
      });
      assert.strictEqual(nonRetryRes.status, fatalStatus);
      assert.strictEqual(calls, 1, `HTTP ${fatalStatus} must NEVER be retried`);
    }

    // 8e. fetchWithRetry NEVER retries caller AbortSignal cancellation
    let abortCalls = 0;
    const callerAc = new AbortController();
    await assert.rejects(
      () => helpers.fetchWithRetry('https://api.example.test/abort', { signal: callerAc.signal }, {
        maxRetries: 3,
        timeoutMs: 5000,
        fetchFn: async (_u, init) => {
          abortCalls++;
          callerAc.abort(new Error('user cancelled'));
          assert.strictEqual(init.signal.aborted, true);
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        }
      }),
      /user cancelled|aborted/i
    );
    assert.strictEqual(abortCalls, 1, 'Caller AbortSignal cancellation must never retry');

    // 8f. Strict remaining-deadline clamping: oversized Retry-After and hanging server never overshoot timeoutMs
    const raStart = Date.now();
    const raClampedRes = await helpers.fetchWithRetry('https://api.example.test/ra-clamp', {}, {
      maxRetries: 3,
      timeoutMs: 180,
      fetchFn: async () => ({
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '120' }),
        body: { cancel: async () => {} }
      })
    });
    assert.strictEqual(raClampedRes.status, 429);
    assert.ok(Date.now() - raStart < 500, 'Retry-After exceeding remaining deadline must return promptly without waiting 120s');

    const hangStart = Date.now();
    await assert.rejects(
      () => helpers.fetchWithRetry('https://api.example.test/hang', {}, {
        maxRetries: 2,
        timeoutMs: 160,
        perRequestTimeoutMs: 30000,
        fetchFn: async (_u, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        })
      }),
      /timeout/i
    );
    const hangElapsed = Date.now() - hangStart;
    assert.ok(hangElapsed < 700, `Per-request timeout must be clamped to remaining deadline (elapsed=${hangElapsed}ms)`);

    // 8g. gateway.js video polling survives transient 429/502/503/504, fails fast on 401/403, and clamps poll deadline
    let flakyPollCount = 0;
    let fatalPollCount = 0;
    const flakyServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        if (req.url === '/v1/videos/generations' && req.method === 'POST') {
          if (body && body.prompt === 'FLAKY_POLL') {
            flakyPollCount = 0;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'job_flaky', status: 'queued' }));
            return;
          }
          if (body && body.prompt === 'FATAL_POLL_403') {
            fatalPollCount = 0;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'job_fatal_403', status: 'queued' }));
            return;
          }
          if (body && body.prompt === 'HANG_POLL_DEADLINE') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'job_hang', status: 'queued' }));
            return;
          }
        }
        if (req.url === '/v1/videos/generations/job_flaky' && req.method === 'GET') {
          flakyPollCount++;
          if (flakyPollCount === 1) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.02' });
            res.end(JSON.stringify({ error: { message: 'rate limited' } }));
            return;
          }
          if (flakyPollCount === 2) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'temporarily unavailable' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'job_flaky',
            status: 'completed',
            video_url: `http://127.0.0.1:${flakyServer.address().port}/media/flaky.mp4`
          }));
          return;
        }
        if (req.url === '/v1/videos/generations/job_fatal_403' && req.method === 'GET') {
          fatalPollCount++;
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Forbidden key' } }));
          return;
        }
        if (req.url === '/v1/videos/generations/job_hang' && req.method === 'GET') {
          // Intentionally hang longer than timeoutMs to verify deadline clamping
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ id: 'job_hang', status: 'processing' }));
            }
          }, 3000).unref();
          return;
        }
        if (req.url === '/media/flaky.mp4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4' });
          res.end(mp4Buf);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise(resolve => flakyServer.listen(0, '127.0.0.1', resolve));
    try {
      const flakyBaseUrl = `http://127.0.0.1:${flakyServer.address().port}`;
      const flakyEnv = {
        VIDEOGEN_GATEWAY_URL: flakyBaseUrl,
        VIDEOGEN_GATEWAY_API_KEY: SECRET_TEST_KEY,
        VIDEOGEN_GATEWAY_TIMEOUT_MS: '8000',
        VIDEOGEN_GATEWAY_POLL_INTERVAL_MS: '15'
      };
      const flakyOut = path.join(tmpDir, 'flaky_poll.mp4');
      const flakyRes = await providers.generateVideo({
        prompt: 'FLAKY_POLL',
        outputPath: flakyOut,
        provider: 'gateway',
        model: 'fal-ai/kling-v2',
        retryBaseDelayMs: 15,
        env: flakyEnv
      });
      assert.strictEqual(flakyRes.probe.valid, true);
      assert.strictEqual(flakyPollCount, 3, 'Video polling must survive transient 429 and 503 blips and finish');

      await assert.rejects(
        () => providers.generateVideo({
          prompt: 'FATAL_POLL_403',
          outputPath: path.join(tmpDir, 'fatal_poll.mp4'),
          provider: 'gateway',
          model: 'fal-ai/kling-v2',
          retryBaseDelayMs: 10,
          env: flakyEnv
        }),
        /Gateway HTTP 403/i
      );
      assert.strictEqual(fatalPollCount, 1, 'Fatal HTTP 403 during polling must fail fast without retrying');

      const pollHangStart = Date.now();
      await assert.rejects(
        () => providers.generateVideo({
          prompt: 'HANG_POLL_DEADLINE',
          outputPath: path.join(tmpDir, 'hang_poll.mp4'),
          provider: 'gateway',
          model: 'fal-ai/kling-v2',
          timeoutMs: 240,
          pollIntervalMs: 15,
          env: flakyEnv
        }),
        /timeout/i
      );
      const pollHangElapsed = Date.now() - pollHangStart;
      assert.ok(pollHangElapsed < 1200, `Gateway video poll must clamp to remaining deadline (elapsed=${pollHangElapsed}ms)`);
    } finally {
      if (typeof flakyServer.closeAllConnections === 'function') flakyServer.closeAllConnections();
      await new Promise(resolve => flakyServer.close(resolve));
    }

    // 8h. Stalled body abort clamping, mid-flight caller AbortSignal (body + polling sleep), structured errors, EAI_AGAIN retry & taxonomy
    const stallServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v1/chat/completions' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"partial":');
          return;
        }
        if (req.url === '/v1/images/generations' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            data: [{ url: `http://127.0.0.1:${stallServer.address().port}/media/stalled.png` }]
          }));
          return;
        }
        if (req.url === '/media/stalled.png' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.write(Buffer.alloc(16, 0x42));
          return;
        }
        if (req.url === '/v1/videos/generations' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'job_sleep_abort', status: 'queued' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
    try {
      const stallBaseUrl = `http://127.0.0.1:${stallServer.address().port}`;
      const stallEnv = {
        VIDEOGEN_GATEWAY_URL: stallBaseUrl,
        VIDEOGEN_GATEWAY_API_KEY: SECRET_TEST_KEY
      };

      const jsonBodyStart = Date.now();
      await assert.rejects(
        () => gateway.generateText({
          prompt: 'stalled json body',
          timeoutMs: 180,
          maxRetries: 0,
          env: stallEnv
        }),
        err => err && err.code === 'PROVIDER_TIMEOUT' && err.provider === 'gateway'
      );
      assert.ok(Date.now() - jsonBodyStart < 1000, 'Stalled JSON body must abort at deadline');

      const jsonAbortAc = new AbortController();
      setTimeout(() => jsonAbortAc.abort(), 80);
      const jsonAbortStart = Date.now();
      await assert.rejects(
        () => gateway.generateText({
          prompt: 'caller abort during json body',
          timeoutMs: 10000,
          maxRetries: 0,
          signal: jsonAbortAc.signal,
          env: stallEnv
        }),
        err => err && err.code === 'ABORT_ERR' && err.name === 'AbortError' && err.retryable === false && err.provider === 'gateway'
      );
      assert.ok(Date.now() - jsonAbortStart < 1000, 'Mid-body caller abort on JSON must cancel promptly');

      const mediaBodyStart = Date.now();
      await assert.rejects(
        () => gateway.generateImage({
          prompt: 'stalled media body',
          outputPath: path.join(tmpDir, 'stalled_dl.png'),
          timeoutMs: 180,
          maxRetries: 0,
          env: stallEnv
        }),
        err => err && err.code === 'PROVIDER_TIMEOUT' && err.provider === 'gateway'
      );
      assert.ok(Date.now() - mediaBodyStart < 1000, 'Stalled media download body must abort at deadline');

      const mediaAbortAc = new AbortController();
      setTimeout(() => mediaAbortAc.abort(new Error('stop download')), 80);
      const mediaAbortStart = Date.now();
      await assert.rejects(
        () => gateway.generateImage({
          prompt: 'caller abort during media body',
          outputPath: path.join(tmpDir, 'aborted_dl.png'),
          timeoutMs: 10000,
          maxRetries: 0,
          signal: mediaAbortAc.signal,
          env: stallEnv
        }),
        err => err && err.code === 'ABORT_ERR' && err.name === 'AbortError' && err.retryable === false && /stop download/i.test(err.message)
      );
      assert.ok(Date.now() - mediaAbortStart < 1000, 'Mid-body caller abort on media download must cancel promptly');

      const pollAbortAc = new AbortController();
      setTimeout(() => pollAbortAc.abort(), 80);
      const pollAbortStart = Date.now();
      await assert.rejects(
        () => gateway.generateVideo({
          prompt: 'abort during polling sleep',
          outputPath: path.join(tmpDir, 'aborted_poll.mp4'),
          model: 'fal-ai/kling-v2',
          timeoutMs: 15000,
          pollIntervalMs: 10000,
          signal: pollAbortAc.signal,
          env: stallEnv
        }),
        err => err && err.code === 'ABORT_ERR' && err.name === 'AbortError' && err.retryable === false && err.provider === 'gateway'
      );
      assert.ok(Date.now() - pollAbortStart < 1000, 'generateVideo polling sleep must wake immediately on AbortSignal');
    } finally {
      if (typeof stallServer.closeAllConnections === 'function') stallServer.closeAllConnections();
      await new Promise(resolve => stallServer.close(resolve));
    }

    // Structured provider errors preserved through fetchWithRetry + transient EAI_AGAIN DNS retried
    let enotfoundLookups = 0;
    await assert.rejects(
      () => gateway.generateText({
        prompt: 'dns enotfound',
        gatewayUrl: 'https://missing.example.invalid',
        maxRetries: 2,
        dnsLookupFn: async () => {
          enotfoundLookups++;
          throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
        },
        fetchFn: async () => { throw new Error('must not fetch'); }
      }),
      err => err && err.code === 'PROVIDER_DNS_ERROR' && err.retryable === false
    );
    assert.strictEqual(enotfoundLookups, 1, 'Non-transient ENOTFOUND must not retry');

    let eaiLookups = 0;
    const eaiRes = await gateway.generateText({
      prompt: 'dns eai again',
      gatewayUrl: 'https://transient.example.invalid',
      maxRetries: 2,
      retryBaseDelayMs: 5,
      sleepFn: async () => {},
      dnsLookupFn: async () => {
        eaiLookups++;
        if (eaiLookups === 1) {
          throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ choices: [{ message: { content: 'EAI_RECOVERED' }, finish_reason: 'stop' }] })
      })
    });
    assert.strictEqual(eaiLookups, 2, 'Transient EAI_AGAIN DNS error must be retried');
    assert.strictEqual(eaiRes.text, 'EAI_RECOVERED');

    await assert.rejects(
      () => gateway.generateText({
        prompt: 'too many redirects',
        gatewayUrl: 'https://redir.example.invalid',
        maxRetries: 2,
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async () => ({
          ok: false,
          status: 302,
          headers: new Headers({ location: 'https://redir.example.invalid/loop' }),
          body: { cancel: async () => {} }
        })
      }),
      err => err && err.code === 'PROVIDER_TOO_MANY_REDIRECTS' && err.retryable === false
    );

    // Gateway SSRF & config error taxonomy + renderStoryboard fail-fast on SSRF media redirect
    assert.throws(
      () => gateway.validateGatewayUrl('http://api.openai.com'),
      err => err && err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true && err.retryable === false
    );
    assert.throws(
      () => gateway.validateMediaDownloadUrl('http://evil.example.com/a.mp4', mockBaseUrl),
      err => err && err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true && err.retryable === false
    );
    assert.throws(
      () => gateway.validateRequest({ env: {} }),
      err => err && err.code === 'PROVIDER_CONFIG_ERROR' && err.fatal === true && err.retryable === false
    );
    assert.throws(
      () => gateway.validateRequest({ modality: 'video', env: mockEnv }),
      err => err && err.code === 'PROVIDER_CONFIG_ERROR' && err.fatal === true && err.retryable === false
    );
    const reqCountBeforeSsrfSb = seenRequests.length;
    await assert.rejects(
      () => providers.renderStoryboard({
        project_name: 'gw_ssrf_fail_fast',
        shots: [
          { id: 'shot_01', type: 'image', image_prompt: 'REDIRECT_TO_INTERNAL' },
          { id: 'shot_02', type: 'image', image_prompt: 'SHOULD_NEVER_RUN' }
        ]
      }, { provider: 'gateway', rendersDir: path.join(tmpDir, 'renders_ssrf_ff'), env: mockEnv }),
      err => err && err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
    );
    assert.ok(
      !seenRequests.slice(reqCountBeforeSsrfSb).some(r => r.body && r.body.prompt === 'SHOULD_NEVER_RUN'),
      'SSRF media redirect must fail fast and abort remaining shots in renderStoryboard'
    );
    console.log('  [PASS] F-09 fetchWithRetry, error taxonomy & gateway polling resilience verified.\n');

    // =========================================================================
    // Test 9: F-10 Symlink-Safe Atomic Writes, buildVisionImagePart & DNS SSRF
    // =========================================================================
    console.log('Test 9: F-10 symlink-safe atomic writes, buildVisionImagePart SSRF/path/size guards & DNS-rebinding SSRF...');

    // 9a. Escaping symlink at outputPath MUST be rejected by lifecycle.writeFileAtomically (target untouched)
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-symlink-outside-'));
    const insideDir = path.join(tmpDir, 'symlink_inside');
    fs.mkdirSync(insideDir, { recursive: true });
    try {
      const outsideVictim = path.join(outsideDir, 'victim.png');
      fs.writeFileSync(outsideVictim, 'UNTOUCHED_SECRET');
      const escapingSymlink = path.join(insideDir, 'escape_out.png');
      fs.symlinkSync(outsideVictim, escapingSymlink);

      await assert.rejects(
        () => providers.generateImage({
          prompt: 'Symlink escape attempt',
          outputPath: escapingSymlink,
          provider: 'gateway',
          model: 'openai/gpt-image-1',
          env: mockEnv
        }),
        /escaping symlink/i
      );
      assert.strictEqual(fs.readFileSync(outsideVictim, 'utf8'), 'UNTOUCHED_SECRET', 'Escaping symlink target must remain untouched');

      // 9b. buildVisionImagePart SSRF URL rejection
      for (const badUrl of [
        'http://127.0.0.1:9222/json',
        'https://127.0.0.1:9222/img.png',
        'https://localhost/img.png',
        'https://169.254.169.254/latest/meta-data',
        'https://10.0.0.5/internal.png',
        'https://[::ffff:169.254.169.254]/img.png',
        'http://evil.example.com/img.png',
        'file:///etc/passwd',
        'https://user:pass@example.com/img.png'
      ]) {
        assert.throws(
          () => gateway.buildVisionImagePart({ url: badUrl }),
          /SSRF|không hợp lệ|credentials|loopback|nội bộ|HTTP không an toàn/i,
          `buildVisionImagePart must reject SSRF URL: ${badUrl}`
        );
      }

      // Explicit allowLocal opt-in allows loopback http(s) URL for local gateways/tests
      const localAllowedPart = gateway.buildVisionImagePart('http://127.0.0.1:4000/img.png', { allowLocal: true });
      assert.strictEqual(localAllowedPart.image_url.url, 'http://127.0.0.1:4000/img.png');

      // 9c. buildVisionImagePart local path containment, escaping symlink, and max-bytes rejection
      const safeVisionRoot = path.join(tmpDir, 'vision_safe');
      fs.mkdirSync(safeVisionRoot, { recursive: true });
      const validLocalImg = path.join(safeVisionRoot, 'ok.png');
      fs.writeFileSync(validLocalImg, pngBuf1);

      const okPart = gateway.buildVisionImagePart({ path: validLocalImg }, { allowedRoots: [safeVisionRoot], maxVisionImageBytes: 1024 * 1024 });
      assert.ok(okPart.image_url.url.startsWith('data:image/png;base64,'));

      // Path escape outside allowedRoots
      const outsideImg = path.join(outsideDir, 'outside.png');
      fs.writeFileSync(outsideImg, pngBuf1);
      assert.throws(
        () => gateway.buildVisionImagePart({ path: outsideImg }, { allowedRoots: [safeVisionRoot] }),
        /ngoài thư mục được phép/i
      );
      assert.throws(
        () => gateway.buildVisionImagePart({ path: '../outside.png' }, { baseDir: safeVisionRoot, allowedRoots: [safeVisionRoot] }),
        /ngoài thư mục được phép/i
      );

      // Escaping symlink inside allowedRoots pointing to outsideImg
      const visionSymlink = path.join(safeVisionRoot, 'link_escape.png');
      fs.symlinkSync(outsideImg, visionSymlink);
      assert.throws(
        () => gateway.buildVisionImagePart({ path: visionSymlink }, { allowedRoots: [safeVisionRoot] }),
        /symlink/i
      );

      // Oversized local image rejected via statSync BEFORE read
      assert.throws(
        () => gateway.buildVisionImagePart({ path: validLocalImg }, { allowedRoots: [safeVisionRoot], maxVisionImageBytes: 16 }),
        /vượt quá giới hạn/i
      );

      // 9d. DNS-resolved IP SSRF validation rejects hostnames resolving to loopback/private/metadata/zone-scoped IPv6 IPs
      for (const badIp of ['127.0.0.1', '::1', '::1%lo0', '169.254.169.254', '10.0.0.8', '192.168.1.50', 'fe80::1', 'fe80::1%eth0', 'fe80::1%2', '::ffff:169.254.169.254%eth0', 'fc00::1']) {
        await assert.rejects(
          () => gateway.validateResolvedGatewayUrl('https://rebind.attacker.example/v1', {
            dnsLookupFn: async () => [{ address: badIp, family: badIp.includes(':') ? 6 : 4 }]
          }),
          err => err && err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true && /DNS-rebinding SSRF/i.test(err.message),
          `Must reject DNS resolution to ${badIp}`
        );
      }

      // allowLocal opt-in (for Vision loopback URLs) MUST NOT disable DNS-rebinding loopback rejection for remote hostnames
      await assert.rejects(
        () => gateway.validateResolvedGatewayUrl('https://rebind.attacker.example/v1', {
          allowLocal: true,
          dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
        }),
        err => err && err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
      );
      await assert.rejects(
        () => gateway.validateResolvedMediaDownloadUrl('https://rebind.attacker.example/a.png', 'https://gateway.public.example', {
          allowLocal: true,
          dnsLookupFn: async () => [{ address: 'fe80::1%eth0', family: 6 }]
        }),
        err => err && err.code === 'PROVIDER_SSRF_BLOCKED' && err.fatal === true
      );
      assert.strictEqual(
        await gateway.validateResolvedGatewayUrl('http://127.0.0.1:4000/v1', { allowLocal: true }),
        'http://127.0.0.1:4000/v1'
      );

      // Remote hostname resolving to public IP passes; network fetch is NEVER called when DNS check blocks
      const publicOk = await gateway.validateResolvedGatewayUrl('https://gateway.public.example/v1', {
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }]
      });
      assert.strictEqual(publicOk, 'https://gateway.public.example/v1');

      let ssrfFetchHits = 0;
      await assert.rejects(
        () => gateway.generateText({
          prompt: 'Should be blocked by DNS SSRF before fetch',
          gatewayUrl: 'https://rebind.attacker.example',
          dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
          fetchFn: async () => {
            ssrfFetchHits++;
            throw new Error('fetchFn must not be called');
          }
        }),
        /DNS-rebinding SSRF/i
      );
      assert.strictEqual(ssrfFetchHits, 0, 'DNS SSRF rejection must happen before fetch() is invoked');
    } finally {
      try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
    }
    console.log('  [PASS] F-10 symlink-safe atomic writes, vision guards & DNS-rebinding SSRF verified.\n');

    // =========================================================================
    // Test 10: F-12 Streaming & Chunked File Hashing Parity
    // =========================================================================
    console.log('Test 10: F-12 streaming MD5 (hashFileMd5Stream / hashFileMd5ChunkedSync) parity with buffered MD5...');
    const multiChunkFile = path.join(tmpDir, 'multi_chunk_payload.bin');
    const bigBuf = crypto.randomBytes(210 * 1024 + 37); // > 3x 64 KiB chunks with unaligned tail
    fs.writeFileSync(multiChunkFile, bigBuf);
    const expectedMd5 = crypto.createHash('md5').update(bigBuf).digest('hex');
    const streamedMd5 = await helpers.hashFileMd5Stream(multiChunkFile);
    const chunkedSyncMd5 = helpers.hashFileMd5ChunkedSync(multiChunkFile);
    assert.strictEqual(streamedMd5, expectedMd5, 'hashFileMd5Stream must match buffered MD5 exactly');
    assert.strictEqual(chunkedSyncMd5, expectedMd5, 'hashFileMd5ChunkedSync must match buffered MD5 exactly');
    assert.strictEqual(await lifecycle.hashFileMd5Stream(multiChunkFile), expectedMd5);
    await assert.rejects(() => helpers.hashFileMd5Stream(path.join(tmpDir, 'does_not_exist.bin')));
    console.log('  [PASS] F-12 streaming & chunked MD5 hashing verified.\n');

    // =========================================================================
    // Test 11: F-30 No Trailing postImageDelayMs & PR4 computeShotContentHash Readiness
    // =========================================================================
    console.log('Test 11: F-30 postImageDelayMs skipped after final shot & PR4 computeShotContentHash fields...');
    let delayCalls = [];
    let delayRenderSeq = 0;
    providers.registerProvider({
      id: 'mock-delayed',
      name: 'Mock Delayed Image Provider',
      postImageDelayMs: 3500,
      capabilities: { image: true, video: false, video_ingredients: false, character_sheet: false, llm: false },
      async generateImage({ outputPath }) {
        delayRenderSeq++;
        const buf = makeSolidPng((delayRenderSeq * 40) % 255, (delayRenderSeq * 70) % 255, 120);
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });
        fs.writeFileSync(outputPath, buf);
        return { path: outputPath, size: buf.length, provider: 'mock-delayed', model: 'm1' };
      }
    });
    try {
      const delayDir = path.join(tmpDir, 'delay_renders');
      // 1-shot storyboard -> 0 post-image delays
      delayCalls = [];
      await providers.renderStoryboard({
        project_name: 'delay_single',
        shots: [{ id: 'shot_01', type: 'image', image_prompt: 'Single shot' }]
      }, {
        provider: 'mock-delayed',
        model: 'm1',
        rendersDir: delayDir,
        sleepFn: async (ms) => { delayCalls.push(ms); }
      });
      assert.strictEqual(delayCalls.length, 0, 'Single-shot image render must NOT sleep postImageDelayMs after final shot');

      // 2-shot storyboard -> exactly 1 delay (between shot 1 and shot 2, NOT after shot 2)
      delayCalls = [];
      await providers.renderStoryboard({
        project_name: 'delay_pair',
        shots: [
          { id: 'shot_01', type: 'image', image_prompt: 'First shot' },
          { id: 'shot_02', type: 'image', image_prompt: 'Second shot' }
        ]
      }, {
        provider: 'mock-delayed',
        model: 'm1',
        rendersDir: delayDir,
        sleepFn: async (ms) => { delayCalls.push(ms); }
      });
      assert.deepStrictEqual(delayCalls, [3500], 'Two-shot image render must sleep once between shots and skip trailing sleep');

      // Re-rendering shot_01 when shot_02 is already cached -> 0 delays
      delayCalls = [];
      await providers.renderStoryboard({
        project_name: 'delay_pair',
        shots: [
          { id: 'shot_01', type: 'image', image_prompt: 'First shot UPDATED' },
          { id: 'shot_02', type: 'image', image_prompt: 'Second shot' }
        ]
      }, {
        provider: 'mock-delayed',
        model: 'm1',
        rendersDir: delayDir,
        sleepFn: async (ms) => { delayCalls.push(ms); }
      });
      assert.strictEqual(delayCalls.length, 0, 'Must skip postImageDelayMs when all remaining planned shots are cached');
    } finally {
      providers.unregisterProvider('mock-delayed');
    }

    // PR4 cache-hash readiness: backward-compatible when omitted, sensitive to each PR4 field + file contents
    const pr4BaseShot = { id: 'shot_01', flow_prompt: 'Cinematic sunrise drone reveal' };
    const baseHash = helpers.computeShotContentHash(pr4BaseShot, {
      isShotImage: false,
      resolution: '1080p',
      provider: 'google-flow',
      model: 'omni-1.2'
    });
    const baseHashExplicitFalse = helpers.computeShotContentHash(
      { ...pr4BaseShot, strip_audio: false, first_frame: undefined, last_frame: undefined, extend_from: undefined, previous_interaction_id: undefined },
      { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' }
    );
    assert.strictEqual(baseHash, baseHashExplicitFalse, 'Absent/false PR4 fields must remain 100% backward compatible');

    const frame1Path = path.join(tmpDir, 'first_frame.png');
    const frame2Path = path.join(tmpDir, 'last_frame.png');
    const extClipPath = path.join(tmpDir, 'extend_src.mp4');
    fs.writeFileSync(frame1Path, pngBuf1);
    fs.writeFileSync(frame2Path, pngBuf2);
    fs.writeFileSync(extClipPath, mp4Buf);

    const hFirstFrame = helpers.computeShotContentHash({ ...pr4BaseShot, first_frame: frame1Path }, { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' });
    const hLastFrame = helpers.computeShotContentHash({ ...pr4BaseShot, first_frame: frame1Path, last_frame: frame2Path }, { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' });
    const hStripAudio = helpers.computeShotContentHash({ ...pr4BaseShot, strip_audio: true }, { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' });
    const hExtendFrom = helpers.computeShotContentHash({ ...pr4BaseShot, extend_from: extClipPath }, { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' });
    const hPrevInteraction = helpers.computeShotContentHash({ ...pr4BaseShot, previous_interaction_id: 'inter_abc_123' }, { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' });

    assert.notStrictEqual(hFirstFrame, baseHash, 'first_frame must invalidate hash');
    assert.notStrictEqual(hLastFrame, hFirstFrame, 'last_frame must invalidate hash');
    assert.notStrictEqual(hStripAudio, baseHash, 'strip_audio: true must invalidate hash');
    assert.notStrictEqual(hExtendFrom, baseHash, 'extend_from must invalidate hash');
    assert.notStrictEqual(hPrevInteraction, baseHash, 'previous_interaction_id must invalidate hash');

    // Modifying local first_frame file bytes on disk must invalidate hash
    fs.writeFileSync(frame1Path, Buffer.concat([pngBuf1, Buffer.from('mutated')]));
    const hFirstFrameMutated = helpers.computeShotContentHash({ ...pr4BaseShot, first_frame: frame1Path }, { isShotImage: false, resolution: '1080p', provider: 'google-flow', model: 'omni-1.2' });
    assert.notStrictEqual(hFirstFrameMutated, hFirstFrame, 'Modifying local first_frame file must invalidate content hash');
    console.log('  [PASS] F-30 postImageDelayMs & PR4 computeShotContentHash readiness verified.\n');

    console.log('=== ALL UNIFIED PROVIDER REGISTRY & FLOW MODELS TESTS PASSED ===');
  } finally {
    if (mockServer) {
      await new Promise(resolve => mockServer.close(resolve));
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
})().catch(err => {
  console.error('\n[FAIL] Provider registry & models test suite failed:', err);
  process.exit(1);
});

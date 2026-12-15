const assert = require('assert');
const vm = require('vm');
const flow = require('../engine/flow');

console.log('=== RUNNING GOOGLE FLOW NEW-UI DOM FIXES TEST SUITE ===\n');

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
    this._innerText = opts.innerText !== undefined ? opts.innerText : null;
    this._textContent = opts.textContent !== undefined ? opts.textContent : null;
    this.hidden = Boolean(opts.hidden);
    if (this.hidden && !this.attrs.has('hidden')) {
      this.attrs.set('hidden', '');
    }
    this.style = {
      display: opts.display || (this.hidden ? 'none' : 'flex'),
      visibility: opts.visibility || 'visible'
    };
    this.rect = opts.rect || (this.hidden || this.style.display === 'none'
      ? { x: 0, y: 0, width: 0, height: 0 }
      : { x: 100, y: 100, width: 140, height: 36 });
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

  get textContent() {
    if (this._textContent !== null) return this._textContent;
    if (this.children.length > 0) {
      return this.children.map(c => c.textContent).join(' ').replace(/\s+/g, ' ').trim();
    }
    return this._innerText || '';
  }

  get innerText() {
    if (this._innerText !== null) return this._innerText;
    return this.textContent;
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(c => c !== this);
    this.parent = null;
  }

  cloneNode(deep = false) {
    const clone = new FakeElement(this.tagName, {
      classes: Array.from(this.classes),
      attrs: Object.fromEntries(this.attrs.entries()),
      innerText: this._innerText !== null ? this._innerText : undefined,
      textContent: this._textContent !== null ? this._textContent : undefined,
      hidden: this.hidden,
      display: this.style.display,
      visibility: this.style.visibility,
      rect: { ...this.rect },
      disabled: this.disabled
    });
    if (deep) {
      for (const ch of this.children) {
        clone.appendChild(ch.cloneNode(true));
      }
    }
    return clone;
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
    return { ...this.rect };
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

class FakeNewFlowDomCdp {
  constructor(state = {}) {
    this.state = {
      pathname: state.pathname !== undefined ? state.pathname : '/project/test-proj-01',
      onHomePage: Boolean(state.onHomePage),
      homeCreateButtonKind: state.homeCreateButtonKind || 'grid', // 'grid' | 'fallback_en' | 'none'
      createdProjectClicks: 0,
      mode: state.mode || 'video',
      subMode: state.subMode || 'frames',
      ratio: state.ratio || '16:9',
      resolution: state.resolution || '720p',
      outputCount: state.outputCount || 'x2',
      durationLabel: state.durationLabel || '8 giây',
      activeModelDisplay: state.activeModelDisplay || 'Veo 3.1 - Lite',
      videoDropdownOptions: state.videoDropdownOptions || [
        { rawText: 'Omni 1.2 Flash', selectedDisplay: 'Omni 1.2 Flash' },
        { rawText: 'Veo 3.1 - Lite', selectedDisplay: 'Veo 3.1 - Lite' }
      ],
      imageDropdownOptions: state.imageDropdownOptions || [
        { rawText: '🍌 Nano Banana Pro\nSẽ ngừng hoạt động vào ngày 22 thg 12', selectedDisplay: 'Nano Banana Pro' },
        { rawText: '🍌 Nano Banana 3', selectedDisplay: 'Nano Banana 3' }
      ],
      libraryNavKind: state.libraryNavKind || 'new', // 'new' | 'english' | 'legacy'
      libraryActive: Boolean(state.libraryActive),
      libraryClicks: 0,
      popoverOpen: Boolean(state.popoverOpen),
      modelDropdownOpen: false,
      accountPanelOpen: false,
      accountPanelIgnoreEscape: Boolean(state.accountPanelIgnoreEscape),
      accountPanelCloseClicks: 0,
      accountHeaderAria: state.accountHeaderAria || 'Thông tin về tài khoản',
      hasAccountButton: state.hasAccountButton !== false,
      creditsText: state.creditsText !== undefined ? state.creditsText : '140 tín dụng Google Flow',
      refreshLabel: state.refreshLabel !== undefined ? state.refreshLabel : 'Đặt lại lúc 10:45 vào 17 thg 12',
      accountBadge: state.accountBadge !== undefined ? state.accountBadge : 'ULTRA',
      creditBannerText: state.creditBannerText !== undefined ? state.creditBannerText : '',
      ingredientOverlayOpen: Boolean(state.ingredientOverlayOpen),
      clickedTabLabels: [],
      escapePresses: 0,
      popoverOpenedCount: 0,
      x1Clicks: 0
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
      } else if (this.state.popoverOpen) {
        this.state.popoverOpen = false;
      } else if (this.state.accountPanelOpen) {
        if (!this.state.accountPanelIgnoreEscape) {
          this.state.accountPanelOpen = false;
        }
      } else if (this.state.ingredientOverlayOpen) {
        this.state.ingredientOverlayOpen = false;
      }
    }
    return {};
  }

  getTriggerText() {
    const ratioTok = `crop_${this.state.ratio.replace(':', '_')}`;
    if (this.state.mode === 'video') {
      return `Video · ${this.state.resolution} · ${this.state.durationLabel} ${ratioTok} ${this.state.outputCount}`;
    }
    return `🍌 ${this.state.activeModelDisplay} ${ratioTok} ${this.state.outputCount}`;
  }

  buildDocument() {
    const root = new FakeElement('BODY');
    const st = this.state;

    // Header user icon (present on both home page and project page)
    if (st.hasAccountButton) {
      const userIcon = new FakeElement('FLOW-HEADER-USER-ICON');
      userIcon.appendChild(new FakeElement('BUTTON', {
        classes: ['header-user-button'],
        attrs: { 'aria-label': st.accountHeaderAria },
        onClick: () => { st.accountPanelOpen = true; }
      }));
      root.appendChild(userIcon);
    }

    if (st.accountPanelOpen) {
      const panel = new FakeElement('FLOW-ACCOUNT-PANEL');
      if (st.accountBadge) {
        panel.appendChild(new FakeElement('SPAN', { classes: ['account-badge'], innerText: st.accountBadge }));
      }
      if (st.creditsText) {
        panel.appendChild(new FakeElement('SPAN', { classes: ['credits-count'], innerText: st.creditsText }));
      }
      if (st.refreshLabel) {
        panel.appendChild(new FakeElement('SPAN', { classes: ['refresh-daily-label'], innerText: st.refreshLabel }));
      }
      panel.appendChild(new FakeElement('BUTTON', {
        classes: ['close-btn'],
        attrs: { 'aria-label': 'Đóng bảng điều khiển tài khoản' },
        innerText: 'close',
        onClick: () => {
          st.accountPanelCloseClicks++;
          st.accountPanelOpen = false;
        }
      }));
      root.appendChild(panel);
    }

    // Credit banner custom element
    root.appendChild(new FakeElement('FLOW-CREDIT-BANNER', {
      innerText: st.creditBannerText
    }));

    if (st.onHomePage) {
      const home = new FakeElement('FLOW-HOME-PAGE');
      // Hidden settings-trigger-button inside home agent banner (exact live P0 bug!)
      home.appendChild(new FakeElement('BUTTON', {
        classes: ['settings-trigger-button'],
        hidden: true,
        display: 'none',
        rect: { x: 0, y: 0, width: 0, height: 0 },
        attrs: { 'aria-label': 'Điều kiện kích hoạt cài đặt', hidden: '' },
        innerText: ''
      }));

      if (st.homeCreateButtonKind === 'grid') {
        home.appendChild(new FakeElement('BUTTON', {
          classes: ['projects-grid-new-project-button'],
          innerText: 'add Dự án mới',
          onClick: () => {
            st.createdProjectClicks++;
            st.onHomePage = false;
            st.pathname = '/project/new-proj-999';
          }
        }));
      } else if (st.homeCreateButtonKind === 'fallback_en') {
        home.appendChild(new FakeElement('BUTTON', {
          innerText: 'New project',
          onClick: () => {
            st.createdProjectClicks++;
            st.onHomePage = false;
            st.pathname = '/project/new-proj-en';
          }
        }));
      }
      root.appendChild(home);
      return root;
    }

    // Project sidebar navigation
    const navList = new FakeElement('FLOW-PROJECT-NAV-LIST');
    if (st.libraryNavKind === 'new') {
      navList.appendChild(new FakeElement('A', {
        classes: st.libraryActive ? ['library-nav-item', 'active'] : ['library-nav-item'],
        attrs: st.libraryActive ? { 'aria-current': 'page' } : {},
        innerText: 'folder Thư viện add',
        onClick: () => {
          st.libraryClicks++;
          st.libraryActive = true;
        }
      }));
    } else if (st.libraryNavKind === 'english') {
      navList.appendChild(new FakeElement('A', {
        classes: st.libraryActive ? ['mdc-list-item', 'mdc-list-item--activated'] : ['mdc-list-item'],
        innerText: 'folder Library',
        onClick: () => {
          st.libraryClicks++;
          st.libraryActive = true;
        }
      }));
    } else {
      navList.appendChild(new FakeElement('MAT-LIST-ITEM', {
        classes: st.libraryActive ? ['mdc-list-item', 'mdc-list-item--activated'] : ['mdc-list-item'],
        innerText: 'Tất cả nội dung nghe nhìn',
        onClick: () => {
          st.libraryClicks++;
          st.libraryActive = true;
        }
      }));
    }
    root.appendChild(navList);

    // Visible project settings trigger
    root.appendChild(new FakeElement('BUTTON', {
      classes: ['settings-trigger-button'],
      display: 'flex',
      rect: { x: 200, y: 800, width: 220, height: 40 },
      innerText: this.getTriggerText(),
      onClick: () => {
        st.popoverOpen = true;
        st.popoverOpenedCount++;
      }
    }));

    if (st.popoverOpen) {
      const pane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
      pane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.mode === 'image' ? 'true' : 'false' },
        innerText: 'image Hình ảnh',
        onClick: () => { st.mode = 'image'; }
      }));
      pane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.mode === 'video' ? 'true' : 'false' },
        innerText: 'videocam Video',
        onClick: () => { st.mode = 'video'; }
      }));
      pane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.subMode === 'ingredients' ? 'true' : 'false' },
        innerText: 'chrome_extension Thành phần',
        onClick: () => { st.subMode = 'ingredients'; }
      }));
      pane.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'radio', 'aria-checked': st.subMode === 'frames' ? 'true' : 'false' },
        innerText: 'crop_free Khung hình',
        onClick: () => { st.subMode = 'frames'; }
      }));

      for (const r of ['16:9', '9:16']) {
        pane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'radio', 'aria-checked': st.ratio === r ? 'true' : 'false' },
          innerText: `crop_${r.replace(':', '_')} ${r}`,
          onClick: () => { st.ratio = r; }
        }));
      }

      pane.appendChild(new FakeElement('BUTTON', {
        attrs: { 'aria-label': 'Chọn nhóm mô hình' },
        innerText: `${st.activeModelDisplay} arrow_drop_down`,
        onClick: () => { st.modelDropdownOpen = true; }
      }));

      for (const resLabel of ['360p', '720p']) {
        pane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'radio', 'aria-checked': st.resolution === resLabel ? 'true' : 'false' },
          innerText: resLabel,
          onClick: () => { st.resolution = resLabel; }
        }));
      }

      for (const dur of ['4 giây', '6 giây', '8 giây']) {
        pane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'radio', 'aria-checked': st.durationLabel === dur ? 'true' : 'false' },
          innerText: dur,
          onClick: () => { st.durationLabel = dur; }
        }));
      }

      for (const cnt of ['x1', 'x2', 'x3', 'x4']) {
        pane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'radio', 'aria-checked': st.outputCount === cnt ? 'true' : 'false' },
          innerText: cnt,
          onClick: () => {
            st.outputCount = cnt;
            if (cnt === 'x1') st.x1Clicks++;
          }
        }));
      }

      root.appendChild(pane);
    }

    if (st.modelDropdownOpen) {
      const menuPane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
      const opts = st.mode === 'image' ? st.imageDropdownOptions : st.videoDropdownOptions;
      opts.forEach(opt => {
        menuPane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'menuitem' },
          innerText: opt.rawText,
          onClick: () => {
            st.activeModelDisplay = opt.selectedDisplay;
            st.modelDropdownOpen = false;
          }
        }));
      });
      root.appendChild(menuPane);
    }

    if (st.ingredientOverlayOpen) {
      const ingPane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
      const tabDefs = [
        { icon: 'dashboard', label: 'Tất cả' },
        { icon: 'brush', label: 'Kiểu' },
        { icon: 'image', label: 'Hình ảnh' },
        { icon: 'videocam', label: 'Video' },
        { icon: 'voice_selection', label: 'Giọng nói' },
        { icon: 'accessibility_new', label: 'Nhân vật' },
        { icon: 'face', label: 'Hình đại diện' },
        { icon: 'drive_folder_upload', label: 'Tệp tải lên' }
      ];
      for (const td of tabDefs) {
        const item = new FakeElement('MAT-LIST-ITEM', {
          attrs: { role: 'tab' },
          onClick: () => { st.clickedTabLabels.push(td.label); }
        });
        item.appendChild(new FakeElement('MAT-ICON', { textContent: td.icon }));
        item.appendChild(new FakeElement('SPAN', { textContent: td.label }));
        ingPane.appendChild(item);
      }
      root.appendChild(ingPane);
    }

    return root;
  }

  async evaluate(expr) {
    const doc = this.buildDocument();
    const sandbox = {
      document: doc,
      window: {},
      location: {
        pathname: this.state.pathname,
        href: `https://flow.google.com${this.state.pathname}`
      },
      getComputedStyle: (el) => ({
        display: (el && el.style && el.style.display) || 'block',
        visibility: (el && el.style && el.style.visibility) || 'visible'
      }),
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
  // =========================================================================
  // Test 1: Material icon ligature handling in matchIngredientTabLabel & switchIngredientTab
  // =========================================================================
  console.log('Test 1: stripMaterialIconPrefix, matchIngredientTabLabel, findUploadButtonIndex & switchIngredientTab...');

  // Live Flow new-UI Vietnamese labels with Material icon prefixes
  assert.strictEqual(flow.stripMaterialIconPrefix('image Hình ảnh'), 'hình ảnh');
  assert.strictEqual(flow.stripMaterialIconPrefix('videocam Video'), 'video');
  assert.strictEqual(flow.stripMaterialIconPrefix('accessibility_new Nhân vật'), 'nhân vật');
  assert.strictEqual(flow.stripMaterialIconPrefix('drive_folder_upload Tệp tải lên'), 'tệp tải lên');
  assert.strictEqual(flow.stripMaterialIconPrefix('dashboard Tất cả'), 'tất cả');
  assert.strictEqual(flow.stripMaterialIconPrefix('brush Kiểu'), 'kiểu');
  assert.strictEqual(flow.stripMaterialIconPrefix('voice_selection Giọng nói'), 'giọng nói');
  assert.strictEqual(flow.stripMaterialIconPrefix('face Hình đại diện'), 'hình đại diện');
  assert.strictEqual(flow.stripMaterialIconPrefix('image'), 'image', 'Bare "image" must not be stripped away');

  // Positive matches: Vietnamese with Material icons
  assert.strictEqual(flow.matchIngredientTabLabel('image Hình ảnh', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('image\nHình ảnh', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('videocam Video', 'video'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('accessibility_new Nhân vật', 'character'), true);

  // Positive matches: English with Material icons
  assert.strictEqual(flow.matchIngredientTabLabel('image Images', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('image Image', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('videocam Videos', 'video'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('videocam Video', 'video'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('accessibility_new Characters', 'character'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('accessibility_new Character', 'character'), true);

  // Positive matches: plain labels (legacy UI)
  assert.strictEqual(flow.matchIngredientTabLabel('Hình ảnh', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('Images', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('Image', 'image'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('Video', 'video'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('Videos', 'video'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('Nhân vật', 'character'), true);
  assert.strictEqual(flow.matchIngredientTabLabel('Characters', 'character'), true);

  // Negative matches: non-target tabs and cross-type mismatches
  assert.strictEqual(flow.matchIngredientTabLabel('drive_folder_upload Tệp tải lên', 'image'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('drive_folder_upload Tệp tải lên', 'video'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('drive_folder_upload Tệp tải lên', 'upload'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('drive_folder_upload Uploads', 'uploads'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('dashboard Tất cả', 'all'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('brush Kiểu', 'image'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('voice_selection Giọng nói', 'video'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('face Hình đại diện', 'character'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('image Hình ảnh', 'video'), false);
  assert.strictEqual(flow.matchIngredientTabLabel('videocam Video', 'image'), false);

  // findUploadButtonIndex ignores icon-prefixed upload tabs even without role="tab"
  const newUiButtons = [
    { index: 0, role: '', text: 'dashboard Tất cả', ariaLabel: '' },
    { index: 1, role: '', text: 'drive_folder_upload Tệp tải lên', ariaLabel: '' },
    { index: 2, role: '', text: 'drive_folder_upload Uploads', ariaLabel: '' },
    { index: 3, role: 'button', text: 'upload Tải nội dung nghe nhìn lên', ariaLabel: '' }
  ];
  assert.strictEqual(flow.findUploadButtonIndex(newUiButtons), 3, 'Must skip icon-prefixed Uploads tabs and pick actual upload button');

  // switchIngredientTab with vm-backed DOM containing <mat-icon> children
  const tabCdp = new FakeNewFlowDomCdp({ ingredientOverlayOpen: true });
  assert.strictEqual(await flow.switchIngredientTab(tabCdp, 'image'), true);
  assert.strictEqual(await flow.switchIngredientTab(tabCdp, 'video'), true);
  assert.strictEqual(await flow.switchIngredientTab(tabCdp, 'character'), true);
  assert.deepStrictEqual(tabCdp.state.clickedTabLabels, ['Hình ảnh', 'Video', 'Nhân vật']);
  console.log('  [PASS] Material icon ligature handling and switchIngredientTab verified.\n');

  // =========================================================================
  // Test 2: P0 Visibility-aware .settings-trigger-button & home-page "Dự án mới" click
  // =========================================================================
  console.log('Test 2: Home-page hidden settings trigger recovery & new-project cache invalidation...');

  // ensureVideoSettings starting on "/" with hidden .settings-trigger-button -> clicks projects-grid-new-project-button
  const homeVidCdp = new FakeNewFlowDomCdp({
    onHomePage: true,
    pathname: '/',
    mode: 'video',
    subMode: 'frames',
    ratio: '16:9',
    durationLabel: '8 giây',
    activeModelDisplay: 'Veo 3.1 - Lite'
  });
  await flow.ensureVideoSettings({
    model: 'veo-3.1-lite',
    ratio: '9:16',
    clipDuration: 8,
    flowMode: 'ingredients',
    cdp: homeVidCdp
  });
  assert.strictEqual(homeVidCdp.state.createdProjectClicks, 1, 'ensureVideoSettings must click projects-grid-new-project-button on "/"');
  assert.strictEqual(homeVidCdp.state.onHomePage, false);
  assert.strictEqual(homeVidCdp.state.subMode, 'ingredients');
  assert.strictEqual(homeVidCdp.state.ratio, '9:16');
  assert.strictEqual(homeVidCdp.state.outputCount, 'x1');

  const reusedSessionCdp = new FakeNewFlowDomCdp({
    onHomePage: true,
    pathname: '/',
    mode: 'video',
    subMode: 'frames',
    ratio: '9:16',
    durationLabel: '8 giây',
    outputCount: 'x1',
    activeModelDisplay: 'Omni 1.2 Flash'
  });
  reusedSessionCdp._verifiedFlowSettings = 'video:ingredients:9:16:8 giây:veo-3.1-lite';
  await flow.ensureVideoSettings({
    model: 'veo-3.1-lite',
    ratio: '9:16',
    clipDuration: 8,
    flowMode: 'ingredients',
    cdp: reusedSessionCdp
  });
  assert.strictEqual(reusedSessionCdp.state.createdProjectClicks, 1);
  assert.strictEqual(reusedSessionCdp.state.subMode, 'ingredients');
  assert.strictEqual(reusedSessionCdp.state.activeModelDisplay, 'Veo 3.1 - Lite');

  // ensureFlowSettings (image mode) starting on "/" with English "New project" fallback
  const homeImgCdp = new FakeNewFlowDomCdp({
    onHomePage: true,
    pathname: '/',
    homeCreateButtonKind: 'fallback_en',
    mode: 'image',
    ratio: '16:9',
    outputCount: 'x2',
    activeModelDisplay: 'Nano Banana 3'
  });
  await flow.ensureFlowSettings({
    mode: 'image',
    ratio: '16:9',
    model: 'Nano Banana 3',
    cdp: homeImgCdp
  });
  assert.strictEqual(homeImgCdp.state.createdProjectClicks, 1, 'ensureFlowSettings (image) must click New project fallback on "/"');
  assert.strictEqual(homeImgCdp.state.outputCount, 'x1', 'ensureFlowSettings (image) must switch x2 -> x1');
  assert.strictEqual(homeImgCdp.state.x1Clicks, 1);

  // Fail closed when only hidden trigger exists and no create button exists
  const stuckHomeCdp = new FakeNewFlowDomCdp({
    onHomePage: true,
    pathname: '/',
    homeCreateButtonKind: 'none'
  });
  await assert.rejects(
    () => flow.ensureFlowSettings({ mode: 'image', ratio: '16:9', model: 'Nano Banana 3', cdp: stuckHomeCdp }),
    /Flow Preflight Error/i
  );
  console.log('  [PASS] P0 visibility-aware trigger check & home-page New Project click verified.\n');

  // =========================================================================
  // Test 3: P1 Sidebar media library navigation (Thư viện / Library / Tất cả nội dung)
  // =========================================================================
  console.log('Test 3: Sidebar media library navigation (a.library-nav-item, Library, legacy)...');

  const newLibCdp = new FakeNewFlowDomCdp({ libraryNavKind: 'new', libraryActive: false, mode: 'video', ratio: '9:16', durationLabel: '8 giây' });
  await flow.ensureVideoSettings({ model: 'veo-3.1-lite', ratio: '9:16', clipDuration: 8, cdp: newLibCdp });
  assert.strictEqual(newLibCdp.state.libraryClicks, 1, 'Must click inactive a.library-nav-item (Thư viện)');

  // Calling again when active must NOT re-click library nav
  await flow.ensureVideoSettings({ model: 'veo-3.1-lite', ratio: '9:16', clipDuration: 8, cdp: newLibCdp });
  assert.strictEqual(newLibCdp.state.libraryClicks, 1, 'Must not re-click already-active library nav item');

  const enLibCdp = new FakeNewFlowDomCdp({ libraryNavKind: 'english', libraryActive: false, mode: 'video', ratio: '9:16', durationLabel: '8 giây' });
  await flow.ensureVideoSettings({ model: 'veo-3.1-lite', ratio: '9:16', clipDuration: 8, cdp: enLibCdp });
  assert.strictEqual(enLibCdp.state.libraryClicks, 1, 'Must click inactive English Library nav item');

  const legacyLibCdp = new FakeNewFlowDomCdp({ libraryNavKind: 'legacy', libraryActive: false, mode: 'video', ratio: '9:16', durationLabel: '8 giây' });
  await flow.ensureVideoSettings({ model: 'veo-3.1-lite', ratio: '9:16', clipDuration: 8, cdp: legacyLibCdp });
  assert.strictEqual(legacyLibCdp.state.libraryClicks, 1, 'Must keep legacy Tất cả nội dung nav working');
  console.log('  [PASS] Sidebar library navigation verified across VI, EN, and legacy DOMs.\n');

  // =========================================================================
  // Test 4: P1 Auto-default flowMode = 'ingredients' when ingredients.length > 0
  // =========================================================================
  console.log('Test 4: resolveEffectiveFlowMode & auto-defaulting flowMode with ingredients...');

  assert.strictEqual(flow.resolveEffectiveFlowMode(null, [{ type: 'image', name: 'Ref' }]), 'ingredients');
  assert.strictEqual(flow.resolveEffectiveFlowMode(undefined, ['CharA']), 'ingredients');
  assert.strictEqual(flow.resolveEffectiveFlowMode('', [{ type: 'video', name: 'Clip' }]), 'ingredients');
  assert.strictEqual(flow.resolveEffectiveFlowMode('   ', ['Hero']), 'ingredients');
  assert.strictEqual(flow.resolveEffectiveFlowMode('frames', [{ type: 'image', name: 'Ref' }]), 'frames', 'Explicit flowMode must be respected');
  assert.strictEqual(flow.resolveEffectiveFlowMode('Ingredients', []), 'ingredients');
  assert.strictEqual(flow.resolveEffectiveFlowMode(null, []), null);
  assert.strictEqual(flow.resolveEffectiveFlowMode('', []), null);

  // ensureFlowSettings({ mode: 'video', flowMode: null, ingredients: [...] }) switches from Khung hình -> Thành phần
  const autoIngCdp = new FakeNewFlowDomCdp({
    mode: 'video',
    subMode: 'frames',
    ratio: '9:16',
    durationLabel: '8 giây',
    activeModelDisplay: 'Veo 3.1 - Lite'
  });
  await flow.ensureFlowSettings({
    mode: 'video',
    flowMode: null,
    ingredients: [{ type: 'image', name: 'KeyFrame' }],
    ratio: '9:16',
    clipDuration: 8,
    model: 'veo-3.1-lite',
    cdp: autoIngCdp
  });
  assert.strictEqual(autoIngCdp.state.subMode, 'ingredients', 'Unset flowMode with ingredients must switch Frames -> Ingredients');
  assert.ok(String(autoIngCdp._verifiedFlowSettings).startsWith('video:ingredients:'), 'Settings key must reflect auto-defaulted ingredients mode');

  // Calling generateVideoShot with unset flowMode + ingredients forces Ingredients before addIngredient/submitPrompt
  const shotCdp = new FakeNewFlowDomCdp({
    mode: 'video',
    subMode: 'frames',
    ratio: '9:16',
    durationLabel: '8 giây',
    activeModelDisplay: 'Veo 3.1 - Lite',
    creditBannerText: 'Bạn đã hết tín dụng Google Flow'
  });
  // Credit banner aborts safely right at submitPrompt (or addIngredient fails if no add button), AFTER ensureFlowSettings ran!
  await assert.rejects(
    () => flow.generateVideoShot({
      shotId: 'shot_test',
      prompt: 'Test prompt',
      outputPath: '/tmp/never_written.mp4',
      ratio: '9:16',
      clipDuration: 8,
      flowMode: null,
      model: 'veo-3.1-lite',
      ingredients: [{ type: 'character', name: 'Hero' }],
      maxAttempts: 1,
      cdp: shotCdp
    })
  );
  assert.strictEqual(shotCdp.state.subMode, 'ingredients', 'generateVideoShot must auto-default flowMode to ingredients when ingredients.length > 0');
  console.log('  [PASS] Auto-defaulting flowMode="ingredients" with ingredients verified.\n');

  // =========================================================================
  // Test 5: P2 flow-credit-banner, parseFlowCredits, getFlowCredits(cdp) & Image x1
  // =========================================================================
  console.log('Test 5: flow-credit-banner, parseFlowCredits, getFlowCredits(cdp) & image mode x1...');

  assert.deepStrictEqual(
    flow.parseFlowCredits({
      creditsText: '140 tín dụng Google Flow',
      refreshLabel: 'Đặt lại lúc 10:45 vào 17 thg 12',
      accountBadge: 'ULTRA'
    }),
    {
      credits: 140,
      creditsText: '140 tín dụng Google Flow',
      refreshLabel: 'Đặt lại lúc 10:45 vào 17 thg 12',
      accountBadge: 'ULTRA'
    }
  );
  assert.strictEqual(flow.parseFlowCredits({ creditsText: '1.250 tín dụng Google Flow' }).credits, 1250);
  assert.strictEqual(flow.parseFlowCredits({ creditsText: '2,500 Google Flow credits' }).credits, 2500);
  assert.strictEqual(flow.parseFlowCredits({ creditsText: '0 tín dụng Google Flow' }).credits, 0);
  assert.strictEqual(flow.parseFlowCredits({}).credits, null);

  // getFlowCredits(cdp) opens panel, reads values, closes panel via Escape
  const creditsViCdp = new FakeNewFlowDomCdp({
    onHomePage: true,
    pathname: '/',
    accountHeaderAria: 'Thông tin về tài khoản',
    creditsText: '140 tín dụng Google Flow',
    refreshLabel: 'Đặt lại lúc 10:45 vào 17 thg 12',
    accountBadge: 'ULTRA'
  });
  const viCredits = await flow.getFlowCredits(creditsViCdp);
  assert.deepStrictEqual(viCredits, {
    credits: 140,
    creditsText: '140 tín dụng Google Flow',
    refreshLabel: 'Đặt lại lúc 10:45 vào 17 thg 12',
    accountBadge: 'ULTRA'
  });
  assert.strictEqual(creditsViCdp.state.accountPanelOpen, false, 'getFlowCredits must close account panel with Escape');
  assert.strictEqual(creditsViCdp.state.escapePresses, 1);

  const creditsEnCdp = new FakeNewFlowDomCdp({
    accountHeaderAria: 'Account info',
    creditsText: '1,000 Google Flow credits',
    refreshLabel: 'Resets at 10:45 AM Dec 17',
    accountBadge: 'PRO'
  });
  const enCredits = await flow.getFlowCredits(creditsEnCdp);
  assert.strictEqual(enCredits.credits, 1000);
  assert.strictEqual(enCredits.accountBadge, 'PRO');
  assert.strictEqual(creditsEnCdp.state.accountPanelOpen, false);

  // Fallback close when unfocused CDP Escape does not dismiss flow-account-panel
  const creditsFallbackCloseCdp = new FakeNewFlowDomCdp({
    accountPanelIgnoreEscape: true,
    creditsText: '140 tín dụng Google Flow',
    refreshLabel: 'Đặt lại lúc 10:45 vào 17 thg 12',
    accountBadge: 'ULTRA'
  });
  const fbCredits = await flow.getFlowCredits(creditsFallbackCloseCdp);
  assert.strictEqual(fbCredits.credits, 140);
  assert.strictEqual(creditsFallbackCloseCdp.state.escapePresses, 1);
  assert.strictEqual(creditsFallbackCloseCdp.state.accountPanelCloseClicks, 1);
  assert.strictEqual(creditsFallbackCloseCdp.state.accountPanelOpen, false, 'getFlowCredits must fall back to close-btn when Escape leaves panel open');

  const missingBtnCdp = new FakeNewFlowDomCdp({ hasAccountButton: false });
  const emptyCredits = await flow.getFlowCredits(missingBtnCdp);
  assert.strictEqual(emptyCredits.credits, null);

  // flow-credit-banner out-of-credits check inside submitPrompt
  const oocCdp = new FakeNewFlowDomCdp({
    creditBannerText: 'Bạn đã hết tín dụng Google Flow'
  });
  await assert.rejects(
    () => flow.submitPrompt('Test prompt', { cdp: oocCdp }),
    /Insufficient credits.*hết tín dụng/i
  );

  // Image mode x1: does NOT skip when trigger shows x2, switches to x1, then skips on second call
  const imgX2Cdp = new FakeNewFlowDomCdp({
    mode: 'image',
    ratio: '16:9',
    outputCount: 'x2',
    activeModelDisplay: 'Nano Banana 3'
  });
  await flow.ensureFlowSettings({ mode: 'image', ratio: '16:9', model: 'Nano Banana 3', cdp: imgX2Cdp });
  assert.strictEqual(imgX2Cdp.state.outputCount, 'x1', 'Image preflight must switch default x2 -> x1');
  assert.strictEqual(imgX2Cdp.state.x1Clicks, 1);
  const opensAfterX1 = imgX2Cdp.state.popoverOpenedCount;
  await flow.ensureFlowSettings({ mode: 'image', ratio: '16:9', model: 'Nano Banana 3', cdp: imgX2Cdp });
  assert.strictEqual(imgX2Cdp.state.popoverOpenedCount, opensAfterX1, 'Once x1 + model + ratio match, subsequent image preflight must skip popover');

  console.log('  [PASS] flow-credit-banner, parseFlowCredits, getFlowCredits(cdp) & image mode x1 verified.\n');

  console.log('=== ALL GOOGLE FLOW NEW-UI DOM FIXES TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] Google Flow new-UI fixes test suite failed:', err);
  process.exit(1);
});

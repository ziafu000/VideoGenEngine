const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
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
      useRatioDropdown: Boolean(state.useRatioDropdown),
      ratioDropdownOpen: false,
      tooltipBeforePopover: Boolean(state.tooltipBeforePopover),
      tooltipAfterMenus: Boolean(state.tooltipAfterMenus),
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
      x1Clicks: 0,
      settingsTriggerClass: state.settingsTriggerClass || 'settings-trigger-button'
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
    const ratioTok = flow.ratioTriggerToken(this.state.ratio);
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
      classes: [st.settingsTriggerClass],
      display: 'flex',
      rect: { x: 200, y: 800, width: 220, height: 40 },
      innerText: this.getTriggerText(),
      onClick: () => {
        st.popoverOpen = true;
        st.popoverOpenedCount++;
      }
    }));

    if (st.tooltipBeforePopover) {
      root.appendChild(new FakeElement('DIV', {
        classes: ['cdk-overlay-pane', 'mat-mdc-tooltip-panel-above', 'mat-mdc-tooltip-panel'],
        innerText: 'Bạn phải cung cấp câu lệnh'
      }));
    }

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

      if (st.useRatioDropdown) {
        pane.appendChild(new FakeElement('BUTTON', {
          attrs: { 'aria-label': `Tỷ lệ khung hình: ${st.ratio}` },
          innerText: `${st.ratio} arrow_drop_down`,
          onClick: () => { st.ratioDropdownOpen = true; }
        }));
      } else {
        for (const r of ['16:9', '9:16']) {
          pane.appendChild(new FakeElement('BUTTON', {
            attrs: { role: 'radio', 'aria-checked': st.ratio === r ? 'true' : 'false' },
            innerText: `crop_${r.replace(':', '_')} ${r}`,
            onClick: () => { st.ratio = r; }
          }));
        }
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

    if (st.ratioDropdownOpen) {
      const ratioPane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
      for (const [r, label] of [['16:9', '16:9 Màn hình rộng'], ['9:16', '9:16 Tin bài'], ['1:1', '1:1 Ảnh đại diện']]) {
        ratioPane.appendChild(new FakeElement('BUTTON', {
          attrs: { role: 'menuitemradio' },
          innerText: label,
          onClick: () => {
            st.ratio = r;
            st.ratioDropdownOpen = false;
          }
        }));
      }
      root.appendChild(ratioPane);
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

    if (st.tooltipAfterMenus) {
      root.appendChild(new FakeElement('DIV', {
        classes: ['cdk-overlay-pane', 'mat-mdc-tooltip-panel-above', 'mat-mdc-tooltip-panel'],
        innerText: 'Cài đặt tác nhân'
      }));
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

// Agent-first Flow UI (full-screen chat) layered over the manual editor fake
class FakeAgentUiCdp extends FakeNewFlowDomCdp {
  constructor(state = {}) {
    super(state);
    Object.assign(this.state, {
      agentUi: state.agentUi !== false,
      agentUiAfterCreate: Boolean(state.agentUiAfterCreate),
      walkthrough: Boolean(state.walkthrough),
      settingsDialog: false,
      settingsTab: state.settingsTab || 'general',
      hasAgentToggle: state.hasAgentToggle !== false,
      settingsDialogIgnoreEscape: Boolean(state.settingsDialogIgnoreEscape),
      settingsDialogCloseKind: state.settingsDialogCloseKind || 'button',
      settingsDialogCloseClicks: 0,
      settingsDialogBackdropClicks: 0,
      lastEscapeParams: null,
      postToggleEmptyPolls: state.postToggleEmptyPolls || 0,
      remainingEmptyPolls: 0,
      emptyPollsSeen: 0,
      postToggleSurface: state.postToggleSurface || 'default',
      agentToggleClicks: 0,
      agentModePressed: Boolean(state.agentModePressed),
      agentModeSwitchClicks: 0,
      stuckAgentModeSwitch: Boolean(state.stuckAgentModeSwitch),
      inEditorAgentSwitchMountsPromptBox: Boolean(state.inEditorAgentSwitchMountsPromptBox),
      inEditorAgentSwitchAfterCreate: Boolean(state.inEditorAgentSwitchAfterCreate),
      postSwitchSettlePolls: state.postSwitchSettlePolls || 0,
      remainingSwitchSettlePolls: state.initialSwitchSettlePolls || 0,
      switchSettlePollsSeen: 0,
      neverUnmountPromptBox: Boolean(state.neverUnmountPromptBox),
      remainingTriggerHiddenPolls: state.initialTriggerHiddenPolls || 0,
      postSwitchTriggerHiddenPolls: state.postSwitchTriggerHiddenPolls || 0,
      triggerHiddenPollsSeen: 0,
      neverShowSettingsTrigger: Boolean(state.neverShowSettingsTrigger),
      postToggleAgentModePressed: Boolean(state.postToggleAgentModePressed),
      standalonePromptBoxOnly: Boolean(state.standalonePromptBoxOnly)
    });
  }

  async send(method, params = {}) {
    const escape = method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown' && params.windowsVirtualKeyCode === 27;
    if (escape) {
      this.state.lastEscapeParams = { ...params };
    }
    if (escape && this.state.settingsDialog) {
      this.state.escapePresses++;
      if (!this.state.settingsDialogIgnoreEscape) {
        this.state.settingsDialog = false;
      }
      return {};
    }
    return super.send(method, params);
  }

  appendSettingsDialog(root) {
    const st = this.state;
    if (!st.settingsDialog) return;
    root.appendChild(new FakeElement('DIV', {
      classes: ['cdk-overlay-backdrop'],
      onClick: () => {
        st.settingsDialogBackdropClicks++;
        st.settingsDialog = false;
      }
    }));
    const pane = new FakeElement('DIV', { classes: ['cdk-overlay-pane'] });
    const dialog = new FakeElement('FLOW-SETTINGS-DIALOG');
    dialog.appendChild(new FakeElement('BUTTON', {
      classes: ['settings-nav-item'],
      innerText: 'design_services Chung',
      onClick: () => { st.settingsTab = 'general'; }
    }));
    if (st.settingsDialogCloseKind === 'button') {
      dialog.appendChild(new FakeElement('BUTTON', {
        classes: ['close-btn'],
        attrs: { 'aria-label': 'Close' },
        innerText: 'close',
        onClick: () => {
          st.settingsDialogCloseClicks++;
          st.settingsDialog = false;
        }
      }));
    }
    if (st.settingsTab === 'general' && st.hasAgentToggle) {
      dialog.appendChild(new FakeElement('BUTTON', {
        attrs: { role: 'switch', name: 'new-agent-experience', 'aria-checked': 'true' },
        onClick: () => {
          st.agentToggleClicks++;
          st.agentUi = false;
          st.remainingEmptyPolls = st.postToggleEmptyPolls;
          if (st.postToggleAgentModePressed) {
            st.agentModePressed = true;
            st.inEditorAgentSwitchMountsPromptBox = true;
          }
        }
      }));
    }
    pane.appendChild(dialog);
    root.appendChild(pane);
  }

  buildDocument() {
    const st = this.state;
    if (st.agentUiAfterCreate && st.createdProjectClicks > 0) {
      st.agentUiAfterCreate = false;
      st.agentUi = true;
    }
    if (st.inEditorAgentSwitchAfterCreate && st.createdProjectClicks > 0) {
      st.inEditorAgentSwitchAfterCreate = false;
      st.agentModePressed = true;
      st.inEditorAgentSwitchMountsPromptBox = true;
    }
    if (!st.agentUi) {
      if (!st.settingsDialog && st.remainingEmptyPolls > 0) {
        st.remainingEmptyPolls--;
        st.emptyPollsSeen++;
        return new FakeElement('BODY');
      }
      if (st.postToggleSurface === 'add_menu_only') {
        const root = new FakeElement('BODY');
        root.appendChild(new FakeElement('BUTTON', { classes: ['add-menu-trigger'] }));
        this.appendSettingsDialog(root);
        return root;
      }
      const root = super.buildDocument();
      const shell = new FakeElement('FLOW-PROJECT-SHELL');
      const promptBox = new FakeElement('FLOW-PROMPT-BOX');
      const isSettlingSwitch = !st.agentModePressed && (st.neverUnmountPromptBox || st.remainingSwitchSettlePolls > 0);
      if (!st.agentModePressed && st.remainingSwitchSettlePolls > 0) {
        st.remainingSwitchSettlePolls--;
        st.switchSettlePollsSeen++;
      }
      const promptBoxActive = st.inEditorAgentSwitchMountsPromptBox && (st.agentModePressed || isSettlingSwitch);
      const triggerDelayed = !promptBoxActive && !st.agentModePressed && (st.neverShowSettingsTrigger || st.remainingTriggerHiddenPolls > 0);
      if (!promptBoxActive && !st.agentModePressed && st.remainingTriggerHiddenPolls > 0) {
        st.remainingTriggerHiddenPolls--;
        st.triggerHiddenPollsSeen++;
      }
      if (promptBoxActive || triggerDelayed) {
        const triggers = root.querySelectorAll('.settings-trigger-button, button.prompt-settings-trigger');
        for (const trig of triggers) {
          trig.hidden = true;
          trig.attrs.set('hidden', '');
          trig.style.display = 'none';
          trig.rect = { x: 0, y: 0, width: 0, height: 0 };
        }
      }
      if (promptBoxActive) {
        promptBox.appendChild(new FakeElement('FLOW-CREATIVE-AGENT-PROMPT-BOX'));
      }
      const host = new FakeElement('FLOW-AGENT-MODE-SWITCH');
      host.appendChild(new FakeElement('BUTTON', {
        classes: ['switch'],
        attrs: { 'aria-pressed': String(st.agentModePressed), 'aria-label': 'Tác nhân Flow' },
        onClick: () => {
          st.agentModeSwitchClicks++;
          if (st.stuckAgentModeSwitch) return;
          st.agentModePressed = !st.agentModePressed;
          if (!st.agentModePressed) {
            if (st.postSwitchSettlePolls > 0) {
              st.remainingSwitchSettlePolls = st.postSwitchSettlePolls;
            }
            if (st.postSwitchTriggerHiddenPolls > 0) {
              st.remainingTriggerHiddenPolls = st.postSwitchTriggerHiddenPolls;
            }
          }
        }
      }));
      promptBox.appendChild(host);
      shell.appendChild(promptBox);
      root.appendChild(shell);
      this.appendSettingsDialog(root);
      return root;
    }

    const root = new FakeElement('BODY');
    if (st.walkthrough) {
      for (const label of ['Tiếp theo', 'Bỏ qua']) {
        root.appendChild(new FakeElement('BUTTON', {
          classes: ['walkthrough-action-button'],
          innerText: label,
          onClick: () => { if (label === 'Bỏ qua') st.walkthrough = false; }
        }));
      }
    }
    root.appendChild(new FakeElement('FLOW-CREATIVE-AGENT-PROMPT-BOX'));
    // The agent UI keeps a hidden settings trigger in the DOM
    root.appendChild(new FakeElement('BUTTON', { classes: ['settings-trigger-button'], hidden: true }));
    if (!st.standalonePromptBoxOnly) {
      const footer = new FakeElement('FLOW-AGENT-CENTRIC-RAIL-FOOTER');
      footer.appendChild(new FakeElement('BUTTON', {
        attrs: { 'aria-label': 'Cài đặt' },
        innerText: 'settings_2',
        onClick: () => { st.settingsDialog = true; }
      }));
      root.appendChild(footer);
    }

    this.appendSettingsDialog(root);
    return root;
  }
}

class FakeImageFetchCdp extends FakeNewFlowDomCdp {
  constructor(state = {}) {
    super({
      mode: 'image',
      ratio: '16:9',
      outputCount: 'x1',
      activeModelDisplay: 'Nano Banana 3',
      ...state
    });
    this.tileImgSrc = state.tileImgSrc || 'https://flow.google.com/asb/AbC-123_x=s1600-rw';
    this.fetchResponses = state.fetchResponses || {};
    this.fetchedUrls = [];
    this.submitClicks = 0;
    this.pendingTicks = 0;
    this.hasGeneratedTile = false;
  }

  async clickMouse(x, y) {
    if (x >= 400) {
      this.submitClicks++;
      this.pendingTicks = 1;
      this.hasGeneratedTile = true;
    }
  }

  buildDocument() {
    const root = super.buildDocument();
    root.execCommand = () => true;
    const pm = new FakeElement('DIV', {
      classes: ['ProseMirror'],
      rect: { x: 100, y: 700, width: 300, height: 60 }
    });
    pm.focus = () => {};
    root.appendChild(pm);

    root.appendChild(new FakeElement('BUTTON', {
      classes: ['generate-icon-button'],
      attrs: { 'aria-label': 'Start generation' },
      rect: { x: 450, y: 700, width: 40, height: 40 }
    }));

    if (this.pendingTicks > 0) {
      this.pendingTicks--;
      root.appendChild(new FakeElement('FLOW-PENDING-TILE'));
    } else if (this.hasGeneratedTile) {
      const tile = new FakeElement('FLOW-IMAGE-TILE');
      const img = new FakeElement('IMG');
      img.src = this.tileImgSrc;
      tile.appendChild(img);
      root.appendChild(tile);
    }
    return root;
  }

  async evaluate(expr) {
    const doc = this.buildDocument();
    const self = this;
    class FakeFileReader {
      readAsDataURL(blob) {
        const mime = (blob && blob.type) || 'application/octet-stream';
        const b64 = Buffer.from(blob.data || '').toString('base64');
        this.result = `data:${mime};base64,${b64}`;
        if (typeof this.onloadend === 'function') this.onloadend();
      }
    }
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
      fetch: async (url) => {
        self.fetchedUrls.push(url);
        const cfg = self.fetchResponses[url];
        if (!cfg) throw new Error('network error');
        return {
          ok: Boolean(cfg.ok),
          headers: {
            get: (name) => (String(name).toLowerCase() === 'content-type' ? (cfg.headerContentType || '') : null)
          },
          blob: async () => ({
            type: cfg.blobType !== undefined ? cfg.blobType : (cfg.headerContentType || ''),
            data: cfg.body
          })
        };
      },
      FileReader: FakeFileReader,
      Event: FakeEvent,
      KeyboardEvent: FakeEvent,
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

function makeSizedVideo(file, size) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=24:d=1`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '4M', '-minrate', '4M', '-bufsize', '4M', '-x264-params', 'nal-hrd=cbr', file]);
}

async function runAgentUiTests() {
  console.log('Test 6: agent-first UI is switched back to the manual editor...');

  const manual = new FakeAgentUiCdp({ agentUi: false });
  assert.strictEqual(await flow.disableNewAgentExperience(manual, { stepMs: 1 }), false, 'Manual editor must be left alone');
  assert.strictEqual(manual.state.agentToggleClicks, 0);

  const agent = new FakeAgentUiCdp({ walkthrough: true, settingsTab: 'agent' });
  agent._verifiedFlowSettings = 'stale';
  assert.strictEqual(await flow.disableNewAgentExperience(agent, { stepMs: 1 }), true);
  assert.strictEqual(agent.state.walkthrough, false, 'Tour must be skipped');
  assert.strictEqual(agent.state.agentToggleClicks, 1, 'Toggle must be clicked exactly once');
  assert.strictEqual(agent.state.settingsDialog, false, 'Settings dialog must be closed');
  assert.strictEqual(agent._verifiedFlowSettings, null);

  await assert.rejects(
    () => flow.disableNewAgentExperience(new FakeAgentUiCdp({ hasAgentToggle: false }), { timeoutMs: 40, stepMs: 5 }),
    /\[Flow Preflight Error\].*Use new Flow Agent/
  );

  // A new project that opens in the agent UI still ends up configured in the manual editor
  const created = new FakeAgentUiCdp({
    agentUi: false, agentUiAfterCreate: true, onHomePage: true, pathname: '/',
    mode: 'video', outputCount: 'x2', activeModelDisplay: 'Veo 3.1 - Lite'
  });
  await flow.ensureFlowSettings({ mode: 'image', ratio: '16:9', model: 'Nano Banana 3', cdp: created });
  assert.strictEqual(created.state.agentToggleClicks, 1);
  assert.strictEqual(created.state.mode, 'image');
  assert.strictEqual(created.state.outputCount, 'x1');

  const pressed = new FakeAgentUiCdp({ agentUi: false, agentModePressed: true });
  await flow.ensureVideoSettings({ model: 'veo-3.1-lite', ratio: '16:9', clipDuration: 8, cdp: pressed });
  assert.strictEqual(pressed.state.agentModePressed, false, 'In-editor agent switch must be turned off');

  // Agent UI transition waits until replacement manual editor or home page mounts
  const delayedEditor = new FakeAgentUiCdp({
    agentUi: true,
    postToggleEmptyPolls: 2,
    libraryActive: false,
    mode: 'video',
    ratio: '9:16',
    durationLabel: '8 giây'
  });
  await flow.ensureVideoSettings({ model: 'veo-3.1-lite', ratio: '9:16', clipDuration: 8, cdp: delayedEditor });
  assert.strictEqual(delayedEditor.state.emptyPollsSeen, 2, 'disableNewAgentExperience must wait for manual editor mount');
  assert.strictEqual(delayedEditor.state.libraryClicks, 1, 'ensureVideoSettings must click library nav after exiting agent UI');
  assert.strictEqual(delayedEditor.state.libraryActive, true);

  const delayedHome = new FakeAgentUiCdp({
    agentUi: true,
    onHomePage: true,
    pathname: '/',
    postToggleEmptyPolls: 2
  });
  assert.strictEqual(await flow.disableNewAgentExperience(delayedHome, { stepMs: 1 }), true);
  assert.strictEqual(delayedHome.state.emptyPollsSeen, 2, 'disableNewAgentExperience must wait for home page mount');

  const delayedCharSurface = new FakeAgentUiCdp({
    agentUi: true,
    postToggleEmptyPolls: 2,
    postToggleSurface: 'add_menu_only'
  });
  assert.strictEqual(await flow.disableNewAgentExperience(delayedCharSurface, { stepMs: 1 }), true);
  assert.strictEqual(delayedCharSurface.state.emptyPollsSeen, 2, 'disableNewAgentExperience must wait for button.add-menu-trigger mount');

  // Unfocused tab ignores Escape on flow-settings-dialog -> falls back to close button or backdrop
  const fallbackCloseBtn = new FakeAgentUiCdp({
    agentUi: true,
    settingsDialogIgnoreEscape: true,
    settingsDialogCloseKind: 'button'
  });
  assert.strictEqual(await flow.disableNewAgentExperience(fallbackCloseBtn, { stepMs: 1 }), true);
  assert.strictEqual(fallbackCloseBtn.state.lastEscapeParams.key, 'Escape');
  assert.strictEqual(fallbackCloseBtn.state.lastEscapeParams.code, 'Escape');
  assert.strictEqual(fallbackCloseBtn.state.lastEscapeParams.nativeVirtualKeyCode, 27);
  assert.strictEqual(fallbackCloseBtn.state.settingsDialogCloseClicks, 1);
  assert.strictEqual(fallbackCloseBtn.state.settingsDialog, false);

  const fallbackBackdrop = new FakeAgentUiCdp({
    agentUi: true,
    settingsDialogIgnoreEscape: true,
    settingsDialogCloseKind: 'backdrop'
  });
  assert.strictEqual(await flow.disableNewAgentExperience(fallbackBackdrop, { stepMs: 1 }), true);
  assert.strictEqual(fallbackBackdrop.state.settingsDialogBackdropClicks, 1);
  assert.strictEqual(fallbackBackdrop.state.settingsDialog, false);

  // Manual project editor with in-prompt-box flow-agent-mode-switch defaulting to ON:
  // mounts flow-creative-agent-prompt-box & hides .settings-trigger-button, with NO flow-agent-centric-rail-footer.
  const manualSwitchOn = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: true,
    inEditorAgentSwitchMountsPromptBox: true,
    postSwitchSettlePolls: 2
  });
  manualSwitchOn._verifiedFlowSettings = 'stale';
  assert.strictEqual(
    await flow.ensureFlowProjectEditorReady(manualSwitchOn, { pollTimeoutMs: 500, pollIntervalMs: 5 }),
    true,
    'ensureFlowProjectEditorReady must toggle in-editor flow-agent-mode-switch off and wait for settings trigger'
  );
  assert.strictEqual(manualSwitchOn.state.agentModePressed, false);
  assert.strictEqual(manualSwitchOn.state.agentModeSwitchClicks, 1);
  assert.strictEqual(manualSwitchOn.state.switchSettlePollsSeen, 2);
  assert.strictEqual(manualSwitchOn._verifiedFlowSettings, null);

  // Home page -> click "Dự án mới" -> new project opens in manual editor with flow-agent-mode-switch ON
  const createdWithSwitchOn = new FakeAgentUiCdp({
    agentUi: false,
    onHomePage: true,
    pathname: '/',
    inEditorAgentSwitchAfterCreate: true,
    postSwitchSettlePolls: 1
  });
  assert.strictEqual(
    await flow.ensureFlowProjectEditorReady(createdWithSwitchOn, { pollTimeoutMs: 1000, pollIntervalMs: 10 }),
    true,
    'Home page -> new project opening with flow-agent-mode-switch ON must switch it off in poll loop'
  );
  assert.strictEqual(createdWithSwitchOn.state.createdProjectClicks, 1);
  assert.strictEqual(createdWithSwitchOn.state.agentModePressed, false);
  assert.strictEqual(createdWithSwitchOn.state.agentModeSwitchClicks, 1);
  assert.strictEqual(createdWithSwitchOn.state.switchSettlePollsSeen, 1);

  // Direct disableNewAgentExperience() when only in-box flow-agent-mode-switch is ON (no rail footer)
  const directSwitchOnly = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: true,
    inEditorAgentSwitchMountsPromptBox: true,
    postSwitchSettlePolls: 1
  });
  directSwitchOnly._verifiedFlowSettings = 'stale';
  assert.strictEqual(
    await flow.disableNewAgentExperience(directSwitchOnly, { timeoutMs: 500, stepMs: 5 }),
    true,
    'Direct disableNewAgentExperience must toggle in-editor switch without timing out on missing rail footer'
  );
  assert.strictEqual(directSwitchOnly.state.agentModePressed, false);
  assert.strictEqual(directSwitchOnly.state.agentModeSwitchClicks, 1);
  assert.strictEqual(directSwitchOnly._verifiedFlowSettings, null);

  // Standalone flow-creative-agent-prompt-box WITHOUT flow-agent-mode-switch preserves full-screen error path
  await assert.rejects(
    () => flow.disableNewAgentExperience(
      new FakeAgentUiCdp({ agentUi: true, standalonePromptBoxOnly: true }),
      { timeoutMs: 40, stepMs: 5 }
    ),
    /\[Flow Preflight Error\].*Use new Flow Agent/
  );

  // Manual editor with flow-agent-mode-switch already aria-pressed="false" while flow-creative-agent-prompt-box
  // is still unmounting and settings trigger uses button.prompt-settings-trigger
  const settlingPromptTrigger = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: false,
    inEditorAgentSwitchMountsPromptBox: true,
    initialSwitchSettlePolls: 2,
    initialTriggerHiddenPolls: 1,
    settingsTriggerClass: 'prompt-settings-trigger'
  });
  assert.strictEqual(
    await flow.ensureAgentModeOff(settlingPromptTrigger, { timeoutMs: 500, stepMs: 5 }),
    true,
    'ensureAgentModeOff must wait for unmounting prompt box and visible button.prompt-settings-trigger'
  );
  assert.strictEqual(settlingPromptTrigger.state.agentModeSwitchClicks, 0, 'Must not re-click switch already aria-pressed="false"');
  assert.strictEqual(settlingPromptTrigger.state.switchSettlePollsSeen, 2);
  assert.strictEqual(settlingPromptTrigger.state.triggerHiddenPollsSeen, 1);

  const settlingDirectDisable = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: false,
    inEditorAgentSwitchMountsPromptBox: true,
    initialSwitchSettlePolls: 2,
    settingsTriggerClass: 'prompt-settings-trigger'
  });
  assert.strictEqual(
    await flow.disableNewAgentExperience(settlingDirectDisable, { timeoutMs: 500, stepMs: 5 }),
    true,
    'disableNewAgentExperience must wait for settling in-editor switch instead of misclassifying as full-screen new_agent_ui'
  );
  assert.strictEqual(settlingDirectDisable.state.agentModeSwitchClicks, 0);
  assert.strictEqual(settlingDirectDisable.state.switchSettlePollsSeen, 2);

  // Prompt box unmounts between detection and ensureAgentModeOff while settings trigger is still revealing
  const promptBoxGoneBeforeTriggerReveals = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: false,
    inEditorAgentSwitchMountsPromptBox: true,
    initialSwitchSettlePolls: 1,
    initialTriggerHiddenPolls: 2,
    settingsTriggerClass: 'prompt-settings-trigger'
  });
  assert.strictEqual(
    await flow.disableNewAgentExperience(promptBoxGoneBeforeTriggerReveals, { timeoutMs: 500, stepMs: 5 }),
    true,
    'disableNewAgentExperience must wait for settings trigger reveal after prompt box finishes unmounting'
  );
  assert.strictEqual(promptBoxGoneBeforeTriggerReveals.state.agentModeSwitchClicks, 0);
  assert.strictEqual(promptBoxGoneBeforeTriggerReveals.state.switchSettlePollsSeen, 1);
  assert.strictEqual(promptBoxGoneBeforeTriggerReveals.state.triggerHiddenPollsSeen, 2);

  const postTogglePromptBoxGoneBeforeTriggerReveals = new FakeAgentUiCdp({
    agentUi: true,
    agentModePressed: false,
    inEditorAgentSwitchMountsPromptBox: true,
    initialSwitchSettlePolls: 2,
    initialTriggerHiddenPolls: 2,
    settingsTriggerClass: 'prompt-settings-trigger'
  });
  assert.strictEqual(
    await flow.disableNewAgentExperience(postTogglePromptBoxGoneBeforeTriggerReveals, { timeoutMs: 500, stepMs: 5 }),
    true,
    'Post-toggled_off branch must wait for settings trigger reveal after prompt box finishes unmounting'
  );
  assert.strictEqual(postTogglePromptBoxGoneBeforeTriggerReveals.state.agentToggleClicks, 1);
  assert.strictEqual(postTogglePromptBoxGoneBeforeTriggerReveals.state.agentModeSwitchClicks, 0);
  assert.strictEqual(postTogglePromptBoxGoneBeforeTriggerReveals.state.switchSettlePollsSeen, 2);
  assert.strictEqual(postTogglePromptBoxGoneBeforeTriggerReveals.state.triggerHiddenPollsSeen, 2);

  const homePageHiddenTrigger = new FakeAgentUiCdp({
    agentUi: false,
    onHomePage: true,
    pathname: '/'
  });
  homePageHiddenTrigger._verifiedFlowSettings = 'keep';
  let homeEvaluateCalls = 0;
  const origHomeEvaluate = homePageHiddenTrigger.evaluate.bind(homePageHiddenTrigger);
  homePageHiddenTrigger.evaluate = async (expr) => {
    homeEvaluateCalls++;
    return await origHomeEvaluate(expr);
  };
  assert.strictEqual(
    await flow.ensureAgentModeOff(homePageHiddenTrigger, { timeoutMs: 200, stepMs: 5 }),
    false,
    'ensureAgentModeOff must not treat flow-home-page hidden settings trigger as settling'
  );
  assert.strictEqual(homeEvaluateCalls, 1, 'ensureAgentModeOff on flow-home-page must exit without settle polling');
  assert.strictEqual(homePageHiddenTrigger._verifiedFlowSettings, 'keep', 'ensureAgentModeOff on flow-home-page must preserve cached settings');

  // Settling timeout with flow-agent-mode-switch present must NOT conflate timeout with settled
  // and must NOT fall through to the full-screen rail error
  const neverUnmounts = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: false,
    inEditorAgentSwitchMountsPromptBox: true,
    neverUnmountPromptBox: true
  });
  neverUnmounts._verifiedFlowSettings = 'stale';
  let neverUnmountsEvaluateCalls = 0;
  const origNeverUnmountsEvaluate = neverUnmounts.evaluate.bind(neverUnmounts);
  neverUnmounts.evaluate = async (expr) => {
    neverUnmountsEvaluateCalls++;
    return await origNeverUnmountsEvaluate(expr);
  };
  assert.strictEqual(
    await flow.ensureAgentModeOff(neverUnmounts, { timeoutMs: 30, stepMs: 5 }),
    false,
    'ensureAgentModeOff must return false on deadline timeout when prompt box never unmounts'
  );
  assert.ok(neverUnmountsEvaluateCalls >= 2, 'ensureAgentModeOff must poll through settle timeout before returning false');
  assert.strictEqual(neverUnmounts._verifiedFlowSettings, null, 'ensureAgentModeOff must invalidate cached settings when settling');
  await assert.rejects(
    () => flow.disableNewAgentExperience(neverUnmounts, { timeoutMs: 40, stepMs: 5 }),
    /\[Flow Preflight Error\].*flow-agent-mode-switch/,
    'disableNewAgentExperience must report switch error rather than full-screen rail error when switch is present'
  );

  // Hidden button.prompt-settings-trigger after unmount fails closed on timeout
  const neverVisiblePromptTrigger = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: true,
    inEditorAgentSwitchMountsPromptBox: true,
    neverShowSettingsTrigger: true,
    settingsTriggerClass: 'prompt-settings-trigger'
  });
  await assert.rejects(
    () => flow.disableNewAgentExperience(neverVisiblePromptTrigger, { timeoutMs: 40, stepMs: 5 }),
    /\[Flow Preflight Error\].*flow-agent-mode-switch/
  );
  assert.strictEqual(neverVisiblePromptTrigger.state.agentModeSwitchClicks, 1);

  // Stuck in-editor switch in ensureFlowProjectEditorReady is only clicked once (no duplicate back-to-back calls)
  const stuckEditorSwitch = new FakeAgentUiCdp({
    agentUi: false,
    agentModePressed: true,
    stuckAgentModeSwitch: true,
    inEditorAgentSwitchMountsPromptBox: true
  });
  await assert.rejects(
    () => flow.ensureFlowProjectEditorReady(stuckEditorSwitch, { pollTimeoutMs: 40, pollIntervalMs: 5 }),
    /\[Flow Preflight Error\].*flow-agent-mode-switch/
  );
  assert.strictEqual(stuckEditorSwitch.state.agentModeSwitchClicks, 1, 'Stuck switch must not be clicked twice back-to-back');

  // Exiting full-screen agent UI into a manual editor whose flow-agent-mode-switch is ON (working vs stuck)
  const fullScreenThenSwitchOn = new FakeAgentUiCdp({
    agentUi: true,
    postToggleAgentModePressed: true,
    postSwitchSettlePolls: 1
  });
  assert.strictEqual(await flow.disableNewAgentExperience(fullScreenThenSwitchOn, { timeoutMs: 500, stepMs: 5 }), true);
  assert.strictEqual(fullScreenThenSwitchOn.state.agentToggleClicks, 1);
  assert.strictEqual(fullScreenThenSwitchOn.state.agentModeSwitchClicks, 1);
  assert.strictEqual(fullScreenThenSwitchOn.state.agentModePressed, false);

  const fullScreenThenStuckSwitch = new FakeAgentUiCdp({
    agentUi: true,
    postToggleAgentModePressed: true,
    stuckAgentModeSwitch: true
  });
  await assert.rejects(
    () => flow.disableNewAgentExperience(fullScreenThenStuckSwitch, { timeoutMs: 80, stepMs: 5 }),
    /\[Flow Preflight Error\].*flow-agent-mode-switch/,
    'Post-toggled_off branch must verify in-editor switch settled instead of returning true when stuck'
  );
  assert.strictEqual(fullScreenThenStuckSwitch.state.agentToggleClicks, 1);
  assert.strictEqual(fullScreenThenStuckSwitch.state.agentModeSwitchClicks, 1);
  console.log('  [PASS] agent UI disable, mount readiness, dialog fallback, new-project recovery & agent switch verified.\n');

  console.log('Test 7: upload consent, original image URL & ratio tokens...');
  let cancelClicks = 0;
  let agreeClicks = 0;
  const consentDoc = () => {
    const root = new FakeElement('BODY');
    root.appendChild(new FakeElement('BUTTON', { classes: ['add-menu-trigger'] }));
    const dialog = new FakeElement('FLOW-UPLOAD-CONSENT-DIALOG');
    dialog.appendChild(new FakeElement('BUTTON', { innerText: 'Huỷ', onClick: () => { cancelClicks++; } }));
    dialog.appendChild(new FakeElement('BUTTON', { innerText: 'Tôi đồng ý, không hiện lại', onClick: () => { agreeClicks++; } }));
    dialog.appendChild(new FakeElement('BUTTON', { innerText: 'Tôi đồng ý', onClick: () => { agreeClicks++; } }));
    root.appendChild(dialog);
    return root;
  };
  const consentCdp = new FakeNewFlowDomCdp();
  consentCdp.buildDocument = consentDoc;
  consentCdp.send = async (method) => {
    if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
    if (method === 'DOM.querySelector') return { nodeId: 2 };
    return {};
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-flow-agent-'));
  try {
    const clip = path.join(tmp, 'ref.mp4');
    makeSizedVideo(clip, '320x240');
    await assert.rejects(
      () => flow.uploadMediaIngredient(clip, { type: 'video', cdp: consentCdp, timeoutSec: 2, pollIntervalMs: 10 }),
      /\[Flow Preflight Error\].*I agree, don't show again/
    );
    assert.strictEqual(cancelClicks, 1, 'Consent dialog must be cancelled');
    assert.strictEqual(agreeClicks, 0, 'The engine must never accept the attestation itself');

    const preview = 'https://flow.google.com/asb/AbC-123_x=s1600-rw';
    assert.strictEqual(flow.toOriginalFlowImageUrl(preview), 'https://flow.google.com/asb/AbC-123_x=s0');
    for (const untouched of ['https://flow-content.google/image/a?sig=b=c', 'https://flow.google.com/asb/noSuffix', 'https://evil.example/asb/x=s512']) {
      assert.strictEqual(flow.toOriginalFlowImageUrl(untouched), untouched);
    }
    assert.strictEqual(flow.ratioTriggerToken('1:1'), 'crop_square');
    assert.strictEqual(flow.ratioTriggerToken('9:16'), 'crop_9_16');
    assert.strictEqual(flow.ratioTriggerToken('3:4'), 'crop_3_4', 'Ambiguous icons must never short-circuit preflight');

    // Tooltip .cdk-overlay-pane mounted before settings popover or after menus must not hijack ratio/model selection
    const tooltipCollisionCdp = new FakeNewFlowDomCdp({
      mode: 'image',
      ratio: '16:9',
      outputCount: 'x2',
      activeModelDisplay: 'Nano Banana Pro',
      useRatioDropdown: true,
      tooltipBeforePopover: true,
      tooltipAfterMenus: true
    });
    await flow.ensureFlowSettings({ mode: 'image', ratio: '1:1', model: 'Nano Banana 3', cdp: tooltipCollisionCdp });
    assert.strictEqual(tooltipCollisionCdp.state.ratio, '1:1', 'Ratio dropdown must ignore mat-mdc-tooltip-panel overlays');
    assert.strictEqual(tooltipCollisionCdp.state.activeModelDisplay, 'Nano Banana 3', 'Model dropdown must ignore trailing mat-mdc-tooltip-panel overlays');
    assert.strictEqual(tooltipCollisionCdp.state.outputCount, 'x1');

    // Original image fetch validates resp.ok and image/* MIME type, falling back to freshUrl
    const origUrl = 'https://flow.google.com/asb/AbC-123_x=s0';
    const htmlPayload = Buffer.from(`<!doctype html><html><body>${'error '.repeat(1200)}</body></html>`);
    const webpPayload = Buffer.concat([Buffer.from('RIFFWEBP'), Buffer.alloc(4200, 0x2a)]);
    const pngPayload = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n'), Buffer.alloc(4200, 0x3b)]);
    const jpgPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(4200, 0x4c)]);

    const httpErrorFallbackCdp = new FakeImageFetchCdp({
      tileImgSrc: preview,
      fetchResponses: {
        [origUrl]: { ok: false, headerContentType: 'text/html', body: htmlPayload },
        [preview]: { ok: true, headerContentType: 'image/webp', body: webpPayload }
      }
    });
    const nonImageMimeFallbackCdp = new FakeImageFetchCdp({
      tileImgSrc: preview,
      fetchResponses: {
        [origUrl]: { ok: true, headerContentType: 'text/html; charset=utf-8', body: htmlPayload },
        [preview]: { ok: true, headerContentType: 'image/png', body: pngPayload }
      }
    });
    const headerMimeOkCdp = new FakeImageFetchCdp({
      tileImgSrc: preview,
      fetchResponses: {
        [origUrl]: { ok: true, blobType: '', headerContentType: 'image/jpeg; charset=binary', body: jpgPayload },
        [preview]: { ok: true, headerContentType: 'image/webp', body: webpPayload }
      }
    });
    const bothBadCdp = new FakeImageFetchCdp({
      tileImgSrc: preview,
      fetchResponses: {
        [origUrl]: { ok: false, headerContentType: 'text/html', body: htmlPayload },
        [preview]: { ok: true, headerContentType: 'text/html', body: htmlPayload }
      }
    });

    const outFallbackHttp = path.join(tmp, 'fallback_http.webp');
    const outFallbackMime = path.join(tmp, 'fallback_mime.png');
    const outHeaderMime = path.join(tmp, 'header_mime.jpg');
    const outBothBad = path.join(tmp, 'both_bad.png');

    await Promise.all([
      flow.generateImage({ prompt: 'A', outputPath: outFallbackHttp, ratio: '16:9', model: 'Nano Banana 3', retries: 1, timeoutSec: 10, cdp: httpErrorFallbackCdp }),
      flow.generateImage({ prompt: 'B', outputPath: outFallbackMime, ratio: '16:9', model: 'Nano Banana 3', retries: 1, timeoutSec: 10, cdp: nonImageMimeFallbackCdp }),
      flow.generateImage({ prompt: 'C', outputPath: outHeaderMime, ratio: '16:9', model: 'Nano Banana 3', retries: 1, timeoutSec: 10, cdp: headerMimeOkCdp }),
      assert.rejects(
        () => flow.generateImage({ prompt: 'D', outputPath: outBothBad, ratio: '16:9', model: 'Nano Banana 3', retries: 1, timeoutSec: 10, cdp: bothBadCdp }),
        /Thất bại khi sinh ảnh/
      )
    ]);

    assert.deepStrictEqual(httpErrorFallbackCdp.fetchedUrls, [origUrl, preview]);
    assert.strictEqual(httpErrorFallbackCdp.submitClicks, 1);
    assert.deepStrictEqual(fs.readFileSync(outFallbackHttp), webpPayload);

    assert.deepStrictEqual(nonImageMimeFallbackCdp.fetchedUrls, [origUrl, preview]);
    assert.strictEqual(nonImageMimeFallbackCdp.submitClicks, 1);
    assert.deepStrictEqual(fs.readFileSync(outFallbackMime), pngPayload);

    assert.deepStrictEqual(headerMimeOkCdp.fetchedUrls, [origUrl]);
    assert.deepStrictEqual(fs.readFileSync(outHeaderMime), jpgPayload);

    assert.strictEqual(fs.existsSync(outBothBad), false, 'Invalid HTML error payload must never be written to outputPath');

    // Fast-completing tile (0 pending ticks; fresh image immediately visible) must not double-submit
    class InstantFinishImageCdp extends FakeImageFetchCdp {
      async clickMouse(x, y) {
        if (x >= 400) {
          this.submitClicks++;
          this.pendingTicks = 0;
          this.hasGeneratedTile = true;
        }
      }
    }
    const instantCdp = new InstantFinishImageCdp({
      tileImgSrc: preview,
      fetchResponses: {
        [origUrl]: { ok: true, headerContentType: 'image/png', body: pngPayload }
      }
    });
    const outInstant = path.join(tmp, 'instant.png');
    await flow.generateImage({
      prompt: 'Instant tile',
      outputPath: outInstant,
      ratio: '16:9',
      model: 'Nano Banana 3',
      retries: 1,
      timeoutSec: 10,
      cdp: instantCdp
    });
    assert.strictEqual(instantCdp.submitClicks, 1, 'Instant-finishing tile must never trigger a second Submit click');
    assert.deepStrictEqual(fs.readFileSync(outInstant), pngPayload);

    // Post-submit CAPTCHA / credit banner must halt fail-closed without triggering a second Submit click
    class PostSubmitChallengeCdp extends FakeImageFetchCdp {
      async clickMouse(x, y) {
        if (x >= 400) {
          this.submitClicks++;
          this.pendingTicks = 0;
          this.hasGeneratedTile = false;
          this.state.creditBannerText = 'Out of credits';
        }
      }
    }
    const postChallengeCdp = new PostSubmitChallengeCdp({
      tileImgSrc: preview,
      fetchResponses: {}
    });
    await assert.rejects(
      () => flow.generateImage({
        prompt: 'Post-submit challenge',
        outputPath: path.join(tmp, 'challenge.png'),
        ratio: '16:9',
        model: 'Nano Banana 3',
        retries: 2,
        timeoutSec: 10,
        useJev: false,
        cdp: postChallengeCdp
      }),
      (err) => flow.isCircuitBreakerError(err) && err.reason === 'flow_credit_banner'
    );
    assert.strictEqual(postChallengeCdp.submitClicks, 1, 'Post-submit circuit-breaker trip must halt without a second Submit click');

    console.log('  [PASS] consent guard, image URL rewrite, fetch validation/fallback, single-submit & ratio tokens verified.\n');

    console.log('Test 8: 1080p download ignores the 720p original and uses the more_vert menu...');
    const downloads = path.join(tmp, 'downloads');
    fs.mkdirSync(downloads);
    const small = path.join(tmp, 'small.mp4');
    const full = path.join(tmp, 'full.mp4');
    makeSizedVideo(small, '1280x720');
    makeSizedVideo(full, '1920x1080');
    assert.strictEqual(flow.isFullHdProbe({ valid: true, width: 1080, height: 1920 }), true);
    assert.strictEqual(flow.isFullHdProbe({ valid: true, width: 1280, height: 720 }), false);

    let directClicks = 0;
    const keys = [];
    const dlCdp = new FakeNewFlowDomCdp();
    dlCdp.send = async (method, params = {}) => {
      if (method === 'Input.dispatchKeyEvent' && params.type === 'rawKeyDown') keys.push(params.windowsVirtualKeyCode);
      return {};
    };
    const download1080p = () => {
      assert.strictEqual(keys[0], 16, 'A Shift press must precede the automatic download');
      fs.copyFileSync(full, path.join(downloads, 'clip_1080p.mp4'));
      fs.copyFileSync(small, path.join(downloads, 'clip.mp4'));
      const later = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(downloads, 'clip.mp4'), later, later);
    };
    // Menus open inside a single page script, so this DOM has to mutate live
    dlCdp.buildDocument = () => {
      const root = new FakeElement('BODY');
      const pane = root.appendChild(new FakeElement('DIV', { classes: ['cdk-overlay-pane'] }));
      const tile = root.appendChild(new FakeElement('FLOW-VIDEO-TILE'));
      tile.appendChild(new FakeElement('BUTTON', { attrs: { 'aria-label': 'Tải xuống' }, innerText: 'download', onClick: () => { directClicks++; } }));
      tile.appendChild(new FakeElement('BUTTON', {
        attrs: { 'aria-label': 'Tuỳ chọn khác' },
        innerText: 'more_vert',
        onClick: () => {
          pane.appendChild(new FakeElement('BUTTON', {
            innerText: 'download Tải xuống',
            onClick: () => {
              pane.appendChild(new FakeElement('BUTTON', { innerText: '1080p Đã tăng độ phân giải', onClick: download1080p }));
            }
          }));
        }
      }));
      return root;
    };
    const out = path.join(tmp, 'out.mp4');
    await flow.downloadCloud1080p(out, 5, { cdp: dlCdp, downloadDirs: [downloads], pollIntervalMs: 10 });
    assert.strictEqual(flow.verifyVideoFileWithFfprobe(out).height, 1080);
    assert.strictEqual(directClicks, 0, 'The tile Download button saves 720p and must not be used');
    console.log('  [PASS] 1080p download path verified.\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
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
  assert.strictEqual(homeVidCdp.state.libraryClicks, 1, 'ensureVideoSettings must select library view after leaving "/"');
  assert.strictEqual(homeVidCdp.state.libraryActive, true);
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

  await runAgentUiTests();

  console.log('=== ALL GOOGLE FLOW NEW-UI DOM FIXES TESTS PASSED ===');
})().catch(err => {
  console.error('\n[FAIL] Google Flow new-UI fixes test suite failed:', err);
  process.exit(1);
});

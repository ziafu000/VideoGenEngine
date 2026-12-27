# Contributing to VideoGen Engine

Thank you for your interest in contributing to **VideoGen Engine**! We welcome bug reports, feature suggestions, documentation improvements, and pull requests from the community.

> **Product Compass:** Read [VISION.md](VISION.md) first for VideoGenEngine's invariants, target audience, and non-goals before proposing features, scope changes, or architectural changes.

---

## 🛡️ Intellectual Property & Storyboard Protection

Please keep the following principles in mind when contributing:

1. **Keep Engine Logic Generic:**
   - VideoGen is an open-source engine framework. Engine code (`engine/`, `videogen`) must **never contain hardcoded series titles, character names, or private plotlines**.
   - All private storyboards reside under `storyboards/` (which is gitignored). Only generic community templates belong in `examples/storyboards/`.
2. **Never Commit Private Assets:**
   - Raw character assets, voice recordings, and private video outputs must never be committed. The `.gitignore` is pre-configured to protect these directories.

---

## 🛠️ Development Setup

1. **Clone the Repository:**
   ```bash
   git clone https://github.com/ziafu000/VideoGenEngine.git
   cd VideoGenEngine
   chmod +x ./videogen
   ```

2. **Enable Pre-Commit Security Hooks:**
   - VideoGen enforces an automated pre-commit guard to prevent accidental commits of private channel IDs, proprietary metadata, or credentials.
   - Configure git hooks by running:
     ```bash
     npm run prepare
     ```
     *(Or manually: `git config core.hooksPath .githooks`)*

3. **Zero Runtime Dependencies & Opt-In Python TTS:**
   - The core engine runs entirely on **native Node.js v20+** standard libraries without requiring `npm install` or third-party npm packages (`package.json` stays at 0 runtime dependencies).
   - Optional local Python TTS dependencies are strictly opt-in and split per engine under `requirements/` (`requirements/vieneu.txt`, `requirements/vieneu-onnx.txt`, `requirements/f5-tts.txt`, `requirements/chatterbox.txt`, `requirements/omnivoice.txt`, `requirements/qwen3-tts.txt`, `requirements/kokoro.txt`). Never auto-install heavy Python/Torch packages by default.
   - You can optionally link the CLI globally during development:
     ```bash
     npm link
     ```

4. **Verify System Health, Providers, Preflight & Tests:**
   - Run the comprehensive preflight diagnostic (human-readable or machine-readable JSON) and full offline regression suite:
     ```bash
     ./videogen doctor
     ./videogen doctor --json
     ./videogen providers --json
     npm test
     ```
   - Optional: verify browser CDP bridge connectivity independently only if working on CDP adapters:
     ```bash
     ./videogen bridge status
     ```

5. **Axi Tooling Ecosystem Compatibility:**
   - Maintain non-blocking fallbacks when querying `quota-axi` or capturing diagnostic screenshots with `chrome-devtools-axi`.

---

## 📋 Pull Request Guidelines

1. **Zero-Leak Security Guard Preflight:**
   - Contributors must ensure all staged changes pass the automated security audit.
   - Verify that your staged changes pass `.githooks/pre-commit` and run `./videogen doctor` (the **Zero Leak Audit** must be 100% green before submitting a pull request).
2. **Focus on Modularity:**
   - Keep module boundaries clean (`engine/flow.js`, `engine/tts.js`, `engine/compositor.js`, etc.).
   - Follow the established CDP error-handling and fallback conventions.
3. **TypeSafe Jev & Axi Ecosystem Compatibility:**
   - Whenever adding browser interaction steps, ensure they are resilient to UI variations and consider adding semantic classification via `browser-jev` with safe heuristic fallbacks.
   - Support `CHROME_DEVTOOLS_AXI_SESSION` for concurrent multi-platform upload session isolation.
4. **Shell & Node.js Standards:**
   - Ensure all code passes syntax checks (`node -c <file>`).
   - Keep scripts ShellCheck-clean if contributing bash utilities.

---

## 🔌 Adding a New Provider Adapter

VideoGenEngine keeps media and voice engines strictly decoupled via two zero-dependency registries: `engine/providers/` (visual/LLM) and `engine/tts_providers/` (voice synthesis). Before opening a PR, you can also file a [New Provider Adapter](.github/ISSUE_TEMPLATE/new-provider-adapter.yml) issue to align on scope.

### 1. Visual / LLM Adapter (`engine/providers/`)

Create `engine/providers/<id>.js` exporting a provider descriptor and register it in `engine/providers/index.js` via `registerProvider()`:

```js
// engine/providers/my_provider.js
'use strict';

async function generateImage({ prompt, outputPath, ratio, resolution, model, modelId, shot, env }) {
  // Use Node 20+ native fetch() (0 npm runtime deps).
  // PaidCallBudget is enforced centrally by engine/providers/index.js before invocation.
  // Write outputs atomically via engine/lifecycle.js and return { file: outputPath }.
}

async function generateVideo({ shotId, prompt, outputPath, ratio, resolution, clipDuration, model, modelId, shot, env }) {
  // Paid video POST submissions MUST disable blind multi-retries (maxRetries: 0).
  // Write outputs atomically via engine/lifecycle.js and return { file: outputPath }.
}

module.exports = {
  id: 'my-provider',
  name: 'My Headless Provider',
  requiresBridge: false,       // true only for optional Chrome CDP adapters
  isPaid: true,                // enforces --max-paid-calls budget cap
  capabilities: {
    image: true,
    video: true,
    video_ingredients: false,
    character_sheet: false,
    llm: false
  },
  generateImage,
  generateVideo
};
```

**Wiring checklist:**
1. Register in `engine/providers/index.js` (`registerProvider(myProvider)`).
2. Add model aliases and defaults in `engine/providers/catalog.js` and surface readiness metadata in `engine/capabilities.js` so `./videogen providers --json` and `./videogen plan --json` report it accurately.
3. Add an offline unit test in `tests/` using a local loopback HTTP mock (no live keys or network calls) and append it to `package.json`'s `"test"` script.

### 2. TTS Adapter (`engine/tts_providers/`)

Create `engine/tts_providers/<id>.js` (plus an optional `<id>_engine.py` worker for local Python models) and register it in `engine/tts_providers/index.js` via `registerTtsProvider()`:

```js
// engine/tts_providers/my_tts.js
'use strict';

const METADATA = Object.freeze({
  id: 'my-tts',
  aliases: [],
  name: 'My Local TTS (Apache-2.0)',
  mode: 'local-cpu',           // 'local-gpu' | 'local-cpu' | 'headless-api' | 'cdp-browser'
  hardware: 'CPU (0 VRAM)',
  languages: ['en', 'multi'],
  license: 'Apache-2.0',
  implemented: true,
  requiresBridge: false,
  import_name: 'my_tts',       // checked read-only by doctor/plan
  python_env_key: 'MY_TTS_PYTHON',
  requirements_file: 'requirements/my-tts.txt',
  fix_command: 'pip install -r requirements/my-tts.txt',
  capabilities: { tts: true, voice_cloning: false, voice_design: false, batch: true, onnx_cpu: false }
});

async function synthesizeStoryboard(storyboardData, targetShotIds = null, sbPath = null, options = {}) {
  // Synthesize shot audio atomically, run MD5 anti-doubling assertions via ./helpers,
  // fail closed with structured TTS_MISSING_DEP if optional Python deps are absent,
  // and return the episode audio output directory.
}

module.exports = { ...METADATA, synthesizeStoryboard };
```

**Wiring checklist:**
1. Register in `engine/tts_providers/index.js` (`registerTtsProvider(myTtsProvider)`).
2. If Python-backed, add your provider's env var mapping to `TTS_PYTHON_ENV_KEYS` in `engine/config.js` (so `config.resolveTtsPython()`, `doctor`, and `plan` honor `python_env_key`), add an opt-in `requirements/<id>.txt`, and list it in `requirements.txt` (never auto-install heavy weights).
3. Add offline unit tests in `tests/` (mocking Python/FFmpeg or using synthetic WAVs) and wire into `package.json`.

### 3. Validate Before Opening a PR

```bash
npm test
./videogen doctor --json
./videogen providers --json
sh .githooks/pre-commit
```

---

## 🐛 Reporting Bugs & Issues

Please open an issue on GitHub with:
- Operating system and environment (WSL2 Ubuntu, native Linux, etc.).
- Node.js version (`node -v`) and FFmpeg version (`ffmpeg -version`).
- The command executed and relevant error logs.
- Redact any sensitive prompts, channel IDs, or API keys before submitting!

---

## 📄 License

VideoGenEngine is distributed under the **Apache License 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)). By contributing, you agree that your contributions will be licensed under the Apache License 2.0; new third-party provider adapters should use Apache-2.0/MIT-compatible licensing.

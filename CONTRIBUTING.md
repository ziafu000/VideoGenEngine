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

## 🐛 Reporting Bugs & Issues

Please open an issue on GitHub with:
- Operating system and environment (WSL2 Ubuntu, native Linux, etc.).
- Node.js version (`node -v`) and FFmpeg version (`ffmpeg -version`).
- The command executed and relevant error logs.
- Redact any sensitive prompts, channel IDs, or API keys before submitting!

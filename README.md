# 🎬 VideoGenEngine (v2.0)

> **0-dependency pure-headless video backend built for AI coding agents — even a compact local 35B model can direct, voice, QC-check, and render 1080p MP4s with zero guesswork.**
>
> Declarative **Storyboard-as-Code** (`schema_v2.json`) + pluggable visual/LLM/TTS/3D adapters + deterministic FFmpeg compositing, `libass` ASS captions, and pre-upload QC — keeping 100% of channel identities, storyboards, voice assets, and credentials isolated in your private workspace.

[![Zero Dependencies](https://img.shields.io/badge/npm%20runtime%20deps-0-brightgreen)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js)](https://nodejs.org/)
[![Pure Headless](https://img.shields.io/badge/Architecture-Pure%20Headless-0EA5E9)](VISION.md)
[![Multi-Engine TTS](https://img.shields.io/badge/Multi--Engine%20TTS-7%20Adapters%20(6%20Local%20OSS)-8B5CF6)](engine/tts_providers/index.js)
[![FFmpeg QC](https://img.shields.io/badge/FFmpeg%20QC-Black%20%7C%20Freeze%20%7C%20Silence-007808?logo=ffmpeg)](engine/qc.js)
[![Keyless Open Media](https://img.shields.io/badge/Open%20Media-%240%20Keyless%20PD%2FCC0%2FCC--BY-F59E0B)](engine/providers/open_media.js)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

🧭 **[Product Vision](VISION.md)** — compass, invariants, and non-goals &bull; 🤖 **[Agent Onboarding](skills/agent-onboarding.md)** &bull; 📘 **[Workflow Reference](WORKFLOW.md)** &bull; 🤝 **[Contributing](CONTRIBUTING.md)**

---

## ⚡ 10-Second Zero-API-Key Quickstart

Run an end-to-end offline production with **no API keys, no Chrome, and no `npm install`** (requires only Node.js `>=20` and `ffmpeg`/`ffprobe`):

```bash
# Option A: Standalone via npx from any empty workspace directory
mkdir my-video-workspace && cd my-video-workspace
npx videogen-engine doctor --json

# Generate 2 synthetic test frames in your workspace for the offline demo
mkdir -p renders/hello_world_offline
ffmpeg -y -f lavfi -i color=c=#1E3A5F:s=1280x720:d=1 -frames:v 1 renders/hello_world_offline/shot_01.png
ffmpeg -y -f lavfi -i color=c=#8C4A1C:s=1280x720:d=1 -frames:v 1 renders/hello_world_offline/shot_02.png

# Assemble & stage locally inside your CWD workspace (0 API spend, 0 uploads)
npx videogen-engine run examples/storyboards/hello_world_offline.json --stage-only

# Run the deterministic FFmpeg QC gate (black / freeze / silence checks)
npx videogen-engine qc output/hello_world_offline_Master.mp4 --storyboard examples/storyboards/hello_world_offline.json --json
```

```bash
# Option B: From a cloned repository (zero npm install)
git clone https://github.com/ziafu000/VideoGenEngine.git && cd VideoGenEngine
./videogen doctor --json
./videogen run examples/storyboards/hello_world_offline.json --stage-only
```

> **CLI Entrypoints & Workspace Resolution:** When invoked via `npx videogen-engine` (or `node /path/to/videogen`) from any external directory, mutable workspace paths (`storyboards/`, `renders/`, `audio/`, `output/`, `assets/`, `.env`) resolve relative to your current working directory (`process.cwd()`), while read-only shipped templates (`examples/`, `.env.example`) resolve automatically from the installed package. On Windows Native (PowerShell/CMD), use `npx videogen-engine <command>` or `node videogen <command>`.

> 🎥 **25–40s Agent-Native Meta-Demo (Coming Soon):** *[Placeholder slot for the upcoming 25–40s terminal + 1080p render showcase demonstrating a coding agent running `doctor --json` → `providers --json` → `init` → `validate` → `plan` → `run --stage-only` → `qc --json` end-to-end.]*

---

## 🎬 Why VideoGenEngine? — Declarative Headless Video Orchestration

<div align="center">
  <table>
    <tr>
      <th width="50%" align="center">🇺🇸 English Edition (Master)</th>
      <th width="50%" align="center">🇻🇳 Vietnamese Edition (Lồng Tiếng)</th>
    </tr>
    <tr>
      <td align="center">
        <video src="https://github.com/user-attachments/assets/dd685e47-ccd7-4b6f-a211-5bbe2ad513f0" controls width="100%" style="border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.4);"></video>
        <br>
        🎬 <strong>Play 1080p English Above</strong> &bull; <a href="https://github.com/user-attachments/assets/dd685e47-ccd7-4b6f-a211-5bbe2ad513f0">Direct Stream</a><br>
        <small>HyperFrames Source: <a href="https://github.com/ziafu000/VideoGenEngine/blob/main/promo/why_videogen/index.html"><code>index.html</code></a> &bull; <a href="https://github.com/ziafu000/VideoGenEngine/tree/main/promo/why_videogen/compositions"><code>compositions/</code></a></small>
      </td>
      <td align="center">
        <video src="https://github.com/user-attachments/assets/aeab9d38-fc5f-4882-ad77-26524ad5a140" controls width="100%" style="border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.4);"></video>
        <br>
        🎬 <strong>Play 1080p Vietnamese Above</strong> &bull; <a href="https://github.com/user-attachments/assets/aeab9d38-fc5f-4882-ad77-26524ad5a140">Direct Stream</a><br>
        <small>HyperFrames Source: <a href="https://github.com/ziafu000/VideoGenEngine/blob/main/promo/why_videogen/index_vi.html"><code>index_vi.html</code></a> &bull; <a href="https://github.com/ziafu000/VideoGenEngine/tree/main/promo/why_videogen/compositions_vi"><code>compositions_vi/</code></a></small>
      </td>
    </tr>
  </table>
</div>

### 💡 Systems Architecture vs. Ad-Hoc Media Pipelines
Building automated video production pipelines often devolves into brittle glue scripts, tightly coupled vendor calls, and manual NLE assembly. VideoGenEngine replaces ad-hoc workflows with a deterministic, schema-driven backend engineered for modularity, reproducibility, and provider portability.

| Systems Dimension | Ad-Hoc Scripts & Manual NLE Workflows | VideoGenEngine Core Backend |
| :--- | :--- | :--- |
| **Architecture & Declarative Schema** | Imperative glue scripts, hardcoded media paths, and format-specific pipelines | **Structured JSON Storyboard Schema** (6 orthogonal parameter dimensions: geometry, timeline, voice, visuals, subtitles, audio mix) with strict workspace isolation |
| **Provider Abstraction & Pluggable Adapters** | Tightly coupled to a single vendor SDK or manual browser exports | **Unified Provider Registry & Adapter Gateway**: official headless **Gemini API** (`gemini`: `gemini-omni-1.2-flash`, `gemini-nano-banana-3`, `gemini-helium`/`4-neon`/`4-carbon` via zero-dep Node `fetch`), remote & local OpenAI-compatible **HTTP API Gateways** (`gateway`: LiteLLM / Vercel AI Gateway / OpenRouter / local loopback endpoints), keyless open-license stock B-roll (`open-media`: NASA / Wikimedia Commons / Internet Archive), custom **`registerProvider()` adapters**, and a pluggable **Chrome CDP browser adapter** (`google-flow`: Omni 1.2 Flash / Nano Banana 3 / Veo 3.1, with 1080p upscale & 70ms Jev fallback) |
| **3D Previz & Asset Consistency** | Prompt guesswork, inconsistent geometry, and character drift across shots | **Headless Blender 3D Previz & Lookdev** (`./videogen previz`) + **Forma Parametric `.glb` Assets** (`./videogen asset3d`) + `@Character` ingredient references |
| **Voice & Deterministic Compositing** | Unsynced dialogue, container timebase freezes (`-c copy`), and manual captioning | **Local & Cloud Neural TTS** (Chatterbox-Turbo / VieNeu-TTS / OmniVoice / Qwen3-TTS / Kokoro-82M / F5-TTS / ElevenLabs), single-pass **FFmpeg Concat Filter**, **HyperFrames** overlays, **`libass` ASS subtitles**, and MD5 deduplication guards |
| **Reproducible CLI Orchestration & Scheduling** | Hours of manual NLE stitching and repetitive dashboard uploads | **Deterministic Headless CLI** (`./videogen run`, `./videogen loop`) with content-hash caching, preflight diagnostics (`doctor`), and automated multi-platform scheduling (YouTube, Facebook Reels, TikTok) |

* **Token-Efficient Agent Architecture:** Instead of forcing an AI agent to write ephemeral glue scripts or guess FFmpeg flags, VideoGenEngine exposes deterministic, modular CLI subcommands (`./videogen`). Any coding or directing agent can orchestrate full pipelines from a declarative JSON storyboard.

---

## 🧱 Core Backend vs. User Channel Workspace (Strict Isolation Boundary)

VideoGenEngine is architected with a **100% hard boundary** between the open-source core backend and your private channel workspaces:

| Layer | Location | Tracked in Git? | Contains |
| :--- | :--- | :--- | :--- |
| **Open-Source Core Backend** | `videogen`, `engine/`, `examples/`, `skills/`, `tests/`, docs | **Yes (Public)** | Pure parameter-driven runtime, CDP automation, FFmpeg/HyperFrames compositors, placeholder-only templates, generic prompt/script guides, and regression tests. Zero channel names, channel IDs, voice personas, or proprietary art styles. |
| **User Channel Workspace** | `storyboards/`, `assets/`, `.env`, external channel folders | **No (Gitignored)** | Private storyboards and scripts, YouTube/Facebook/TikTok channel IDs & aliases (`.env`), voice reference WAVs (`assets/voices/`), `assets/voice_profiles.json`, `assets/pronunciation_dict.json`, BGM/SFX tracks, logos, and channel-specific art-style / prompt guides. |
| **Ephemeral Build Artifacts** | `renders/`, `audio/`, `output/` | **No (Gitignored)** | Raw generated clips/stills, synthesized voice tracks, and rendered master MP4s. |

* **Automated Zero-Leak Guards:** Both `.githooks/pre-commit` and `./videogen doctor` enforce this boundary automatically—blocking `.env*` files (except `.env.example`, which is still content-scanned), private directories (`storyboards/*`, `assets/*`, `renders/*`, `audio/*`, `output/*`, `scripts/*`, `backup/*`, allowing only `.gitkeep`), private creator files (`voice_profiles.json`, `voice_profiles.local.json`, `local_*.js`, `local_*.py`), YouTube Channel IDs (`UC...`), API keys & provider API key assignments, Google OAuth access/refresh tokens, browser session cookies, PEM private keys, local home paths, private CDP profile/user-data-dir values (`CDP_RENDER_*`, `CDP_PUBLISH_*`, `CHROME_*`), and custom private tokens configured in your local `.env` (`ZERO_LEAK_BLOCKLIST`, `YOUTUBE_CHANNELS_JSON`, etc.).

---

## 🛠️ Key Architectural Capabilities

**VideoGenEngine v2.0** operates as a modular, parameter-driven backend orchestrating pluggable media providers, local neural/3D runtimes, and deterministic FFmpeg compositing from declarative JSON storyboards:

1. 🔌 **Unified Provider Registry & Pluggable Adapters:** Routes image, video, character-sheet, and LLM calls through `engine/providers/` with a 5-level override chain (`CLI > Shot > Storyboard > .env > Default`), supporting the official pure-headless Gemini API adapter (`gemini`), OpenAI-compatible HTTP API gateways (`gateway`), the $0 keyless open-license stock B-roll provider (`open-media`: NASA Image & Video Library, Wikimedia Commons, and Internet Archive with strict PD/CC0/CC-BY verification and automatic attribution sidecar + `--stage-only` metadata), custom `registerProvider()` adapters, and the optional `google-flow` browser adapter — alongside the modular TTS Provider Registry (`engine/tts_providers/`, see item 4 below) and headless Blender/Forma 3D runtimes (`engine/previz.js`, `engine/forma.js`).
2. 🧠 **TypeSafe Jev System One AI Decider:** Sub-second semantic decision engine (`jev-latest`) evaluating pre-flight prompt safety, detecting Google Flow policy refusals in 5–10s (instead of hanging for 240s), monitoring cloud 1080p upscale errors (~70ms fallback), and verifying upload metadata.
3. 🎛️ **Universal Declarative Architecture (The 6-Dimensional Parameter Matrix):**
   Zero format lock-in. Any production format is declared through 6 orthogonal parameter dimensions in storyboard JSON (`geometry`, `timeline`, `voice`, `visuals`, `subtitles`, `audio_mix`):
   - **Clean Vertical Shorts (`9:16`):** Multi-shot 10s clips via Google Flow (`hardsub: false`), configurable narration density, and 3-bus audio mixing (Voice + SFX + BGM).
   - **Subtitled Vertical Shorts (`9:16`):** High-visibility bold yellow `libass` ASS captions (`bouncy_neon` / `ShortsYellow`) + matching `.srt` softsubs synchronized to shot voiceover timing, or 9:16 source-video clipping with word-highlighted ASS captions and HyperFrames data-driven motion overlays (`./videogen podcast-short`).
   - **Static Image-Cut Explainers (`16:9` / `9:16`):** Image-mode generation via headless `gemini`, HTTP `gateway`, or the `google-flow` adapter (**Nano Banana 3** default; backward-compatible with `Nano Banana Pro`) through `engine/providers/`, with automated settings lock (`ensureFlowSettings`), MD5 deduplication, automated semantic clause segmentation (`./videogen explainer`), multi-cut pacing (`applyMultiImagePacing`), and 1-pass static hard-cut assembly via FFmpeg `ffconcat`.
   - **Widescreen Multi-Shot & Silent-Cinema Series (`16:9`):** Character consistency via `@Character` ingredient chips (`./videogen character`, `flow_mode: "ingredients"`), Dual-Zone ASS subtitles (bottom dialogue + top HUD), or `cinema_silent` mode (`tts: false`) with `xfade` transitions and Unicode/logo title & closing cards.
   - **Custom Formats:** Copy `examples/storyboards/universal_template.json` or `examples/storyboards/template_short_9x16.json` into `storyboards/` and fill in your own workspace parameters and visual style.
4. 🎙️ **Modular TTS Provider Registry (`engine/tts_providers/`: `chatterbox`, `vieneu`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, `auto`, `none`):**
   - **Local Expressive English GPU TTS (`chatterbox` — `engine/tts_providers/chatterbox_engine.py`, MIT):** ~350M-param Chatterbox-Turbo (~1.5–2.2 GB VRAM FP16, CPU fallback) with optional 5s zero-shot cloning via `voice.ref_audio`, intact paralinguistic tags (`[laugh]`, `[chuckle]`, `[cough]`), exact `ffprobe` duration reporting, and MD5 anti-doubling guard. See `examples/storyboards/template_en_chatterbox.json`.
   - **Local Neural TTS (`vieneu` — `engine/vieneu_engine.py`, Apache-2.0):** 48 kHz local Vietnamese/English synthesis with explicit `--backend cuda|onnx|auto` (`voice.settings.backend` / `VIENEU_BACKEND`) for CUDA GPU or torch-free CPU ONNX execution, configurable sampling temperature (`0.4`–`0.5`), default synthesis watermarking, and private profiles in gitignored `assets/voice_profiles.json`. See `examples/storyboards/template_vi_vieneu.json`.
   - **Local Multilingual 600+ Languages & Voice Design (`omnivoice` — `engine/tts_providers/omnivoice_engine.py`, Apache-2.0):** `k2-fsa/OmniVoice` supporting 600+ languages, zero-shot voice cloning (`voice.ref_audio`), Voice Design (`voice.voice_design` / `voice.instruct`), and configurable checkpoints via `voice.model` or `OMNIVOICE_MODEL` (e.g. `splendor1811/omnivoice-vietnamese`). See `examples/storyboards/template_multilingual_omnivoice.json`.
   - **Local Voice Design & CustomVoice (`qwen3-tts` — `engine/tts_providers/qwen3_tts_engine.py`, Apache-2.0):** Configurable `Qwen3-TTS` checkpoints (`Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice` default ~2.5–3.5 GB VRAM local; `Base` / `VoiceDesign` / `1.7B` via `voice.model` or `QWEN3_TTS_MODEL`), preset speakers, Voice Design instructions, and zero-shot cloning.
   - **Local 0-VRAM CPU Fallback (`kokoro` — `engine/tts_providers/kokoro_engine.py`, Apache-2.0):** Lightweight 82M-param Kokoro-82M running fast on CPU with 0 VRAM (replaces the legacy `kokoro -> f5-tts` alias redirect and powers `provider: "auto"` CPU-only English fallback).
   - **Local Zero-Shot Voice Cloning (`f5-tts` — `engine/f5_engine.py`, MIT):** Offline CUDA/CPU zero-shot voice cloning via storyboard `voice.ref_audio` / `voice.ref_text` (or `F5_REF_AUDIO` / `F5_REF_TEXT`), configurable playback speed, trailing silence trimming with 2-tier padding, optional `assets/pronunciation_dict.json`, and broadcast EQ chain.
   - **Automatic Language/Hardware Routing (`provider: "auto"`) & Browser CDP (`elevenlabs`):** `voice.provider: "auto"` routes by `voice.language` + hardware + local runtime readiness (EN GPU → `chatterbox`, EN CPU → `kokoro`, VI → `vieneu`, multilingual → `omnivoice`) while preserving the legacy unset default (`vieneu`); optional `elevenlabs` reads inline `storyboard.voice_profiles` with `quota-axi` preflight and `previousHistoryId` polling. Missing optional Python engines fail closed with structured JSON-serializable `TTS_MISSING_DEP` errors (never auto-installing).
   - **Strict Anti-Voice-Doubling & Configurable Audio Bus:** Mandatory MD5 uniqueness assertions across shot audio/video inputs and independent `voice_volume`, `sfx_volume`, and `bgm_volume` (`0` omits BGM).
5. 🔤 **Dual-Zone & Shorts Subtitle Engine (`.ass` via `libass` + `.srt`):**
   - **Dual-Zone Cinema ASS (`dual_zone_cinema` / `clean`):** Tier A bottom-center dialogue + optional Tier B top-center HUD captions (`dialogueFontSize`, `protocolFontSize`, `dialogueMarginV`, `protocolMarginV` overrides under `subtitles`) with `voice_delay_sec` synced to FFmpeg `adelay` + matching `.srt` softsubs.
   - **Shorts ASS (`bouncy_neon`):** High-visibility bold yellow `libass` ASS captions (`ShortsYellow`) synchronized to shot voiceover timing + matching `.srt` softsubs (for word-highlighted captions & animated motion overlays, use `./videogen podcast-short` + HyperFrames).
   - **Clean Footage Guardrail:** Mandatory prompt hygiene (`CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.`) prevents unwanted AI-baked text.
6. ⏱️ **Timeline Prompting & Anti-Freeze FFmpeg Compositor:**
   - Structures multi-beat 10s video prompts (`[0.0s - 3.0s]`, `[3.0s - 6.5s]`, `[6.5s - 10.0s]`) for dynamic camera choreography.
   - Enforces single-pass **FFmpeg Concat Filter** (never `-c copy` demuxer on heterogeneous MP4 clips) to re-index divergent timebases and prevent frozen frames at shot boundaries.
7. 💾 **Archival & Multi-Platform Publishing Automation:**
   - Automates deterministic metadata entry and scheduling to YouTube Studio (with fail-closed channel ID verification, pre-flight metadata screening, and configurable visibility/scheduling), Meta Business Suite (Facebook Reels), and TikTok Studio, plus `./videogen archive` to migrate assets to external storage and keep the working tree clean.

---

## 📐 Architecture Overview

```
      [ User Channel Workspace (Gitignored: storyboards/, assets/, .env) ]
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────┐
│                     ./videogen Core CLI Orchestrator                   │
├────────────────────────────────────────────────────────────────────────┤
│                                                                        │
│  1. BRIDGE VERIFICATION (Conditional — `engine/bridge.js`, `cdp.js`)   │
│     └── Skipped when headless; opens only required CDP tabs when used  │
│                                                                        │
│  2. UNIFIED PROVIDER REGISTRY (`engine/providers/`, `engine/flow.js`)  │
│     ├── 5-level override: CLI > Shot > Storyboard > .env > Default     │
│     ├── `gemini` (Headless Interactions+Files API: Omni 1.2 / NB3 / LLM)│
│     ├── `gateway` (Zero-dep Node 20 fetch: Image / Video / LLM Vision) │
│     ├── `open-media` ($0 Keyless Stock: NASA / Wikimedia / Archive)    │
│     ├── `google-flow` (CDP: Omni 1.2 Flash / Nano Banana 3 / Veo 3.1)  │
│     └── Pre-render capability checks, provider/model cache hash, Jev   │
│                                                                        │
│  3. VOICEOVER SYNTHESIS (`engine/tts_providers/`, `engine/tts.js`)     │
│     ├── Local neural TTS (`chatterbox`, `vieneu`, `omnivoice`,         │
│     │   `qwen3-tts`, `kokoro`, `f5-tts`)                               │
│     ├── `provider: "auto"` routing & optional `elevenlabs` CDP         │
│     └── Structured `TTS_MISSING_DEP` errors + MD5 anti-doubling guard  │
│                                                                        │
│  4. SUBTITLES & OVERLAYS (`engine/subtitles.js`, `podcast_hyperframes/`)│
│     ├── Shorts ASS / Dual-Zone Cinema ASS (+ SRT) or Clean Footage     │
│     └── Word-highlighted ASS + HyperFrames 9:16 motion components      │
│                                                                        │
│  5. COMPOSITOR (`engine/compositor.js`, `shorts.js`, `podcast_clipper.js`)
│     ├── Single-pass FFmpeg Concat Filter (anti-freeze PTS re-indexing) │
│     ├── Static hard-cut `ffconcat` & silent-cinema `xfade` / cards     │
│     └── MD5 integrity guard + 3-bus audio mix (Voice + SFX + BGM)      │
│                                                                        │
│  6. PUBLISHING, STAGING & ARCHIVAL (`youtube*.js`, `facebook*.js`, `tiktok*.js`, `stage.js`, `archive.js`)
│     ├── Fail-closed CDP uploaders (YouTube / Facebook Reels / TikTok)  │
│     ├── Optional `--stage-only` bundle export (`output/ready_to_publish`)│
│     └── External drive archival & local temp workspace cleanup         │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 🚀 Quick Start (Native Windows, macOS, Linux & WSL2)

> 💡 **100% Pure Node.js Cross-Platform Engine:** VideoGenEngine runs directly on **Windows Native (PowerShell / CMD)**, **macOS**, **Linux Native**, and **WSL2**. **WSL2 is strictly optional.**

### 1. Prerequisites
- **Node.js:** v20+ (v22/v24 recommended for native `WebSocket` and `fetch`).
- **FFmpeg & FFprobe (with `libass` and `freetype`):**
  - **Windows Native:** `winget install Gyan.FFmpeg` (ensure `ffmpeg` and `ffprobe` are on `PATH`); run `node videogen <command>` (or `videogen <command>` after `npm link`).
  - **Linux Native / WSL2:** `sudo apt-get update && sudo apt-get install -y ffmpeg`; run `./videogen <command>`.
  - **macOS (`darwin`):** `brew install ffmpeg`; run `./videogen <command>` or `node videogen <command>`.
- **Optional Google Chrome (only for browser-adapter workflows):** Required only if using optional CDP browser adapters (`google-flow`, `elevenlabs`, or studio uploaders); not required for headless `gemini` / HTTP `gateway` + local TTS/Blender pipelines. Render adapters and studio uploaders require separate Chrome CDP ports, profiles, and user-data directories (defaults: render `9223`/`9222`, publish `9224`; see [WORKFLOW.md §2.2](WORKFLOW.md#22-port-architecture--starting-the-bridge)).
- **Optional Local Neural TTS (Python 3.10+):** Strictly opt-in per engine via `pip install -r requirements/<engine>.txt` (`chatterbox.txt`, `vieneu.txt`, `vieneu-onnx.txt`, `omnivoice.txt`, `qwen3-tts.txt`, `kokoro.txt`, `f5-tts.txt`; see `requirements.txt` index). Configure `VIDEOGEN_TTS_PYTHON` (or per-engine `<ENGINE>_PYTHON`) in `.env`.
- **Optional 3D Previz & Parametric Assets:** Install Blender 4.2+ LTS and/or `forma-3d` (`npm install -g forma-3d`) to enable `./videogen previz` and `./videogen asset3d` (checked non-blockingly by `./videogen doctor`).
- **Optional Axi Tooling (`quota-axi`):**
  ```bash
  npm install -g quota-axi
  ```
- **Optional TypeSafe AI Key:** Set `TYPESAFE_API_KEY` in `.env` for System One semantic browser decisions (falls back to DOM heuristics if unset).

### 2. Installation & Workspace Initialization
```bash
# Clone the open-source core backend
git clone https://github.com/ziafu000/VideoGenEngine.git VideoGen
cd VideoGen
chmod +x ./videogen

# Enable pre-commit Zero-Leak security hook
npm run prepare

# Optional: Link CLI globally
npm link

# Initialize private local environment (gitignored)
cp .env.example .env
mkdir -p storyboards assets/voices renders audio output

# Optional: stock VieNeu-TTS works out of the box using engine/voice_profiles.example.json.
# Only copy the template below when you are ready to replace YOUR_VOICE_PRESET with your own preset/clone:
# cp examples/voice_profiles.example.json assets/voice_profiles.json

# Verify Node.js, FFmpeg, hardware, providers, and Zero-Leak guards (human or --json)
./videogen doctor --json
./videogen providers --json

# Non-interactive scaffolding (.env created ONLY if absent + canonical v2 storyboard):
./videogen init --slug starter_ep --lang en --visual offline --tts none --aspect 16:9 --json
./videogen validate storyboards/starter_ep.json --json
./videogen plan storyboards/starter_ep.json --stage-only --json
```

For the optional offline "Hello World" smoke test (`examples/storyboards/hello_world_offline.json` + FFmpeg QC), see [10-Second Zero-API-Key Quickstart](#-10-second-zero-api-key-quickstart) above.

### 3. Launch Chrome Remote Debugging Bridge (Optional — Browser Adapters Only)
```bash
# Automatic launch for the Render CDP context (macOS / Linux / WSL2):
./videogen bridge

# Automatic launch for the Render CDP context (Windows Native PowerShell / CMD):
node videogen bridge
```
Or launch Chrome manually for the **render** context (`--remote-debugging-port=9222 --user-data-dir="<RenderUserDataDir>"`), and when using CDP uploaders (`upload`, `facebook`, `tiktok`), launch a **separate publish** Chrome instance on a distinct port/profile/user-data-dir configured via `CDP_PUBLISH_*` in `.env` (default port `9224`; see [WORKFLOW.md §2.2](WORKFLOW.md#22-port-architecture--starting-the-bridge)), then verify both bridges and isolation preflight:
```bash
./videogen bridge status
./videogen doctor
```

---

## 🕹️ CLI Command Reference (`./videogen`)

| Command | Action | Description |
| :--- | :--- | :--- |
| `./videogen doctor [--json]` | **Health & Security Audit** | Checks Node.js, FFmpeg/FFprobe, hardware (GPU/VRAM or CPU), Python/uv, `.env`, headless providers (`gemini` / `gateway` / `open-media`) & offline smoke test, optional Render/Publish CDP bridges & fail-closed isolation preflight, Flow guardrails, optional Blender/Forma 3D capabilities, pre-commit hook, and Zero-Leak audit. Pass `--json` for single-document machine-readable JSON output. |
| `./videogen providers [--json]` | **6-Domain Capability Registry** | Lists all 6 capability domains (`video`, `image`, `llm`, `tts`, `previz_3d`, `publish`) presenting headless APIs (`gemini`, `gateway`, `open-media`) and offline smoke test ahead of optional CDP adapters (`google-flow`, `elevenlabs`, studio uploaders), with `mode`, `hardware`, `languages`, `license`, `recommended`, `status`, `setup_hint`, `fix_command`, `fallback_suggestion`, and `next_step` (never prints API keys). |
| `./videogen init [--slug=<id>] [--lang=en\|vi\|multi] [--visual=...] [--tts=...] [--aspect=...] [--platforms=...] [--channel-preset=<path>] [--out=<path>] [--force] [--json]` | **Project Scaffolding** | Non-interactively creates `.env` from `.env.example` ONLY if absent (never overwrites existing secrets) and writes one canonical v2 starter storyboard (`bgm_volume: 0`, local staging default, zero duplicated shot fields) optionally merged with a channel preset (`examples/channel_preset.example.json` or private `assets/channels/*.json`). |
| `./videogen validate <sb> [--allow-placeholders] [--json]` | **Preflight Linter** | Zero-side-effect schema v2 & small-model linter checking types, unresolved `${...}` placeholders, missing local assets (`bgm_path`, `ref_audio`, ingredients), WPS density overflow, missing `CLEAN FOOTAGE ONLY` / `AUDIO: SFX ONLY` video prompt guardrails, and unconfigured `YOUTUBE_CHANNELS_JSON` channel aliases — returning RFC 6901 JSON Pointers, `fix_hint`, and `next_step`. |
| `./videogen plan <sb> [--provider=...] [--model=...] [--image-model=...] [--platform=...] [--max-paid-calls=<N>] [--stage-only] [--allow-placeholders] [--json]` | **Execution Planner** | Zero-side-effect preflight: runs `validate`, resolves the 5-level override chain (`CLI > Shot > Storyboard > .env > Default`), reports `estimated_paid_calls` vs. `--max-paid-calls`, checks required env vars and optional Python TTS packages read-only, and outputs exact 1-line `fix_command` (`pip install -r requirements/<engine>.txt`), CPU `fallback_suggestion`, and `next_step`. |
| `./videogen bridge [status]` | **Bridge Health** | Reports Render/Publish CDP bridges & isolation status (`status`), or auto-spawns the Render Chrome bridge (and WSL2 TCP proxy if applicable). |
| `./videogen explainer <transcript.txt \| "text"> [--scenes=scenes.json] [--out=storyboard.json]` | **Clause Storyboard Builder** | Segments a transcript into timed visual clauses, assigns visual strategies (`LITERAL`, `METAPHOR`, `TITLE_CARD`, `SPLIT_SCREEN`, `POSE_CHURN`), optionally loads JSON-only scene overrides (`--scenes`), and builds a static-cut storyboard JSON. |
| `./videogen character <sb> [--force] [--provider=<name>] [--image-model=<id>] [--max-paid-calls=<N>]` | **Character Assets** | Automates character creation on Google Flow's `/character` route from `storyboard.characters` (default `Nano Banana 3`; backward-compatible with `Nano Banana Pro`), enforcing `--max-paid-calls <N>` on billable providers. Skips exact-name matches unless `--force` is set. |
| `./videogen asset3d <spec.pipe \| "expr"> [--out=...] [--preview] [--view=quad] [--force]` | **3D Parametric Assets** | Compiles Forma-Pipe specs (`forma-3d` / `sculta-3d`) into watertight `.glb` meshes with optional preview PNG and MD5 cache (`assets/3d/_cache/`). |
| `./videogen previz <sb> [shots...] [--style=clay\|lit\|wireframe\|lookdev] [--fps=24] [--gpu\|--device=auto\|cuda\|optix\|cpu] [--denoise\|--no-denoise] [--still=<N>] [--frames=<start:end>] [--resume] [--force]` | **3D Base Reference & Lookdev** | Renders headless Blender 3D previz / lookdev videos (Cycles GPU + OIDN, PBR materials, studio environments, eased camera tracks, still/slice/resumable modes, backdrop composite & safe color grading) into `renders/<episode>/previz/`. |
| `./videogen render <sb> [shots...] [--provider=<name>] [--model=<id>] [--image-model=<id>] [--max-paid-calls=<N>] [--with-previz] [--720p] [--force] [--allow-partial]` | **Render Visuals** | Renders image/video shots through `engine/providers/` (default `google-flow` with `Nano Banana 3` / `Omni 1.2 Flash`, or `gemini` / `gateway` / `open-media` / `<provider>/<model>`, or `offline` to skip remote rendering), enforces pre-render capability checks and `--max-paid-calls <N>` budget cap (with single-submit safety on paid video POSTs), attaches `@Character` chips & local `video`/`image` references (`reference_video` / `ingredients[]`), and downloads verified media. Fails closed on shot errors by default (`--allow-partial` opts in to continue). Use `--with-previz` to run 3D Previz first. |
| `./videogen voice <sb> [shots...] [--force] [--write-back-durations]` | **Voiceover** | Synthesizes narration via `engine/tts_providers/` (`chatterbox`, `vieneu` CUDA/ONNX, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs` CDP, or `provider: "auto"`) with provider/model/backend-aware SHA-256 content-hash caching (`.voice_<shotId>.hash`), anti-doubling MD5 guards, structured `TTS_MISSING_DEP` diagnostics, and atomic writes. Writes measured timings to `audio/<ep>/clause_timings.json` without mutating the input storyboard unless `--write-back-durations` is passed. |
| `./videogen subs <sb>` | **Subtitles** | Generates Dual-Zone Cinema ASS or Shorts ASS (`libass`) subtitles plus matching `.srt` softsubs. |
| `./videogen assemble <sb> [--no-subs] [--allow-partial]` | **Compositor** | Unified storyboard assembly (`compositor.assembleStoryboard`): stitches video clips (single-pass Concat Filter), static cuts (`ffconcat`), or silent-cinema (`xfade` + Unicode/logo cards), mixes audio tracks (with optional 2-pass `audio_mix.normalize` loudness normalization & `LUFS / dBTP / LRA` telemetry), and burns optional hardsubs. Fails closed when required shot media is missing (`--allow-partial` skips missing shots). |
| `./videogen qc <video.mp4> [--storyboard=<path>] [--json]` | **Pre-Upload FFmpeg QC** | Zero-dependency post-render quality gate (`ffprobe` stream/duration checks + single-pass `blackdetect`, `freezedetect`, `silencedetect`). Mode-aware for silent-cinema (`tts: false`) and static-cuts/image-mode storyboards; runs automatically before live uploads unless `--skip-qc` is passed. |
| `./videogen refsheet <img1> <img2> [...img9] [--images=a.png,b.png,...] [--labels='Hero,Rival,...'] [--aspect=16:9\|9:16] [--out=<path>] [--json]` | **Multi-Reference Contact Sheet** | Composes 2 to 9 reference plates into a clean, text-free `1920x1080` (`16:9`) or `1080x1920` (`9:16`) contact sheet on neutral `#808080` gray using native FFmpeg `scale`/`pad`/`xstack` (0 npm deps) and emits a `--json` slot coordinate map + ready-to-paste `prompt_binding_snippet`. |
| `./videogen verify <video> [ts...]` | **Visual QA** | Extracts high-resolution keyframes at specified timestamps for visual verification. |
| `./videogen shorts <sb> [video]` | **Shorts Extraction** | Extracts 9:16 vertical highlight clips from a 16:9 master using cinematic blur framing and ASS hook/CTA overlays. Opt-in Downloads copy via `VIDEOGEN_SYNC_DOWNLOADS=1`. |
| `./videogen thumb <sb> [prompt] [--vertical] [--count=<N>] [--provider=<name>] [--model=<id>] [--image-model=<id>] [--max-paid-calls=<N>]` | **Thumbnails** | Generates 16:9 or 9:16 thumbnails via `engine/providers/` (default `google-flow` / `Nano Banana 3`), enforcing `--max-paid-calls <N>` on billable providers, and upscales to 1080p. Opt-in Downloads copy via `VIDEOGEN_SYNC_DOWNLOADS=1`. |
| `./videogen archive <sb> [--clean-all]` | **Archival** | Migrates the target episode's raw clips/images, audio, subtitles, storyboard backup, and final video to external paths (`DEST_ORIGINAL`, `DEST_FINAL`), cleaning only that episode's ephemeral files by default (preserving sibling episodes, `renders/.locks/`, and `output/ready_to_publish/`). Pass `--clean-all` for workspace-wide cleanup (still preserves `.gitkeep` and `renders/.locks/`). |
| `./videogen upload <sb> [--channel <id_or_alias>] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]` | **YouTube Studio** | Runs pre-upload FFmpeg QC (unless `--skip-qc`) and uploads/schedules master video via the isolated publish CDP context (fail-closed isolation preflight, deterministic metadata handling, pre-flight metadata screening, fail-closed channel ID verification, and configurable visibility/scheduling; defaults to `unlisted`, while `run`/`loop` default to `private`). Pass `--stage-only` to export `video.mp4`, `thumbnail.jpg`, and `metadata.json` to `output/ready_to_publish/<channel>/<storyboardId>/` without publishing. |
| `./videogen facebook <sb> [video] [--draft] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]` | **Facebook Reels** | Runs pre-upload FFmpeg QC (unless `--skip-qc`) and uploads/schedules 9:16 video to Meta Business Suite via the isolated publish CDP context (`--draft` saves for review; `--stage-only` exports a `ready_to_publish` bundle without publishing). |
| `./videogen tiktok <sb \| video.mp4> [thumb.jpg] ["caption"] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]` | **TikTok Studio** | Runs pre-upload FFmpeg QC (unless `--skip-qc`) and uploads/schedules 9:16 video to TikTok Studio via the isolated publish CDP context (`--stage-only` exports a `ready_to_publish` bundle without publishing). |
| `./videogen podcast-short <clip_spec.json> [--style=both\|clean\|motion] [--voice=original\|dub] [--out-dir=dir]` | **9:16 Clip & Motion Overlay** | Cuts a 1080×1920 clip using framing crops and renders a clean ASS variant and/or a HyperFrames motion-overlay variant driven purely by `spec.scenes`. |
| **`./videogen run <sb> [--provider=<name>] [--model=<id>] [--image-model=<id>] [--max-paid-calls=<N>] [--720p] [--draft] [--no-upload] [--stage-only] [--skip-qc] [--force] [--allow-partial] [--write-back-durations]`** | **Full Pipeline** | Executes the end-to-end pipeline under a per-storyboard atomic lockfile (`renders/.locks/`, also guarding `loop`, `render`, `voice`, and `assemble`), enforces `--max-paid-calls <N>` and pre-upload FFmpeg QC (opt-out `--skip-qc`), auto-creating `characters[]` when defined, skipping the render Chrome bridge when no render/TTS browser step is needed, enforcing publish CDP isolation when uploading (or exporting to `output/ready_to_publish/<channel>/<storyboardId>/` when `--stage-only` or storyboard `distribution.mode: "stage_only"` is active without an explicit `--platform`), skipping TTS in silent-cinema mode, applying bounded Flow pacing jitter (`FLOW_JITTER_MIN_MS`/`FLOW_JITTER_MAX_MS`) & fail-closed circuit breaker (`FLOW_CIRCUIT_BREAKER_THRESHOLD`), and failing closed on shot/TTS errors unless `--allow-partial` is passed. Copying outputs to `WIN_DOWNLOADS_DIR` is opt-in (`VIDEOGEN_SYNC_DOWNLOADS=1`). |
| **`./videogen loop [sbs...] [--provider=<name>] [--model=<id>] [--image-model=<id>] [--max-paid-calls=<N>] [--draft] [--no-upload] [--stage-only] [--skip-qc] [--720p] [--force] [--allow-partial] [--write-back-durations]`** | **Batch Loop** | Runs sequential batch production across specified storyboards or all `storyboards/*.json` with per-storyboard atomic lockfiles, shared `--max-paid-calls <N>` budget, pre-upload FFmpeg QC gate (`--skip-qc` opt-out), bounded random inter-episode jitter (`FLOW_JITTER_MIN_MS`/`FLOW_JITTER_MAX_MS`), fail-closed circuit-breaker and paid-budget halt propagation, and local staging via `--stage-only` or storyboard `distribution.mode: "stage_only"` (unless `--platform` is explicitly passed), keeping CDP auto-upload enabled otherwise. |

### 3D Base Reference, Commercial Lookdev, Forma Parametric Assets & Flow Media References (Opt-In)
For shots that need exact 3D camera blocking, commercial PBR lookdev, or custom geometry before Google Flow stylization, start from `examples/storyboards/template_3d_previz_16x9.json` or `examples/storyboards/template_3d_lookdev_16x9.json`:
- **Parametric 3D Props (`./videogen asset3d`):** Compiles Forma-Pipe specs into cached `.glb` meshes (`assets/3d/_cache/`) or inline inside `shot.previz.assets[]`.
- **Headless Blender Previz & Lookdev (`./videogen previz`):** Renders `clay`, `lit`, `wireframe`, or commercial `lookdev` (Cycles `OPTIX`/`CUDA` GPU with safe CPU fallback + `OPENIMAGEDENOISE`, declarative PBR `material` & per-part `part_materials`, `studio_light` RGBA shadow-catcher / `dark_lookdev` / `grid` environments, multi-segment eased camera tracks, `part_in`/`build_z` asset reveals, `--still`, `--frames`, `--resume`, strict `#RRGGBB` `backdrop_color` RGB compositing, and structured `grade` hooks) into `renders/<episode>/previz/`.
- **Flow Video/Image References (`./videogen render --with-previz`):** Attach local media via `"reference_video": "auto"` / path or typed `"ingredients[]"` (`video` / `image` / `character`), with automatic cache invalidation when local reference files change.
- **Opt-In 2-Pass Audio Loudness Normalization (`audio_mix.normalize`):** Enable `audio_mix.normalize` (`true` or `{ enabled, target_lufs, true_peak_dbtp, lra }`) in storyboard JSON to run atomic 2-pass FFmpeg `loudnorm` and log `LUFS / dBTP / LRA` telemetry during master assembly (`./videogen assemble`, `run`, and `loop`).

See [WORKFLOW.md §8.6](WORKFLOW.md#86-opt-in-3d-base-reference-engine--forma-parametric-assets-videogen-asset3d-videogen-previz) for full binary discovery, lookdev/track semantics, camera presets, primitives, CDP upload mechanics, and cache rules, and [WORKFLOW.md §8.7](WORKFLOW.md#87-opt-in-2-pass-audio-loudness-normalization-audio_mixnormalize) for 2-pass loudness normalization details.

### 9:16 Clip & Motion Overlay (`./videogen podcast-short`)
A parameter-driven compositor turning any source video into a vertical 9:16 clip. Copy `examples/storyboards/podcast_short_template.json` and replace every `YOUR_*` placeholder:
- **Framing:** `framing.segments` (`[{ start, end, crop: { w, h, x, y } }]`) or a single `framing.crop` (defaults to centered full-height 9:16 crop).
- **Audio:** `voice_mode: "original"` normalizes source audio; `voice_mode: "dub"` mixes a rendered voiceover (`master_dub_audio`) with optional source volume (`audio_mix.original_volume`).
- **Subtitles & Overlay Scenes:** `subtitles` positions highlighted ASS captions; `--style=motion` renders `scenes` via `npx hyperframes` supporting `comparison_bars`, `metric_counter`, `trend_line`, `pillar_cards`, `balance_scale`, `funnel`, `gauge`, `spectrum_slider`, `text_callout`, and `step_flow`. No overlay scenes are injected unless declared in `spec.scenes`.

---

## 📖 Storyboard Specification (SSOT)

Every production is declared in a private JSON storyboard inside `storyboards/` validated against [`examples/storyboards/schema_v2.json`](examples/storyboards/schema_v2.json) by `engine/storyboard_validator.js` (start from `examples/storyboards/hello_world_offline.json`, `examples/storyboards/universal_template.json`, or `examples/storyboards/template_short_9x16.json`; see [WORKFLOW.md §4](WORKFLOW.md#4-storyboard-specification-ssot) for the full field reference):

```json
{
  "project": {
    "id": "${PROJECT_SLUG}",
    "title": "${VIDEO_TITLE}",
    "series": "${SERIES_NAME}",
    "aspect_ratio": "16:9",
    "provider": "google-flow",
    "model": "google-flow/omni-1.2",
    "duration_per_clip": 10
  },
  "voice_profiles": {
    "Character_A": {
      "voice": "YOUR_VOICE_ID",
      "speed": 1.0,
      "stability": 40,
      "similarity": 80,
      "style": 15
    },
    "Narrator": {
      "voice": "YOUR_NARRATOR_VOICE_ID",
      "speed": 0.95,
      "stability": 85,
      "similarity": 85,
      "style": 0
    }
  },
  "shots": [
    {
      "id": "shot_01",
      "characters": ["Character_A"],
      "dialogue_tier": "A",
      "speaker": "Character_A",
      "dialogue": "${SHOT_01_SPOKEN_LINE}",
      "prompt": "Widescreen 16:9 eye-level medium tracking shot: [0.0s - 3.0s]: ${BEAT_1_ACTION}. [3.0s - 6.5s]: ${BEAT_2_ACTION}. [6.5s - 10.0s]: ${BEAT_3_ACTION}. AUDIO: SFX ONLY — ${AMBIENT_SFX}. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS."
    }
  ]
}
```

---

## 🧠 TypeSafe Jev & Axi Ecosystem Integration

1. **TypeSafe Jev System One AI (`engine/jev.js`):**
   - Pre-flight prompt policy risk evaluation (`noul`), fast Google Flow refusal detection (`choice`, 5–10s exit vs 240s timeout), 1080p upscale queue error classification (`classify`, ~70ms fallback to 720p), and pre-upload title/description validation.
2. **Quota Preflight Telemetry (`quota-axi`):**
   - Checked in `./videogen doctor` and before ElevenLabs synthesis in `./videogen voice`; non-blocking fallback when CLI keys are unconfigured.
3. **Visual Diagnostic Telemetry (`chrome-devtools-axi`):**
   - Multi-platform uploaders capture diagnostic screenshots on unexpected dialogs (`captureDiagnosticScreenshot`), supporting isolated sessions via `CHROME_DEVTOOLS_AXI_SESSION`.

---

## 🎬 Generic Prompt & Script Playbooks

Included under `skills/` (100% channel-agnostic):
- [`skills/agent-onboarding.md`](skills/agent-onboarding.md): Compact agent onboarding playbook — JSON discovery (`doctor --json`, `providers --json`), 1-turn hardware- and language-aware stack interview, 6-Step Golden Loop, and Common Errors -> Exact Fix table.
- [`skills/film-director.md`](skills/film-director.md): Multi-shot showrunner workflow — beat breakdown, multi-location spatial escalation, 5s `--720p` pre-flight test pass, and `N -> N+1` shot-to-shot continuity audit.
- [`skills/action-anime-director.md`](skills/action-anime-director.md): Clean-room 2D/3D action-anime fight directing — simultaneous action/reaction choreography, 3-beat flurry + per-fighter color trails, 4-beat impact weight, Rule of Three tactical payoff, active anime camera rigs, tiered impact frames, and sound-led SFX taxonomy.
- [`skills/visual-assets-refsheet.md`](skills/visual-assets-refsheet.md): Character identity sheets (`#808080`), empty location plates, prop specs, `./videogen refsheet` multi-reference contact sheets, descriptive visual-identity profiling, and cross-shot wardrobe/prop carryover.
- [`skills/omni-video-prompts.md`](skills/omni-video-prompts.md): Google Omni 1.2 Flash multi-beat Timeline Prompting (`gemini` / `gateway` / `google-flow`), `./videogen refsheet` coordinate binding, single-first-frame & manga reading-order prompting, valid `schema_v2.json` example, Zero Physical Descriptors rule, and Pure SFX / Clean Footage guardrails.
- [`skills/faceless-script-writer.md`](skills/faceless-script-writer.md): Retention-engineered script templates across educational explainers, documentaries, and mystery/crime formats.

---

## 📂 Directory Layout

```
VideoGen/
├── videogen                  # Unified Central Executable CLI
├── engine/                   # Modular Core Backend (Zero Hardcoded Channel Data)
│   ├── config.js             # Cross-platform paths, quoted .env parsing, TTS Python resolution, channel routing & sanitization
│   ├── capabilities.js       # Hardware/Python/3D probes & 6-domain provider catalog builder
│   ├── init.js               # Non-interactive project & canonical v2 storyboard scaffolding
│   ├── plan.js               # Zero-side-effect execution planner & dependency preflight
│   ├── lifecycle.js          # Subprocess/CDP signal lifecycle, atomic storyboard lockfiles, bounded timeouts, atomic I/O & streaming SHA-256/MD5
│   ├── storyboard_validator.js # Zero-dependency runtime validator & JSON-Pointer linter matching schema_v2.json
│   ├── cdp.js                # WebSocket & HTTP Chrome DevTools client, render/publish isolation preflight & screenshot helpers
│   ├── bridge.js             # Render/publish Chrome CDP & WSL2 proxy health verification
│   ├── cdp_proxy.js          # Loopback/WSL-restricted TCP forwarder (9223 -> 9222)
│   ├── providers/            # Zero-dep Unified Provider Registry (`catalog`, `helpers`, `index`, `google_flow`, `gateway`, `gemini`, `open_media`)
│   ├── flow.js               # Google Flow automation (generic model selector, chips, media upload, downloads)
│   ├── previz.js             # Headless Blender 3D Base Reference & Lookdev orchestrator & MD5 cache
│   ├── blender_templates/    # Headless Blender 4.x Python previz scene/camera renderer
│   ├── forma.js              # Forma 3D (forma-3d / sculta-3d) parametric .glb asset compiler & cache
│   ├── explainer.js          # Semantic visual clause segmenter & multi-cut pacing engine
│   ├── tts.js                # Multi-engine TTS coordinator facade delegating to engine/tts_providers/
│   ├── tts_providers/        # Modular TTS Provider Registry (`index`, `helpers`, `vieneu`, `chatterbox`, `omnivoice`, `qwen3_tts`, `kokoro`, `f5`, `elevenlabs`, `planned`)
│   ├── vieneu_engine.py      # Local VieNeu-TTS v3 Turbo engine (48 kHz CUDA/ONNX)
│   ├── f5_engine.py          # Local F5-TTS zero-shot voice cloning engine
│   ├── voice_profiles.example.json # Runtime stock fallback profile map for VieNeu-TTS
│   ├── thumbnail.js          # 16:9 / 9:16 thumbnail generator via engine/providers/ & 1080p scaler
│   ├── subtitles.js          # Dual-Zone ASS, Shorts ASS (libass) & SRT subtitle generator
│   ├── compositor.js         # FFmpeg Concat Filter, static-cut `ffconcat`, silent-cinema & mixing
│   ├── qc.js                 # Deterministic FFmpeg post-render QC gate (`./videogen qc`, mode-aware)
│   ├── refsheet.js           # 0-dep FFmpeg multi-reference contact sheet builder (`./videogen refsheet`)
│   ├── shorts.js             # Vertical 9:16 Shorts highlight extractor (cinematic blur canvas)
│   ├── podcast_clipper.js    # Parameter-driven 9:16 clip compositor (clean + HyperFrames motion)
│   ├── podcast_hyperframes/  # HyperFrames page template & generic overlay components
│   ├── archive.js            # External drive archival & local temp cleanup
│   ├── doctor.js             # System diagnostics, quota preflight & Zero-Leak audit
│   ├── jev.js                # TypeSafe Jev System One AI wrapper
│   ├── pipeline_loop.js      # Continuous sequential batch production runner
│   ├── stage.js              # Ready-to-publish local staging exporter (`--stage-only`)
│   ├── youtube.js            # YouTube Studio upload wrapper
│   ├── youtube_uploader.js   # CDP script for YouTube Studio (fail-closed channel lock)
│   ├── facebook.js           # Facebook Reels upload wrapper
│   ├── facebook_uploader.js  # CDP script for Meta Business Suite (Facebook Reels)
│   └── tiktok_uploader.js    # CDP script for TikTok Studio upload & scheduling
├── requirements.txt          # Opt-in Python TTS dependency index (zero unconditional installs)
├── requirements/             # Per-engine opt-in Python TTS requirements (vieneu, vieneu-onnx, f5-tts, chatterbox, omnivoice, qwen3-tts, kokoro)
├── tests/                    # Automated Unit & Synthetic FFmpeg Integration Tests (`npm test`)
├── examples/                 # Public Placeholder-Only Templates (Tracked in Git)
│   ├── channel_preset.example.json     # Generic multi-platform channel preset template
│   ├── pronunciation_dict.example.json # Generic phonetic pronunciation map
│   ├── voice_profiles.example.json     # Generic voice profile placeholder schema
│   └── storyboards/
│       ├── schema_v2.json              # Canonical JSON Schema (Draft 2020-12) for v2 storyboards
│       ├── hello_world_offline.json    # Runnable 2-shot offline quickstart storyboard (zero API/Chrome)
│       ├── template_en_chatterbox.json # English starter storyboard for Chatterbox-Turbo GPU TTS
│       ├── template_vi_vieneu.json     # Vietnamese starter storyboard for VieNeu-TTS v3 Turbo (CUDA/ONNX)
│       ├── template_multilingual_omnivoice.json # Multilingual 600+ languages OmniVoice starter storyboard
│       ├── template_anime_fight_16x9.json # Original 16:9 action-anime multi-shot fight storyboard template
│       ├── universal_template.json     # Universal 6D declarative storyboard template
│       ├── template_short_9x16.json    # Neutral 9:16 vertical short storyboard template
│       ├── template_3d_previz_16x9.json # Neutral 16:9 Forma + Blender 3D Previz -> Flow reference template
│       ├── template_3d_lookdev_16x9.json # Neutral 16:9 Cycles GPU/OIDN Lookdev, PBR, camera tracks & loudnorm template
│       └── podcast_short_template.json # Placeholder clip spec for ./videogen podcast-short
├── skills/                   # Universal Agent Onboarding, Directing, Refsheet & Scriptwriting Guides
│   ├── agent-onboarding.md
│   ├── film-director.md
│   ├── action-anime-director.md
│   ├── visual-assets-refsheet.md
│   ├── omni-video-prompts.md
│   └── faceless-script-writer.md
├── storyboards/              # [Gitignored] User's private storyboards & scripts
├── assets/                   # [Gitignored] User's private voices, BGM, SFX, branding & profiles
├── renders/                  # [Gitignored] Temporary raw clips & frames
├── audio/                    # [Gitignored] Temporary synthesized audio
└── output/                   # [Gitignored] Temporary rendered master videos
```

---

## 🧪 Automated Testing

Run the full offline unit and synthetic FFmpeg integration test suite:

```bash
npm test
```

*Test Suites Included:*
- `tests/test_axi_helpers.js` — CDP diagnostic screenshot helper and `quota-axi` preflight.
- `tests/test_facebook_uploader.js` — Caption building, storyboard metadata extraction, and Meta Business Suite CDP helpers.
- `tests/test_tiktok_uploader.js` — TikTok Studio exports, option validation, modal clearance, and fail-closed post-submit modal handling.
- `tests/test_pipeline_loop.js` — Storyboard discovery/resolution, end-to-end FFmpeg assembly, fail-closed & TikTok `--platform=all` accounting, and Anti-Video-Doubling MD5 assertions.
- `tests/test_headless_orchestration.js` — Provider-neutral helpers extraction & registry decoupling, selective CDP bridge tabs, headless `gateway` + local TTS orchestration, fail-closed defaults & `--allow-partial` CLI behavior, identifier sanitization, and unified `assembleStoryboard()` image/motion/silent-cinema routing.
- `tests/test_security_and_pacing_fixes.js` — CDP proxy ACLs, Zero-Leak hook/doctor checks, command injection hygiene, multi-image clause pacing, single-pass FFmpeg composition, CDP connection pooling, VieNeu watermark defaults, and YouTube prechecks handling.
- `tests/test_youtube_uploader_fixes.js` — YouTube upload-completion detection, checks gate before Save/Schedule, fixed-position confirmation dialogs, balanced noisy-stdout JSON extraction, and staged-copy cleanup.
- `tests/test_clip_motion_and_flow_helpers.js` — Generic HyperFrames overlay components, 9:16 framing/subtitles, Flow error/credit helpers, and upload path staging.
- `tests/test_ingredients_and_cinema_mode.js` — Exact `@Character` ingredient matching, Flow `/character` route config, `ffprobe` validation, and silent-cinema assembly.
- `tests/test_title_card_logo.js` — RGBA PNG logo probing, translucent scrim overlays, and fallback handling in silent-cinema title cards.
- `tests/test_flow_media_ingredients.js` — Typed Flow `ingredients[]`, `reference_video: "auto"`, cache hash invalidation, bilingual tab matching, and mocked CDP media upload state machine.
- `tests/test_flow_new_ui_fixes.js` — Google Flow new-UI DOM fixes: agent-first UI exit and in-editor `<flow-agent-mode-switch>` toggle/settle (`disableNewAgentExperience`, `ensureAgentModeOff`, `ensureFlowProjectEditorReady`), hidden home-page settings trigger & project creation, Material icon ligature stripping in ingredient tabs, `Thư viện` / `Library` sidebar matching, `ingredients` flow-mode auto-defaulting, upload-consent fail-closed guard, tooltip-safe overlay filtering & `1:1` ratio tokens, `<flow-credit-banner>` detection, `getFlowCredits` account-panel parsing, image-mode `x1` output lock, original-size (`=s0`) image fetch with fallback, and verified 1080p download detection.
- `tests/test_previz_and_forma.js` — Forma 3D parametric `.glb`/`.png` compilation & MD5 caching, Blender previz/lookdev config, GPU/OIDN, eased camera tracks, still/slice/resume, RGB backdrop & color-grade validation, and `doctor.js` optional 3D capability checks.
- `tests/test_audio_loudness.js` — Opt-in 2-pass FFmpeg `loudnorm` config clamping, stderr JSON parsing, filter argument builders, and synthetic E2E loudness normalization verification.
- `tests/test_provider_registry_and_models.js` — Unified Provider Registry 5-level override chain, `<provider>/<model>` & alias catalog resolution, cache-hash invalidation, capability fail-fast guards, generic Flow DOM selector tests, streaming MD5 & trailing delay checks, and local HTTP mock tests for `gateway` (`image`, `video`, `llm` text+vision, bounded retries & deadline clamping, DNS-rebinding SSRF & vision path/size guards, symlink-safe atomic writes, and API key redaction).
- `tests/test_audit_remediation.js` — Synthetic regression suite covering batch publication failure propagation, CDP proxy/origin/path security, cross-platform & WSL2 guest IPv4 route selection, and pipeline hardening (A01–A16).
- `tests/test_zero_leak_and_explainer_security.js` — JSON-only `explainer.js` scene loading (RCE rejection), repo-relative `explainer.js` audio paths & containment, neutral default placeholders, Zero-Leak guard parity across `engine/doctor.js` and `.githooks/pre-commit` (Node & POSIX paths), `doctor.js` host/user/secret redaction, binary-file safety, regex escaping, and redacted Meta test IDs.
- `tests/test_storyboard_schema_and_onboarding.js` — `schema_v2.json` & runtime `storyboard_validator.js` checks across all `examples/storyboards/*.json`, `.env` quote stripping (`parseEnvLine`), SSOT `shots[].dialogue` & `voice_profiles.*.voice` sync, path traversal rejection, unknown CLI flag rejection, English CLI/doctor output, `promo/` binary cleanup verification, and offline E2E assembly of `examples/storyboards/hello_world_offline.json`.
- `tests/test_lifecycle_and_cache.js` — Centralized signal/timeout lifecycle (`engine/lifecycle.js`), expanded render & TTS content-hash caching with required sidecar `.hash` validation, atomic writes, non-mutating `clause_timings.json` timings, streaming master SHA-256, and opt-in `VIDEOGEN_SYNC_DOWNLOADS`.
- `tests/test_anti_ban_and_lockfile.js` — Isolated render/publish CDP context config, fail-closed `doctor` and uploader isolation preflight, native/WSL2 bridge port resolution, per-storyboard atomic lockfiles & stale reclaim, `.env.example` parsing validation, and CDP profile/path Zero-Leak checks.
- `tests/test_pacing_circuit_breaker_and_staging.js` — Bounded Flow pacing jitter, fail-closed circuit breaker (CAPTCHA, human verification, rate-limit/429, visible `flow-credit-banner`, consecutive policy refusals & success reset), `--stage-only` ready-to-publish export & path-traversal/secret-scrubbing guards, and `.env.example` / `doctor` / pre-commit coverage.
- `tests/test_archive_and_hotfixes.js` — Episode-scoped archival & safe default cleanup vs `--clean-all`, PowerShell bridge host/IP validation & quoting, MD5 deduplication on `--force` / cache-invalidated re-renders, and ElevenLabs history text normalization.
- `tests/test_subtitles_and_reliability.js` — Subtitle window clamping & ASS/SRT parity, configurable `bgm_start_sec` & ASS path escaping, episode-scoped `verifyRenderedShots`, atomic `publication_manifest.json` locking & case-insensitive quota/429 detection, fail-closed upload schedules, YouTube thumbnail staging, bounded CDP connect/retention, lazy `config.js` detection, `winPathCache` invalidation, Python TTS timeouts/device logging, and Shorts/HyperFrames escaping.
- `tests/test_gemini_provider.js` — Offline loopback HTTP mock E2E suite for headless `engine/providers/gemini.js`: Interactions + resumable Files API (`gemini-omni-1.2-flash` T2V/first-frame/first+last-frame/R2V/prompt-based extension/edit, `strip_audio` FFmpeg pre-process, `PROCESSING -> ACTIVE` polling & `DELETE` cleanup, natural-language media binding without deprecated tags, regional empty-output fail-closed `GEMINI_REGIONAL_OR_EMPTY_OUTPUT`), `gemini-nano-banana-3` `v1`/`v1beta` opt-in & `max_output_tokens` omission, `gemini-helium`/`gemini-4-neon`/`gemini-4-carbon` text & vision, `429`/`503` retry/backoff, `x-goog-api-key` header-only & redaction, SSRF guards, and zero Chrome CDP calls.
- `tests/test_agent_onboarding_and_preflight.js` — Agent-native onboarding & zero-side-effect preflight suite covering `doctor --json` (Zero-Leak masking, hardware/checks/next_step), `providers --json` (all 6 domains, headless-first ordering), `init` (CLI flags, `--channel-preset`, `.env` non-overwrite, path-traversal/overwrite guards, canonical v2 validation), `validate --json` (JSON Pointer errors/warnings for placeholders, missing local assets, WPS overflow, missing video prompt guardrails, unconfigured channel aliases), `plan --json` (5-level overrides, read-only Python/env checks, `requirements/<engine>.txt` fix commands & CPU fallbacks), and `config.resolveTtsPython` precedence.
- `tests/test_tts_provider_registry.js` — Modular TTS Provider Registry (`engine/tts_providers/`), `provider: "auto"` routing, `Chatterbox-Turbo` & `VieNeu-TTS` CUDA/ONNX adapters, structured `TTS_MISSING_DEP` errors, provider/model/backend-aware SHA-256 cache keys, silent-cinema `provider: "none"` parity, unified `voice_profiles.example.json`, and clean starter storyboard templates.
- `tests/test_tts_multilingual_and_cpu.js` — PR-3 headless `OmniVoice` (600+ languages zero-shot & Voice Design), `Qwen3-TTS` (CustomVoice / VoiceDesign / Base checkpoints), and `Kokoro-82M` (0-VRAM CPU fallback replacing the legacy `kokoro -> f5-tts` redirect) adapters, Python CLI/mock execution, cache-key differentiation, `provider: "auto"` CPU & multilingual routing, and `template_multilingual_omnivoice.json` validation.
- `tests/test_qc_and_paid_safety.js` — Pre-upload FFmpeg QC gate (`engine/qc.js` with synthetic FFmpeg black/freeze/silence/silent-cinema/static-cuts clips, `./videogen qc --json`, automatic upload hooks & `--skip-qc`), hard `--max-paid-calls` / `VIDEOGEN_MAX_PAID_CALLS` budget enforcement (including shared thumbnail & loop budgets and `./videogen plan --json` estimates), and disabled blind multi-retries (`maxRetries: 0`) on paid video-generation POST submissions in `gateway.js` and `gemini.js`.
- `tests/test_open_media_provider.js` — Keyless open-media stock provider (`engine/providers/open_media.js`): strict fail-closed PD/CC0/CC-BY license classifier, NASA / Wikimedia Commons / Internet Archive search & pinned-ID resolvers, SSRF & redirect guards, FFmpeg video/image codec normalization, attribution sidecars & stale-sidecar cleanup, `--stage-only` metadata propagation, and `providers`/`init`/`plan`/`validate` integration.
- `tests/test_packaging_and_release_config.js` — Launch packaging & release automation guardrails: `package.json` metadata/bin/allowlist/0-deps & behavioral `prepublishOnly` gating, `npm pack --dry-run --json` tarball allowlist & private-file exclusion verification, `.github/workflows/publish-npm.yml` parsed OIDC Trusted Publishing & executable step verification, and `.github/ISSUE_TEMPLATE/new-provider-adapter.yml` schema checks.
- `tests/test_pr7_ux_polish_and_npx_cwd.js` — Subtitles `voice_delay_sec` / `subtitles.*` style parity, `distribution.mode: "stage_only"` handling in `run`/`loop`, `init` `auto` TTS defaults, `--max-paid-calls` on `thumb`/`character`, template & `podcast-short` validation, standalone `npx` CWD workspace decoupling & non-git/external-git `doctor` security modes, and parallel discovery probes.
- `tests/test_refsheet_and_director_skills.js` — 0-dependency FFmpeg multi-reference contact sheet builder (`engine/refsheet.js` & `./videogen refsheet` across 2–9 images, `16:9`/`9:16`, `--images`, `--labels`, `--out`, `--json`, `ffprobe` dimension verification, and fail-closed error handling), strict `template_anime_fight_16x9.json` validation, clean-room director/anime skills & `AGENTS.md` §0 token budget checks, and `npm pack --dry-run` allowlist coverage.

---

## 🛡️ Responsible Use & Provider Architecture

VideoGenEngine is designed around a **provider-agnostic architecture** that prioritizes official APIs and local open-weight runtimes for production workloads:

- **Recommended Primary Adapters:** Use the official pure-headless Gemini API adapter (`gemini` via `GEMINI_API_KEY` — supporting `gemini-omni-1.2-flash`, `gemini-nano-banana-3` / `2.1` / `3.1-flash-lite-image`, and `gemini-helium` / `gemini-4-neon` / `gemini-4-carbon`; note that uploading videos for Gemini Omni edits, extensions, or references is regionally restricted in the EEA, Switzerland, the UK, and some US states and fails closed with `GEMINI_REGIONAL_OR_EMPTY_OUTPUT`), the official OpenAI-compatible HTTP API adapter (`gateway` via LiteLLM, Vercel AI Gateway, OpenRouter, or self-hosted/local endpoints), custom `registerProvider()` / `registerTtsProvider()` integrations, and 100% local open-weight tools (**Chatterbox-Turbo**, **VieNeu-TTS**, **OmniVoice**, **Qwen3-TTS**, **Kokoro-82M**, **F5-TTS**, **Blender**, **Forma**, and **FFmpeg**) for reliable, reproducible, and compliant production pipelines.
- **Optional Browser-Automation Adapters (No Private-API Reverse Engineering in Core Runtime):** Optional Chrome DevTools Protocol (CDP) adapters (such as `google-flow`, `elevenlabs`, and studio uploaders) are provided strictly for user-owned local workflows. VideoGenEngine deliberately keeps private-API reverse-engineering tools (such as `reverse-api-engineer`) out of the core runtime and never harvests cookies or HAR archives. Users who enable CDP adapters are responsible for ensuring their usage complies with each third-party service's Terms of Service, rate limits, and platform policies.
- **Synthetic Media Disclosure:** Creators publishing generated outputs are recommended to enable platform AI and synthetic-media disclosures (e.g., YouTube altered or synthetic content labels) in accordance with each platform's policies.

---

## 🤝 Contributing & License

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for development setup, Zero-Leak preflight rules, and pull request guidelines.
See [`WORKFLOW.md`](WORKFLOW.md) for the complete technical pipeline reference.

Distributed under the **Apache License 2.0**. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) for details.

<p align="center">
  <img src="https://raw.githubusercontent.com/ziafu000/VideoGenEngine/main/promo/hero_banner.webp" alt="VideoGenEngine — Storyboard to Cinema · Pure Headless" width="100%" />
</p>

# 🎬 VideoGenEngine

> **0-dependency pure-headless video backend built for AI coding agents — even a compact local 35B model can direct, voice, QC-check, and render 1080p MP4s with zero guesswork.**
>
> Declarative **Storyboard-as-Code** (`schema_v2.json`) + pluggable visual/LLM/TTS/3D adapters + deterministic FFmpeg compositing, `libass` ASS captions, and pre-upload QC — keeping 100% of channel identities, storyboards, voice assets, and credentials isolated in your private workspace.

[![npm](https://img.shields.io/npm/v/videogen-engine?color=cb3837&logo=npm)](https://www.npmjs.com/package/videogen-engine)
[![Zero Deps](https://img.shields.io/badge/deps-0-brightgreen)](package.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

🧭 **[Product Vision](VISION.md)** — compass, invariants, and non-goals &bull; 🤖 **[Agent Onboarding](skills/agent-onboarding.md)** &bull; 📘 **[Workflow Reference](WORKFLOW.md)** &bull; 🤝 **[Contributing](CONTRIBUTING.md)**

---

## 🎬 Why VideoGenEngine? — Declarative Headless Video Orchestration

<div align="center">
  <video src="https://github.com/user-attachments/assets/5e32ded1-0eff-4d76-964b-97b15659e193" controls width="100%"></video>
  <br>
  🎬 <strong>40s Agent-Native Meta-Demo</strong> — 100% real CLI outputs, headless Blender 3D, keyless NASA open-media, local Kokoro-82M TTS, and FFmpeg QC gate at <strong><code>$0</code> API cost</strong> (Apache-2.0) &bull; <a href="https://github.com/user-attachments/assets/5e32ded1-0eff-4d76-964b-97b15659e193">Direct Stream</a>
</div>

### 💡 Systems Architecture vs. Ad-Hoc Media Pipelines

| Systems Dimension | Ad-Hoc Scripts & Manual NLE | VideoGenEngine Core Backend |
| :--- | :--- | :--- |
| **Declarative Schema** | Imperative glue scripts, hardcoded paths, and format-specific pipelines | Single JSON storyboard (`schema_v2.json`) across 6 orthogonal parameter dimensions with strict workspace isolation |
| **Provider Portability** | Locked to one vendor SDK or brittle manual exports | Unified provider & TTS registries (`CLI > Shot > Storyboard > .env > Default`) spanning official headless APIs, keyless stock, local engines, and optional CDP |
| **Visual & 3D Consistency** | Prompt guesswork and character drift across shots | Headless Blender 3D previz/lookdev, Forma `.glb` parametric assets, multi-reference contact sheets, and `@Character` ingredient chips |
| **Compositing & Audio** | Unsynced dialogue, `-c copy` timebase freezes, and manual captioning | Single-pass FFmpeg Concat Filter, 3-bus audio mix + 2-pass `loudnorm`, `libass` ASS/SRT captions, HyperFrames overlays, and MD5 deduplication |
| **Agent-Ready Operations** | Fragile shell hacks and repetitive dashboard uploads | Zero-side-effect `doctor`/`providers`/`validate`/`plan --json`, content-hash caching, FFmpeg QC gate, `--stage-only`, and multi-platform batch scheduling |

---

## ⚡ 10-Second Quickstart (Zero API Keys)

Install globally (0 npm runtime dependencies — requires only Node.js `>=20` and `ffmpeg`/`ffprobe`):

```bash
npm install -g videogen-engine
```

Create an isolated private workspace and inspect your machine:

```bash
mkdir my-video-workspace && cd my-video-workspace
videogen doctor --json
videogen providers --json
videogen skills                 # List bundled playbooks
videogen skills --json          # Names, descriptions and absolute paths
videogen skills agent-onboarding # Print a playbook from any directory
```

Mutable workspace files (`storyboards/`, `renders/`, `audio/`, `output/`, `assets/`, `.env`) resolve relative to your current directory (`process.cwd()`), while shipped read-only templates (`examples/`, `.env.example`) resolve automatically from the installed package.

### 🤖 Use with Any AI Coding Agent (1-Prompt Setup)

Works with **Claude Code, Codex, Cursor, Windsurf, OpenCode, Antigravity, or any terminal coding agent**. Open your agent inside `my-video-workspace` and paste:

```text
Run `videogen doctor --json` and `videogen providers --json` in this workspace to inspect available hardware and providers. Ask me briefly about my hardware, language, topic, and budget ($0 keyless open-media / local TTS vs. cloud API). Then scaffold a project with `videogen init`, validate it with `videogen validate <storyboard> --json`, inspect cost with `videogen plan <storyboard> --max-paid-calls <N> --json`, and produce a locally staged, QC-verified video using `videogen run <storyboard> --stage-only` and `videogen qc <video> --storyboard <storyboard> --json`.
```

---

## 🧱 Core Backend vs. User Channel Workspace (Strict Isolation Boundary)

VideoGenEngine enforces a **100% hard boundary** between the open-source core backend and your private channel workspaces:

| Layer | Location | Tracked in Git? | Contains |
| :--- | :--- | :--- | :--- |
| **Open-Source Core Backend** | `videogen`, `engine/`, `examples/`, `skills/`, `tests/`, docs | **Yes (Public)** | Parameter-driven runtime, provider/TTS registries, FFmpeg/HyperFrames compositors, placeholder templates, generic playbooks, and offline tests. Zero channel IDs, personas, or proprietary styles. |
| **User Channel Workspace** | `storyboards/`, `assets/`, `.env`, external channel folders | **No (Gitignored)** | Private storyboards, channel IDs/aliases (`.env`), voice reference WAVs (`assets/voices/`), `assets/voice_profiles.json`, `assets/pronunciation_dict.json`, BGM/SFX, logos, and channel presets. |
| **Ephemeral Build Artifacts** | `renders/`, `audio/`, `output/` | **No (Gitignored)** | Raw generated clips/stills, synthesized voice tracks, and rendered master MP4s. |

* **Automated Zero-Leak Guards:** Both `.githooks/pre-commit` and `./videogen doctor` block commits or leaks of `.env*` secrets, private workspace directories, API keys/tokens, OAuth/cookie credentials, local home paths, private CDP profile paths, and custom `ZERO_LEAK_BLOCKLIST` entries (see [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`VISION.md`](VISION.md)).

---

## 🛠️ Key Capabilities & Supported Engines

VideoGenEngine orchestrates pluggable media, voice, 3D, compositing, and publishing domains from declarative JSON storyboards (`geometry`, `timeline`, `voice`, `visuals`, `subtitles`, `audio_mix`):

| Domain | Built-In Engines & Adapters | Highlights |
| :--- | :--- | :--- |
| **Visual & LLM (`engine/providers/`)** | `gemini` (Gemini Interactions+Files API: `gemini-omni-1.2-flash`, `gemini-nano-banana-3`, `gemini-helium`/`4-neon`/`4-carbon`), `gateway` (OpenAI-compatible HTTP: LiteLLM, Vercel AI Gateway, OpenRouter, local loopback), `comfyui` (local API workflow templates, no paid calls), `open-media` ($0 keyless PD/CC0/CC-BY stock: NASA, Wikimedia Commons, Internet Archive), `google-flow` (optional CDP: Omni 1.2 Flash, Nano Banana 3, Veo 3.1), `offline`, custom `registerProvider()` | 5-level override chain (`CLI > Shot > Storyboard > .env > Default`), content-hash caching, automatic attribution sidecars for `open-media`, and zero-dep Node `fetch` |
| **Local & Cloud TTS (`engine/tts_providers/`)** | `chatterbox` (MIT, EN GPU + 5s zero-shot + `[laugh]`/`[chuckle]` tags), `vieneu` (Apache-2.0, 48 kHz VI/EN CUDA or torch-free CPU ONNX), `omnivoice` (Apache-2.0, 600+ languages + Voice Design), `qwen3-tts` (Apache-2.0, CustomVoice / VoiceDesign / Base), `kokoro` (Apache-2.0, 82M 0-VRAM CPU fallback), `f5-tts` (MIT, zero-shot voice cloning + EQ), optional `elevenlabs` (CDP), `auto`, `none` | `provider: "auto"` routes by language & hardware (EN GPU → `chatterbox`, EN CPU → `kokoro`, VI → `vieneu`, multilingual → `omnivoice`); structured `TTS_MISSING_DEP` errors and MD5 anti-doubling guards |
| **3D Previz & Parametric Assets** | Headless Blender 4.2+ (`./videogen previz`) & Forma 3D (`./videogen asset3d`) | Cycles GPU/OIDN `clay`/`lit`/`wireframe`/`lookdev` renders, fast CPU-only `--check --json` pre-render geometry QA (framing, ground contact, AABB overlap, camera jumps), declarative PBR materials, eased camera tracks, and cached watertight `.glb` meshes |
| **Reference Video Analyzer** | `./videogen analyze` (`engine/analyzer.js`) | 0-dep FFprobe/FFmpeg reference video analysis -> shot boundaries, keyframes, tiled `contact_sheet.jpg`, audio pacing summary, and valid `schema_v2.json` skeleton storyboard |
| **Multi-Reference Sheets** | `./videogen refsheet` (`engine/refsheet.js`) | 0-dep FFmpeg contact sheets (2–9 plates -> `16:9` or `9:16` on `#808080` gray) with JSON slot coordinates and `prompt_binding_snippet` |
| **Compositing, Subtitles & Overlays** | FFmpeg Concat Filter, `ffconcat`, `libass` ASS + SRT, HyperFrames | Anti-freeze single-pass video stitching, static image-cut explainers, silent-cinema `xfade` + Unicode/logo cards, Dual-Zone / Shorts ASS captions, 9:16 motion overlays, 3-bus audio mix, and opt-in 2-pass `loudnorm` |
| **QC, Budget & Publishing** | `./videogen qc`, `--max-paid-calls <N>`, `--stage-only`, isolated CDP uploaders (YouTube, Facebook Reels, TikTok), `./videogen archive` | Mode-aware FFmpeg black/freeze/silence gate (auto-run before uploads), single-submit paid video safety, fail-closed channel locks, and local ready-to-publish staging |

* **TypeSafe Jev & Axi Ecosystem:** Optional `engine/jev.js` (`TYPESAFE_API_KEY`) evaluates pre-flight prompt risk, detects Flow policy refusals in 5–10s, and classifies 1080p upscale errors (~70ms fallback to 720p); optional `quota-axi` and `chrome-devtools-axi` provide quota preflight and diagnostic screenshots (see [WORKFLOW.md §1.4](WORKFLOW.md#14-system-one-ai-decider-typesafe-jev)).

---

### Local ComfyUI

Use an already running ComfyUI server and export your own workflow **in API format**. In the JSON graph, put the string `"{{prompt}}"` in the node input that receives the shot prompt (it may also be embedded within a text input). Numeric inputs can use the exact string `"{{seed}}"` (an explicit shot `seed` or a deterministic default) and `"{{duration_sec}}"`; optional strings `"{{ratio}}"` and `"{{resolution}}"` use storyboard settings. Other workflow values and model configuration remain unchanged.

Set `COMFYUI_URL` (default `http://127.0.0.1:8188`) and either `COMFYUI_WORKFLOW` in your environment or `visuals.comfyui_workflow` (or `comfyui_workflow` on an individual shot). Storyboard paths are relative to the storyboard or workspace and must remain inside one of those directories. Use a separate shot-level path for image/video graphs if needed.

```json
{
  "visuals": {
    "provider": "comfyui",
    "mode": "image",
    "comfyui_workflow": "workflows/image-api.json"
  }
}
```

This example selects image mode; use a video workflow for video shots. Media inputs, model-specific dimensions and other node settings are controlled by the workflow; storyboard conditioning fields and `strip_audio` are not supported by this adapter yet. Your graph must save a single PNG for image shots or MP4 for video shots; use `comfyui_output_node` on the shot/visuals if more than one node saves matching media. Models, custom nodes and workflow setup are managed by your local ComfyUI instance. The adapter uses only loopback HTTP(S), forbids redirects, verifies downloaded output before writing, submits each prompt just once (no blind retries), and includes the prepared workflow graph in the render cache key. No API key or Chrome CDP is needed. ComfyUI still uses your own hardware, and a graph that invokes external paid nodes is outside VideoGenEngine's paid-call counter.

Check setup with `videogen providers --json` and `videogen plan <storyboard> --stage-only --max-paid-calls 0 --json`, then `videogen render <storyboard> --max-paid-calls 0`. A configurable overall deadline (`COMFYUI_TIMEOUT_MS`, default 600000) and media size limit (`COMFYUI_MAX_MEDIA_BYTES`, default 262144000) apply.

## 🛠️ Full Local Setup & Optional Engines (Windows, macOS, Linux & WSL2)

> 💡 **100% Pure Node.js Cross-Platform Engine:** Runs natively on **Windows (PowerShell / CMD)**, **macOS**, **Linux**, and **WSL2**. **WSL2 is strictly optional.**

### 1. Prerequisites
- **Node.js `>=20`** (v22/v24 recommended for native `WebSocket` and `fetch`) and **FFmpeg / FFprobe** with `libass` & `freetype` (`winget install Gyan.FFmpeg` on Windows, `sudo apt-get install -y ffmpeg` on Linux/WSL2, `brew install ffmpeg` on macOS).
- **Optional Local TTS (Python 3.10+):** Strictly opt-in per engine via `pip install -r requirements/<engine>.txt` (see [`requirements.txt`](requirements.txt) and [`requirements/`](requirements/)); configure `VIDEOGEN_TTS_PYTHON` or `<ENGINE>_PYTHON` in `.env`.
- **Optional 3D & Tooling:** Blender 4.2+ LTS and/or `forma-3d` (`npm install -g forma-3d`) for 3D previz/assets; `npm install -g quota-axi` and `TYPESAFE_API_KEY` for optional quota/Jev telemetry.
- **Optional Chrome (CDP Adapters Only):** Not needed for headless APIs or local TTS/Blender. When using optional CDP render and publish adapters, configure separate ports/profiles (`CDP_RENDER_*` default `9223`/`9222`, `CDP_PUBLISH_*` default `9224`; see [WORKFLOW.md §2.2](WORKFLOW.md#22-port-architecture--starting-the-bridge)).

### 2. Contributor Clone, Hooks & Local Dev
```bash
git clone https://github.com/ziafu000/VideoGenEngine.git && cd VideoGenEngine
chmod +x ./videogen
npm run prepare                                      # Enable Zero-Leak pre-commit hook
npm test                                             # Run all offline unit & FFmpeg suites
npm link                                             # Optional: expose `videogen` globally from this clone
cp .env.example .env                                 # Configure API keys & channel aliases (gitignored)
./videogen providers --json                          # Inspect all 6 live domains & readiness
```
On Windows Native (PowerShell/CMD), invoke the local clone via `node videogen <command>` (or `videogen <command>` after `npm link`). Install any optional local TTS engine on demand via `pip install -r requirements/<engine>.txt` (e.g., `pip install -r requirements/kokoro.txt`). For the global install and workspace preflight, see [10-Second Quickstart (Zero API Keys)](#-10-second-quickstart-zero-api-keys) above.

### 3. Optional Chrome Remote Debugging Bridge (CDP Adapters Only)
```bash
./videogen bridge           # Launch Render CDP context (Windows Native: node videogen bridge)
./videogen bridge status    # Verify Render/Publish CDP bridges & isolation preflight
```
See [WORKFLOW.md §2.2](WORKFLOW.md#22-port-architecture--starting-the-bridge) for manual dual-context Chrome launch flags.

---

## 🕹️ CLI Command Reference (`./videogen`)

| Command | Action | Description |
| :--- | :--- | :--- |
| `./videogen doctor [--json]` | **Health & Security Audit** | Audits Node.js, FFmpeg, hardware, Python, `.env`, headless & optional CDP providers, 3D tools, pre-commit hook, and Zero-Leak guards. |
| `./videogen providers [--json]` | **6-Domain Registry** | Lists `video`, `image`, `llm`, `tts`, `previz_3d`, and `publish` adapters (headless-first) with readiness, `fix_command`, and `fallback_suggestion`. |
| `./videogen init [--slug=<id>] [--lang=...] [--visual=...] [--tts=...] [--aspect=...] [--platforms=...] [--channel-preset=<path>] [--out=<path>] [--force] [--json]` | **Project Scaffolding** | Creates `.env` only if absent and writes a canonical v2 starter storyboard (`bgm_volume: 0`, `stage_only` default), optionally merged with a channel preset. |
| `./videogen validate <sb> [--allow-placeholders] [--json]` | **Preflight Linter** | Zero-side-effect schema v2 linter checking types, unresolved placeholders, missing local assets, WPS overflow, prompt guardrails, and channel aliases with JSON Pointers. Warns when visual length after explicit crossfades differs from `timeline.total_duration_sec` by more than `timeline.drift_tolerance_sec` (default 1.5). Set `timeline.probe_audio` to true to compare local `audio_master` and `shots[].audio.file` via ffprobe (2s timeout per file). Missing or unreadable audio is skipped. Positive `delta_sec` means visuals run long. Both validate and plan expose these warnings. |
| `./videogen plan <sb> [--provider=...] [--model=...] [--image-model=...] [--platform=...] [--max-paid-calls=<N>] [--stage-only] [--json]` | **Execution Planner** | Resolves the 5-level override chain, estimates paid calls vs. `--max-paid-calls`, checks env/Python readiness read-only, and prints exact fix commands. |
| `./videogen bridge [status]` | **Bridge Health** | Reports Render/Publish CDP isolation status or spawns the Render Chrome bridge (and WSL2 proxy if applicable). |
| `./videogen explainer <transcript.txt \| "text"> [--scenes=scenes.json] [--out=sb.json]` | **Clause Builder** | Segments a transcript into timed visual clauses with optional JSON scene overrides and outputs a static-cut storyboard. |
| `./videogen character <sb> [--force] [--provider=...] [--image-model=...] [--max-paid-calls=<N>]` | **Character Assets** | Generates character identity sheets from `storyboard.characters` while skipping existing matches unless `--force` is set. |
| `./videogen asset3d <spec.pipe \| "expr"> [--out=...] [--preview] [--view=quad] [--force]` | **3D Parametric Assets** | Compiles Forma-Pipe specs into watertight `.glb` meshes with optional preview PNG and MD5 cache. |
| `./videogen previz <sb> [shots...] [--check [--json] [--check-samples=<N>] [--strict]] [--style=clay\|lit\|wireframe\|lookdev] [--fps=24] [--device=auto\|cuda\|optix\|cpu] [--still=<N>] [--frames=<s:e>] [--resume] [--force]` | **3D Previz & Lookdev** | Renders headless Blender 3D previz/lookdev clips into `renders/<ep>/previz/`, or runs fast CPU-only `--check --json` pre-render geometry QA (framing, ground contact, AABB overlap, camera jumps) without rendering pixels. |
| `./videogen render <sb> [shots...] [--provider=...] [--model=...] [--image-model=...] [--max-paid-calls=<N>] [--with-previz] [--720p] [--force] [--allow-partial]` | **Render Visuals** | Renders image/video shots via `engine/providers/` with pre-render checks, `--max-paid-calls` enforcement, `@Character`/media references, and fail-closed error handling. |
| `./videogen voice <sb> [shots...] [--force] [--write-back-durations]` | **Voiceover** | Synthesizes narration via `engine/tts_providers/` with SHA-256 caching, MD5 anti-doubling guards, and non-mutating `clause_timings.json` output. |
| `./videogen subs <sb>` | **Subtitles** | Generates Dual-Zone Cinema ASS or Shorts ASS (`libass`) subtitles plus matching `.srt` softsubs (optional WebVTT). |
| `./videogen assemble <sb> [--no-subs] [--allow-partial]` | **Compositor** | Stitches video clips (Concat Filter), static cuts (`ffconcat`), or silent-cinema (`xfade`/cards), mixes 3-bus audio (+ optional 2-pass `loudnorm`), and burns optional hardsubs. |
| `./videogen qc <video.mp4> [--storyboard=<path>] [--json]` | **FFmpeg QC Gate** | Runs mode-aware stream, black-frame, freeze-frame, and silence checks; runs automatically before live uploads unless `--skip-qc` is passed. |
| `./videogen analyze <video-path> [--out=<dir>] [--storyboard=<path>] [--threshold=<0.0-1.0>] [--max-shots=<n>] [--json]` | **Reference Analyzer** | Extracts video/audio metadata, detects shot cuts, renders per-shot keyframes + tiled `contact_sheet.jpg`, summarizes audio volume/silence pacing, and outputs a valid `schema_v2.json` skeleton storyboard. |
| `./videogen refsheet <img1> <img2> [...img9] [--images=...] [--labels=...] [--aspect=16:9\|9:16] [--out=<path>] [--json]` | **Reference Contact Sheet** | Composes 2–9 reference plates into a `1920x1080` or `1080x1920` `#808080` contact sheet and emits a JSON slot coordinate map + `prompt_binding_snippet`. |
| `./videogen verify <video> [ts...]` | **Visual QA** | Extracts high-resolution keyframes at specified timestamps for visual inspection. |
| `./videogen shorts <sb> [video]` | **Shorts Extraction** | Extracts 9:16 vertical highlight clips from a 16:9 master with blur-canvas framing and ASS hook/CTA overlays. |
| `./videogen thumb <sb> [prompt] [--vertical] [--count=<N>] [--provider=...] [--image-model=...] [--max-paid-calls=<N>]` | **Thumbnails** | Generates 16:9 or 9:16 thumbnails via `engine/providers/` with paid-call cap enforcement and 1080p upscaling. |
| `./videogen archive <sb> [--clean-all]` | **Archival** | Moves an episode's raw renders, audio, subs, and master to `DEST_ORIGINAL`/`DEST_FINAL` and cleans episode temp files (`--clean-all` cleans all workspaces safely). |
| `./videogen upload \| facebook \| tiktok <sb> [args...] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]` | **Multi-Platform Publish** | Runs pre-upload FFmpeg QC and uploads/schedules via the isolated publish CDP context (YouTube Studio, Facebook Reels, TikTok Studio), or exports a local bundle with `--stage-only`. |
| `./videogen podcast-short <clip_spec.json> [--style=both\|clean\|motion] [--voice=original\|dub] [--out-dir=dir]` | **9:16 Clip & Overlays** | Cuts a 1080×1920 clip and renders clean ASS and/or HyperFrames motion overlays driven purely by `spec.scenes`. |
| **`./videogen run <sb> [flags...]`** | **Full Pipeline** | Runs end-to-end production under an atomic storyboard lockfile with `--max-paid-calls`, FFmpeg QC, pacing jitter/circuit-breaker, and `--stage-only` or isolated CDP upload. |
| **`./videogen loop [sbs...] [flags...]`** | **Batch Loop** | Runs sequential multi-storyboard production with shared paid-call budget, inter-episode jitter, fail-closed circuit-breaker propagation, and local staging or CDP upload. |

* Deep-dive guides: [3D Previz, Lookdev & Forma (`WORKFLOW.md §8.6`)](WORKFLOW.md#86-opt-in-3d-base-reference-engine--forma-parametric-assets-videogen-asset3d-videogen-previz) &bull; [2-Pass Audio Loudness (`WORKFLOW.md §8.7`)](WORKFLOW.md#87-opt-in-2-pass-audio-loudness-normalization-audio_mixnormalize) &bull; [9:16 Clip & HyperFrames Overlays (`WORKFLOW.md §1.3`)](WORKFLOW.md#13-post-production--audio-mixing-ffmpeg--hyperframes).

---

### Optional WebVTT captions

Set `"subtitles": { "export_vtt": true }` in the storyboard to produce
`renders/<episode>/subtitles.vtt` with `videogen subs` or normal clip-concat
assembly. The sidecar uses the same text and timing as SRT; it does not change
ASS/SRT or burn captions into the video. `subtitles.enabled: false` disables
WebVTT, while `hardsub: false` allows a standalone sidecar. For static cuts or
silent-cinema (which use different timing models), no sidecar is automatically
generated; use `subs` and verify the timing against the final video before
staging. `--stage-only` copies an existing episode-scoped VTT into the bundle
and lists it under `metadata.json` → `artifacts.subtitles`, without uploading it.
Regenerate captions after changing the storyboard or clip timings. If the same
bundle is staged again without a WebVTT source (or with export disabled), a
sidecar named by its previous metadata is moved with that metadata to a unique
`output/.stage-vtt-backup-*/` directory, outside `ready_to_publish`. The original
render sidecar is untouched. An unmanaged or symlinked subtitle is never moved or overwritten;
staging reports an error instead of silently mixing old and new artifacts. Use
only files named in the current bundle's `metadata.json` for manual publication.


## 📖 Storyboard Specification (SSOT)

Every production is declared in a private JSON storyboard inside `storyboards/` validated against [`examples/storyboards/schema_v2.json`](examples/storyboards/schema_v2.json) (start from `hello_world_offline.json`, `universal_template.json`, `template_short_9x16.json`, or `template_en_chatterbox.json`; see [WORKFLOW.md §4](WORKFLOW.md#4-storyboard-specification-ssot)):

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
    "Character_A": { "voice": "YOUR_VOICE_ID", "speed": 1.0, "stability": 40, "similarity": 80, "style": 15 },
    "Narrator": { "voice": "YOUR_NARRATOR_VOICE_ID", "speed": 0.95, "stability": 85, "similarity": 85, "style": 0 }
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

## 🎬 Generic Prompt & Script Playbooks

Included under `skills/` (100% channel-agnostic):
- [`skills/agent-onboarding.md`](skills/agent-onboarding.md) — JSON discovery, 1-turn stack interview, 6-Step Golden Loop, and Error -> Exact Fix lookup.
- [`skills/film-director.md`](skills/film-director.md) — Multi-shot showrunner workflow: beat breakdown, spatial escalation, 5s `--720p` pre-flight test, and `N -> N+1` continuity audit.
- [`skills/action-anime-director.md`](skills/action-anime-director.md) — Action-anime fight directing: simultaneous choreography, 4-beat impact weight, active camera rigs, tiered impact frames, and SFX taxonomy.
- [`skills/visual-assets-refsheet.md`](skills/visual-assets-refsheet.md) — `#808080` identity plates, empty location plates, `./videogen refsheet` contact sheets, and cross-shot wardrobe/prop carryover.
- [`skills/omni-video-prompts.md`](skills/omni-video-prompts.md) — Omni 1.2 Flash multi-beat timeline prompting, refsheet coordinate binding, Zero Physical Descriptors rule, and Pure SFX / Clean Footage guardrails.
- [`skills/faceless-script-writer.md`](skills/faceless-script-writer.md) — Retention-engineered script templates for explainers, documentaries, and mystery formats.

---

## 📂 Directory Layout

<details>
<summary>Inspect repository directory layout</summary>

```text
VideoGen/
├── videogen                  # Unified Central Executable CLI
├── engine/                   # Modular Core Backend (Zero Hardcoded Channel Data)
│   ├── config.js             # Cross-platform paths, quoted .env parsing, TTS Python resolution & sanitization
│   ├── capabilities.js       # Hardware/Python/3D probes & 6-domain provider catalog builder
│   ├── init.js               # Non-interactive project & canonical v2 storyboard scaffolding
│   ├── plan.js               # Zero-side-effect execution planner & dependency preflight
│   ├── lifecycle.js          # Signal cleanup, atomic storyboard lockfiles, bounded timeouts & streaming hashes
│   ├── storyboard_validator.js # Zero-dependency runtime validator & JSON-Pointer linter (schema_v2.json)
│   ├── cdp.js / bridge.js / cdp_proxy.js # Optional Chrome DevTools client, isolation preflight & WSL2 forwarder
│   ├── providers/            # Unified Provider Registry (`catalog`, `helpers`, `index`, `gemini`, `gateway`, `open_media`, `google_flow`)
│   ├── flow.js               # Optional Google Flow CDP automation (settings lock, chips, media upload, downloads)
│   ├── previz.js / blender_templates/ / forma.js # Headless Blender 3D previz/lookdev & Forma .glb compiler
│   ├── explainer.js          # Semantic visual clause segmenter & multi-cut pacing engine
│   ├── tts.js / tts_providers/ # Modular TTS Provider Registry + local Python engines (`vieneu`, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`)
│   ├── thumbnail.js / subtitles.js / compositor.js / qc.js / analyzer.js / refsheet.js # Thumbnails, ASS/SRT, FFmpeg assembly, QC, reference video analyzer & contact sheets
│   ├── shorts.js / podcast_clipper.js / podcast_hyperframes/ # 9:16 Shorts extractor & HyperFrames motion compositor
│   ├── stage.js / archive.js / doctor.js / jev.js / pipeline_loop.js # Staging, archival, diagnostics, Jev AI & batch loop
│   └── youtube*.js / facebook*.js / tiktok_uploader.js # Optional isolated CDP studio uploaders
├── requirements.txt          # Opt-in Python TTS dependency index (zero unconditional installs)
├── requirements/             # Per-engine opt-in requirements (`vieneu`, `vieneu-onnx`, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`)
├── tests/                    # Offline unit & synthetic FFmpeg integration suites (`npm test`)
├── examples/                 # Public placeholder-only templates & `storyboards/schema_v2.json`
├── skills/                   # 6 channel-agnostic agent onboarding, directing, refsheet & script playbooks
├── storyboards/              # [Gitignored] Private user storyboards & scripts
├── assets/                   # [Gitignored] Private voices, BGM, SFX, channel presets & profiles
└── renders/ audio/ output/   # [Gitignored] Ephemeral build artifacts & final master videos
```

</details>

---

## 🧪 Automated Testing

Run the full offline unit and synthetic FFmpeg integration test suite (zero external API calls):

```bash
npm test
```

*Coverage across 6 domains:*
- **Core, Schema & Onboarding:** `schema_v2.json` validation, JSON-Pointer linter, `doctor`/`providers`/`init`/`plan --json`, external CWD workspace resolution, atomic lockfiles, and content-hash caching.
- **Visual & Media Providers:** Unified Provider Registry 5-level override chain, headless `gemini` (Interactions + Files API mock), HTTP `gateway` (image/video/LLM + SSRF guards), keyless `open-media` license/attribution verification, and `google-flow` DOM/ingredient helpers.
- **Local & Cloud TTS:** Modular TTS registry, `provider: "auto"` language/hardware routing, `chatterbox`/`vieneu`/`omnivoice`/`qwen3-tts`/`kokoro`/`f5-tts`/`elevenlabs` adapters, structured `TTS_MISSING_DEP` errors, and MD5 anti-doubling guards.
- **3D Previz, Compositor & QC:** Forma `.glb` + Blender previz/lookdev & `--check`, `./videogen analyze`, `./videogen refsheet`, single-pass FFmpeg assembly, 2-pass `loudnorm`, ASS/SRT subtitles, HyperFrames overlays, FFmpeg QC gate, and `--max-paid-calls` single-submit safety.
- **Publishing Bridges:** Isolated render/publish CDP preflight, fail-closed channel locks, YouTube/Facebook/TikTok upload helpers, pacing jitter, circuit breakers, `--stage-only`, and episode-scoped archival.
- **Security, Packaging & Zero-Leak:** `.githooks/pre-commit` & `doctor` Zero-Leak parity, RCE/path-traversal/secret-redaction guards, zero-dep `package.json`, and `npm pack --dry-run` tarball allowlist checks.

<details>
<summary>View offline test suites</summary>

- `tests/test_agent_onboarding_and_preflight.js` — `doctor`/`providers`/`init`/`validate`/`plan --json` and TTS Python resolution.
- `tests/test_analyzer_cli.js` — Headless `videogen analyze` FFprobe metadata, scene cut detection, fallback slicing, contact sheet, audio pacing, `schema_v2.json` skeleton validation, and error handling.
- `tests/test_anti_ban_and_lockfile.js` — Render/publish CDP isolation, bridge port resolution, and atomic storyboard lockfiles.
- `tests/test_archive_and_hotfixes.js` — Episode-scoped archival, cleanup safety, bridge quoting, and MD5 deduplication.
- `tests/test_audio_loudness.js` — Opt-in 2-pass FFmpeg `loudnorm` clamping, stderr parsing, and synthetic E2E normalization.
- `tests/test_audit_remediation.js` — Batch failure propagation, CDP proxy/origin/path security, and WSL2 route selection.
- `tests/test_axi_helpers.js` — CDP diagnostic screenshots and `quota-axi` preflight helpers.
- `tests/test_clip_motion_and_flow_helpers.js` — HyperFrames overlays, 9:16 framing/subtitles, and Flow credit/error helpers.
- `tests/test_facebook_uploader.js` — Caption building, storyboard metadata extraction, and Meta Business Suite CDP helpers.
- `tests/test_flow_media_ingredients.js` — Typed Flow `ingredients[]`, `reference_video: "auto"`, and mocked CDP media uploads.
- `tests/test_flow_new_ui_fixes.js` — Google Flow UI DOM selectors, agent-mode exit, credit banner detection, and 1080p download checks.
- `tests/test_gemini_provider.js` — Offline loopback HTTP mock for headless `gemini` Interactions + resumable Files API.
- `tests/test_headless_orchestration.js` — Registry decoupling, selective CDP tabs, fail-closed defaults, and unified `assembleStoryboard()`.
- `tests/test_ingredients_and_cinema_mode.js` — Exact `@Character` matching, `/character` config, `ffprobe` checks, and silent-cinema mode.
- `tests/test_lifecycle_and_cache.js` — Signal/timeout lifecycle, sidecar `.hash` caching, atomic writes, and opt-in Downloads sync.
- `tests/test_open_media_provider.js` — Keyless PD/CC0/CC-BY classifier, NASA/Wikimedia/Archive resolvers, SSRF guards, and attribution sidecars.
- `tests/test_pacing_circuit_breaker_and_staging.js` — Bounded Flow jitter, fail-closed circuit breaker, and `--stage-only` bundle export.
- `tests/test_packaging_and_release_config.js` — `package.json` 0-dep/bin allowlist, `npm pack --dry-run` checks, and npm OIDC workflow checks.
- `tests/test_pipeline_loop.js` — Storyboard discovery, end-to-end FFmpeg assembly, multi-platform accounting, and MD5 guards.
- `tests/test_pr7_ux_polish_and_npx_cwd.js` — Subtitle style parity, `stage_only` defaults, paid-call caps, and external CWD workspace resolution.
- `tests/test_previz_and_forma.js` — Forma `.glb` compilation/cache, Blender previz/lookdev config, camera tracks, and 3D `doctor` checks.
- `tests/test_previz_check.js` — CPU-only headless Blender `./videogen previz --check --json` geometric sanity checks (framing, ground contact, AABB overlap, camera motion jumps, strict mode, and fail-closed errors).
- `tests/test_provider_registry_and_models.js` — 5-level override chain, model catalog resolution, and local HTTP mock tests for `gateway`.
- `tests/test_qc_and_paid_safety.js` — Mode-aware FFmpeg QC gate, `--max-paid-calls` budget caps, and single-submit paid video safety.
- `tests/test_refsheet_and_director_skills.js` — 0-dep FFmpeg contact sheet builder (`./videogen refsheet`), anime template, and director skills.
- `tests/test_skills_cli.js` — Bundled `./videogen skills` listing, JSON metadata, and playbook printing.
- `tests/test_security_and_pacing_fixes.js` — CDP proxy ACLs, Zero-Leak checks, command hygiene, multi-image pacing, and single-pass composition.
- `tests/test_storyboard_schema_and_onboarding.js` — `schema_v2.json` validation, `.env` parsing, doc/link integrity, and offline `hello_world_offline` E2E.
- `tests/test_subtitles_and_reliability.js` — Subtitle clamping, ASS/SRT parity, manifest locking, and Python TTS timeout/device logging.
- `tests/test_tiktok_uploader.js` — TikTok Studio option validation, modal clearance, and fail-closed post-submit handling.
- `tests/test_title_card_logo.js` — RGBA PNG logo probing, translucent scrim overlays, and fallback handling in silent-cinema cards.
- `tests/test_tts_multilingual_and_cpu.js` — `OmniVoice`, `Qwen3-TTS`, and `Kokoro-82M` adapters, cache keys, and `auto` CPU/multilingual routing.
- `tests/test_tts_provider_registry.js` — Modular TTS registry, `auto` routing, `Chatterbox-Turbo` & `VieNeu-TTS` CUDA/ONNX, and `TTS_MISSING_DEP`.
- `tests/test_youtube_uploader_fixes.js` — Upload-completion detection, checks gate, confirmation dialogs, and staged-copy cleanup.
- `tests/test_zero_leak_and_explainer_security.js` — JSON-only `explainer.js` loading, path containment, Zero-Leak parity, and secret redaction.

</details>

---

## 🛡️ Responsible Use & Provider Architecture

- **Primary Headless & Local Workflows:** Prefer official APIs (`gemini`, `gateway`), keyless open-license stock (`open-media`), custom `registerProvider()` / `registerTtsProvider()` adapters, and local open-weight runtimes for reproducible production pipelines. Note that Gemini Omni video uploads (edits, extensions, references) are regionally restricted in the EEA, Switzerland, the UK, and some US states and fail closed with `GEMINI_REGIONAL_OR_EMPTY_OUTPUT`.
- **Optional Browser-Automation Adapters:** Optional CDP adapters (`google-flow`, `elevenlabs`, studio uploaders) are strictly for user-owned local workflows. VideoGenEngine excludes private-API reverse-engineering tools from the core runtime and never harvests cookies or HAR archives; users enabling CDP adapters are responsible for complying with each service's Terms of Service and rate limits.
- **Synthetic Media Disclosure:** Creators publishing generated outputs are recommended to enable platform AI and synthetic-media disclosures (e.g., YouTube altered or synthetic content labels) in accordance with each platform's policies.

---

## 🤝 Contributing & License

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for development setup, Zero-Leak preflight rules, and pull request guidelines.
See [`WORKFLOW.md`](WORKFLOW.md) for the complete technical pipeline reference.

Distributed under the **Apache License 2.0**. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) for details.

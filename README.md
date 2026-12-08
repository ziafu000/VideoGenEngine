# 🎬 VideoGenEngine — Universal Open-Source Video Pipeline Backend (v2.0)

> **Parameter-driven, zero-API-cost video pipeline backend orchestrating Google Flow, local neural TTS (VieNeu-TTS / F5-TTS), ElevenLabs, FFmpeg, HyperFrames, and TypeSafe Jev AI via Chrome DevTools Protocol (CDP).**
>
> 💡 *A modular, cross-platform core backend for autonomous video production — keeping 100% of channel identities, storyboards, voice assets, and art styles strictly isolated in your private workspace.*

[![Node.js](https://img.shields.io/badge/Node.js-v20%2B-green?logo=node.js)](https://nodejs.org/)
[![Google Flow](https://img.shields.io/badge/Google%20Flow-Omni%201.1%20Flash%20%7C%20Veo%203.1-4285F4?logo=google)](https://flow.google.com/)
[![ElevenLabs](https://img.shields.io/badge/ElevenLabs-Multi--Voice%20TTS-F97316)](https://elevenlabs.io/)
[![VieNeu-TTS](https://img.shields.io/badge/VieNeu--TTS-v3%20Turbo%2048kHz-blue)](https://github.com/pnnbao97/VieNeu-TTS)
[![F5-TTS](https://img.shields.io/badge/F5--TTS-Local%20CUDA%20Zero--Shot%20Clone-00C7B7)](https://github.com/SWivid/F5-TTS)
[![TypeSafe Jev](https://img.shields.io/badge/TypeSafe%20AI-System%20One%20(Jev)-7C3AED)](https://typesafe.ai/)
[![FFmpeg](https://img.shields.io/badge/FFmpeg-libass%20hardsub-007808?logo=ffmpeg)](https://ffmpeg.org/)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## 🎬 Why VideoGenEngine? — The $20 AI Video Pipeline Backend

<div align="center">
  <table>
    <tr>
      <th width="50%" align="center">🇺🇸 English Edition (Master)</th>
      <th width="50%" align="center">🇻🇳 Vietnamese Edition (Lồng Tiếng)</th>
    </tr>
    <tr>
      <td align="center">
        <video src="https://github.com/user-attachments/assets/dd685e47-ccd7-4b6f-a211-5bbe2ad513f0" controls width="100%" style="border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.4);">
          <picture>
            <source srcset="promo/why_videogen/preview.webp" type="image/webp">
            <img src="promo/why_videogen/preview.gif" alt="Why VideoGen Explainer Animation (English)" width="100%" style="border-radius: 8px;" />
          </picture>
        </video>
        <br>
        🎬 <strong>Play 1080p English Above</strong> &bull; <a href="https://github.com/user-attachments/assets/dd685e47-ccd7-4b6f-a211-5bbe2ad513f0">Direct Stream</a><br>
        <code>promo/why_videogen/why_videogen_en_1080p.mp4</code><br>
        <small>Source: <a href="https://github.com/ziafu000/VideoGenEngine/blob/main/promo/why_videogen/index.html"><code>index.html</code></a> &bull; <a href="https://github.com/ziafu000/VideoGenEngine/tree/main/promo/why_videogen/compositions"><code>compositions/</code></a></small>
      </td>
      <td align="center">
        <video src="https://github.com/user-attachments/assets/aeab9d38-fc5f-4882-ad77-26524ad5a140" controls width="100%" style="border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.4);">
          <picture>
            <source srcset="promo/why_videogen/preview_vi.webp" type="image/webp">
            <img src="promo/why_videogen/preview_vi.gif" alt="Why VideoGen Explainer Animation (Vietnamese)" width="100%" style="border-radius: 8px;" />
          </picture>
        </video>
        <br>
        🎬 <strong>Bấm Play Xem 1080p Tiếng Việt Ở Trên</strong> &bull; <a href="https://github.com/user-attachments/assets/aeab9d38-fc5f-4882-ad77-26524ad5a140">Link Trực Tiếp</a><br>
        <code>promo/why_videogen/why_videogen_vi_1080p.mp4</code><br>
        <small>Source: <a href="https://github.com/ziafu000/VideoGenEngine/blob/main/promo/why_videogen/index_vi.html"><code>index_vi.html</code></a> &bull; <a href="https://github.com/ziafu000/VideoGenEngine/tree/main/promo/why_videogen/compositions_vi"><code>compositions_vi/</code></a></small>
      </td>
    </tr>
  </table>
</div>

### 💡 The Cost-Effective Alternative to Fragmented Paid Video APIs
Building automated AI video pipelines traditionally relies on expensive, fragmented SaaS stacks combining paid LLM APIs with per-second video generation credits ($150+/month) and brittle manual editing.

| Feature / Metric | Fragmented SaaS Stack | VideoGenEngine Backend |
| :--- | :--- | :--- |
| **Monthly Cost** | **$150+ / month** (API tokens + video credits) | **$20 / month** (Your existing Google AI plan) |
| **Video Generation** | Per-second API charges & strict quotas | **Google Flow** (Omni 1.1 Flash / Veo 3.1 / Image Mode) via CDP |
| **Video Resolution** | 720p base web downloads | **1080p Cloud Super-Resolution** (with 70ms Jev fallback to 720p) |
| **Character Consistency** | Prompt guesswork & face drift | **`@Character` Asset Chips** locked via Chrome CDP |
| **Voice & Subtitles** | Clashing AI dialogue & manual captioning | **Local Neural TTS (VieNeu / F5-TTS) + ElevenLabs + libass ASS** |
| **Orchestration** | Hours of manual clicking & NLE stitching | **1-Command Deterministic CLI** (`./videogen run`) |

* **Token-Efficient Agent Architecture:** Instead of forcing an AI agent to write ephemeral glue scripts or guess FFmpeg flags, VideoGenEngine exposes deterministic, modular CLI subcommands (`./videogen`). Any coding or directing agent can orchestrate full pipelines from a declarative JSON storyboard.

---

## 🧱 Core Backend vs. User Channel Workspace (Strict Isolation Boundary)

VideoGenEngine is architected with a **100% hard boundary** between the open-source core backend and your private channel workspaces:

| Layer | Location | Tracked in Git? | Contains |
| :--- | :--- | :--- | :--- |
| **Open-Source Core Backend** | `videogen`, `engine/`, `examples/`, `skills/`, `tests/`, docs | **Yes (Public)** | Pure parameter-driven runtime, CDP automation, FFmpeg/HyperFrames compositors, placeholder-only templates, generic prompt/script guides, and regression tests. Zero channel names, channel IDs, voice personas, or proprietary art styles. |
| **User Channel Workspace** | `storyboards/`, `assets/`, `.env`, external channel folders | **No (Gitignored)** | Private storyboards and scripts, YouTube/Facebook/TikTok channel IDs & aliases (`.env`), voice reference WAVs (`assets/voices/`), `assets/voice_profiles.json`, `assets/pronunciation_dict.json`, BGM/SFX tracks, logos, and channel-specific art-style / prompt guides. |
| **Ephemeral Build Artifacts** | `renders/`, `audio/`, `output/`, `.lavish/` | **No (Gitignored)** | Raw generated clips/stills, synthesized voice tracks, rendered master MP4s, and generated HTML review boards. |

* **Automated Zero-Leak Guards:** Both `.githooks/pre-commit` and `./videogen doctor` enforce this boundary automatically—blocking commits containing `.env`, `storyboards/*.json`, rendered media, YouTube Channel IDs (`UC...`), or custom private tokens configured via `ZERO_LEAK_BLOCKLIST` in your local `.env`.

---

## 🛠️ Key Architectural Capabilities

**VideoGenEngine v2.0** operates as a modular, parameter-driven backend communicating with authentic logged-in browser workspaces via the **Chrome DevTools Protocol (CDP)**:

1. 💰 **Zero Paid API Overhead:** Drives your existing Google Flow and ElevenLabs browser sessions via CDP, alongside 100% local offline neural TTS (`vieneu`, `f5-tts`).
2. 🧠 **TypeSafe Jev System One AI Decider:** Sub-second semantic decision engine (`jev-latest`) evaluating pre-flight prompt safety, detecting Google Flow policy refusals in 5–10s (instead of hanging for 240s), monitoring cloud 1080p upscale errors (~70ms fallback), and verifying upload metadata.
3. 🎛️ **Universal Declarative Architecture (The 6-Dimensional Parameter Matrix):**
   Zero format lock-in. Any production format is declared through 6 orthogonal parameter dimensions in storyboard JSON (`geometry`, `timeline`, `voice`, `visuals`, `subtitles`, `audio_mix`):
   - **Clean Vertical Shorts (`9:16`):** Multi-shot 10s clips via Google Flow (`hardsub: false`), configurable narration density, and 3-bus audio mixing (Voice + SFX + BGM).
   - **Subtitled Kinetic Shorts (`9:16`):** Word-chunked animated ASS subtitles (`bouncy_neon`) synchronized to narration cadence, or 9:16 source-video clipping with HyperFrames data-driven motion overlays (`./videogen podcast-short`).
   - **Static Image-Cut Explainers (`16:9` / `9:16`):** Zero-credit Google Flow Image Mode (`Nano Banana Pro`) with automated settings lock (`ensureFlowSettings`), in-browser Base64 download, MD5 deduplication, automated semantic clause segmentation (`./videogen explainer`), multi-cut pacing (`applyMultiImagePacing`), and 1-pass static hard-cut assembly via FFmpeg `ffconcat`.
   - **Widescreen Multi-Shot & Silent-Cinema Series (`16:9`):** Character consistency via `@Character` ingredient chips (`./videogen character`, `flow_mode: "ingredients"`), Dual-Zone ASS subtitles (bottom dialogue + top HUD), or `cinema_silent` mode (`tts: false`) with `xfade` transitions and Unicode/logo title & closing cards.
   - **Custom Formats:** Copy `examples/storyboards/universal_template.json` or `examples/storyboards/template_short_9x16.json` into `storyboards/` and fill in your own workspace parameters and visual style.
4. 🎙️ **Multi-Engine Audio Architecture (`vieneu`, `f5-tts`, `elevenlabs`):**
   - **Local Neural TTS (`vieneu` — `engine/vieneu_engine.py`):** 48 kHz local neural synthesis with configurable sampling temperature (`0.4`–`0.5` recommended for crisp articulation), optional watermark toggle (`apply_watermark: false`), and private profiles loaded from gitignored `assets/voice_profiles.json`.
   - **Local Zero-Shot Voice Cloning (`f5-tts` — `engine/f5_engine.py`):** Offline CUDA zero-shot voice cloning using your private reference audio configured via storyboard `voice.ref_audio` / `voice.ref_text` (or `F5_REF_AUDIO` / `F5_REF_TEXT` env vars when invoking `engine/f5_engine.py` directly; does not read `assets/voice_profiles.json`), configurable playback speed, automatic trailing dead-silence trimming with 2-tier clause/sentence padding, optional pronunciation dictionary (`assets/pronunciation_dict.json`), broadcast EQ chain, and exact `ffprobe` duration measurement for audio-visual sync.
   - **Browser CDP Synthesis (`elevenlabs` — `engine/tts.js`):** Reads inline `storyboard.voice_profiles` for automated voice/slider calibration (Stability, Similarity, Style, Speed) with `quota-axi` preflight and `previousHistoryId` polling (does not read `assets/voice_profiles.json`).
   - **Strict Anti-Voice-Doubling Guard:** Mandatory MD5 checksum verification across all audio and video clips in `engine/compositor.js` halts assembly immediately if any duplicate media is detected.
   - **Configurable 3-Channel Audio Bus:** Independent `voice_volume`, `sfx_volume`, and `bgm_volume` (set `bgm_volume: 0` to omit background music completely). Prompts enforce `AUDIO: SFX ONLY` so Flow supplies clean diegetic sound effects without voice clashes.
5. 🔤 **Dual-Zone & Kinetic Subtitle Engine (`.ass` via `libass`):**
   - **Dual-Zone Cinema ASS:** Tier A bottom-center dialogue + Tier B top-center HUD captions with `voice_delay_sec` synced to FFmpeg `adelay`.
   - **Kinetic Shorts ASS:** Micro-chunked highlighted captions synchronized to spoken phrasing.
   - **Clean Footage Guardrail:** Mandatory prompt hygiene (`CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.`) prevents unwanted AI-baked text.
6. 🎨 **Director's Visual Review Board (`./videogen board`):**
   - Compiles an interactive HTML review surface (`.lavish/board_<name>.html` and `.lavish/director_board.html`) built with DaisyUI v5 & Tailwind CSS v4 in a warm dark studio palette.
   - Displays chronological shot cards, narration clauses, real-time WPS pacing metrics, prompt blueprints, strategy tags, centered modal lightbox (`←`/`→`, `C` to copy, `Esc` to close), and non-disruptive Hot-DOM in-place polling (`new Image()` probes every 2.5s) as renders land on disk.
   - Works natively with `lavish-axi` and falls back seamlessly to any local browser (`file://...`) with zero build dependencies.
7. ⏱️ **Timeline Prompting & Anti-Freeze FFmpeg Compositor:**
   - Structures multi-beat 10s video prompts (`[0.0s - 3.0s]`, `[3.0s - 6.5s]`, `[6.5s - 10.0s]`) for dynamic camera choreography.
   - Enforces single-pass **FFmpeg Concat Filter** (never `-c copy` demuxer on heterogeneous MP4 clips) to re-index divergent timebases and prevent frozen frames at shot boundaries.
8. 💾 **Archival & Multi-Platform CDP Uploaders:**
   - Automates publishing/scheduling to YouTube Studio (with fail-closed channel ID lock and `ytcp-prechecks-warning-dialog` bypass), Meta Business Suite (Facebook Reels), and TikTok Studio via CDP, plus `./videogen archive` to migrate assets to external storage and keep the working tree clean.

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
│  1. BRIDGE VERIFICATION (`engine/bridge.js`, `engine/cdp.js`)          │
│     └── Local Chrome CDP (9222) or WSL2 TCP Proxy (9223 -> 9222)       │
│                                                                        │
│  2. VISUAL UI REVIEW GATE (`engine/board.js`)                          │
│     ├── Interactive Director's Board (`.lavish/director_board.html`)   │
│     ├── WPS pacing, prompt hygiene, Hot-DOM live render previews       │
│     └── Lavish Visual Studio (`lavish-axi`) & standalone HTML fallback │
│                                                                        │
│  3. VISUAL GENERATION (`engine/flow.js`, `engine/explainer.js`, Jev)   │
│     ├── Jev pre-flight prompt safety screening & fast refusal exit     │
│     ├── Video mode (Omni 1.1 / Veo, Ingredients `@Character` chips)    │
│     ├── Image mode (Nano Banana Pro 0-credit stills, MD5 dedup)        │
│     └── Cloud AI 1080p Super-Resolution (with 720p CDN fallback)       │
│                                                                        │
│  4. VOICEOVER SYNTHESIS (`engine/tts.js`, `vieneu_engine.py`, `f5_engine.py`)
│     ├── Local neural TTS (`vieneu` 48 kHz / `f5-tts` zero-shot clone)  │
│     ├── Cloud browser CDP (`elevenlabs` + `quota-axi` preflight)       │
│     └── Config: `assets/voice_profiles.json` (vieneu), storyboard/env  │
│                                                                        │
│  5. SUBTITLES & OVERLAYS (`engine/subtitles.js`, `podcast_hyperframes/`)│
│     ├── Kinetic Shorts ASS, Dual-Zone Cinema ASS, or Clean Footage     │
│     └── Data-driven HyperFrames 9:16 motion components                 │
│                                                                        │
│  6. COMPOSITOR (`engine/compositor.js`, `shorts.js`, `podcast_clipper.js`)
│     ├── Single-pass FFmpeg Concat Filter (anti-freeze PTS re-indexing) │
│     ├── Static hard-cut `ffconcat` & silent-cinema `xfade` / cards     │
│     └── MD5 integrity guard + 3-bus audio mix (Voice + SFX + BGM)      │
│                                                                        │
│  7. PUBLISHING & ARCHIVAL (`youtube*.js`, `facebook*.js`, `tiktok*.js`, `archive.js`)
│     ├── Fail-closed CDP uploaders (YouTube / Facebook Reels / TikTok)  │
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
- **Google Chrome:** Logged into Google Flow (and ElevenLabs if using CDP TTS) with remote debugging enabled on port `9222`.
- **Optional Local Neural TTS (Python 3.10+):** Install `vieneu` and/or `f5-tts` in your Python environment (`requirements.txt`).
- **Optional Axi Tooling (`lavish-axi`, `quota-axi`):**
  ```bash
  npm install -g lavish-axi quota-axi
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

# Initialize private local environment & VieNeu-TTS voice profile config (gitignored)
cp .env.example .env
mkdir -p storyboards assets/voices renders audio output
cp examples/voice_profiles.example.json assets/voice_profiles.json
```

### 3. Launch Chrome Remote Debugging Bridge
```bash
# Automatic launch (macOS / Linux / WSL2):
./videogen bridge

# Automatic launch (Windows Native PowerShell / CMD):
node videogen bridge
```
Or launch Chrome manually with `--remote-debugging-port=9222 --user-data-dir="<AutomationProfile>"`, then verify:
```bash
./videogen bridge status
./videogen doctor
```

---

## 🕹️ CLI Command Reference (`./videogen`)

| Command | Action | Description |
| :--- | :--- | :--- |
| `./videogen doctor` | **Health & Security Audit** | Checks Node.js, FFmpeg/FFprobe, OS paths, CDP bridge, `quota-axi` preflight, `lavish-axi`, pre-commit hook, and runs the Zero-Leak audit. |
| `./videogen bridge [status]` | **Bridge Health** | Checks or auto-spawns Chrome remote debugging (and WSL2 TCP proxy if applicable). |
| `./videogen board <sb> [--open]` | **Director's Visual Board** | Generates an interactive HTML review board in `.lavish/board_<name>.html` and `.lavish/director_board.html` with WPS metrics, prompts, strategy badges, and Hot-DOM render previews. |
| `./videogen explainer <transcript.txt \| "text">` | **Clause Storyboard Builder** | Segments a transcript into timed visual clauses, assigns visual strategies (`LITERAL`, `METAPHOR`, `TITLE_CARD`, `SPLIT_SCREEN`, `POSE_CHURN`), and builds a static-cut storyboard JSON. |
| `./videogen character <sb> [--force]` | **Character Assets** | Automates character creation on Google Flow's `/character` route from `storyboard.characters`. Skips exact-name matches unless `--force` is set. |
| `./videogen asset3d <spec.pipe \| "expr"> [--out=...] [--preview] [--view=quad] [--force]` | **3D Parametric Assets** | Compiles Forma-Pipe specs (`forma-3d` / `sculta-3d`) into watertight `.glb` meshes with optional preview PNG and MD5 cache (`assets/3d/_cache/`). |
| `./videogen previz <sb> [shots...] [--style=clay\|lit\|wireframe] [--fps=24] [--force]` | **3D Base Reference** | Renders headless Blender 3D previz videos (plus optional start/end keyframes & depth pass) into `renders/<episode>/previz/` for camera/blocking control. |
| `./videogen render <sb> [shots...] [--with-previz] [--720p] [--force]` | **Render Visuals** | Controls Google Flow: locks settings (Video / Ingredients / Image mode), attaches `@Character` chips and uploads local `video`/`image` references (`reference_video` or typed `ingredients[]`) via CDP, submits prompts, and downloads 1080p (or `--720p`). Use `--with-previz` to run 3D Previz before Flow. |
| `./videogen voice <sb> [shots...]` | **Voiceover** | Synthesizes narration via `vieneu` (`assets/voice_profiles.json`), `f5-tts` (storyboard `voice.ref_audio`/`ref_text` or direct-CLI env vars), or `elevenlabs` CDP (inline `storyboard.voice_profiles`). |
| `./videogen subs <sb>` | **Subtitles** | Generates Dual-Zone ASS or Kinetic Shorts ASS subtitles. |
| `./videogen assemble <sb>` | **Compositor** | Stitches video clips (single-pass Concat Filter) or static cuts (`ffconcat`), mixes audio tracks, burns optional hardsubs, or runs silent-cinema mode (`xfade` + Unicode/logo cards). |
| `./videogen verify <video> [ts...]` | **Visual QA** | Extracts high-resolution keyframes at specified timestamps for visual verification. |
| `./videogen shorts <sb> [video]` | **Shorts Extraction** | Extracts 9:16 vertical highlight clips from a 16:9 master using cinematic blur framing and ASS hook/CTA overlays. |
| `./videogen thumb <sb> [prompt]` | **Thumbnails** | Generates 16:9 thumbnails via Google Flow image mode and upscales to 1080p. |
| `./videogen archive <sb>` | **Archival** | Migrates raw clips, audio, and final video to external paths (`DEST_ORIGINAL`, `DEST_FINAL`) and purges temp folders. |
| `./videogen upload <sb> [--channel <id_or_alias>] [--schedule "DD/MM/YYYY HH:mm"]` | **YouTube Studio** | Uploads/schedules master video via CDP with fail-closed channel ID verification and prechecks warning bypass (defaults to `unlisted`; `run`/`loop` default to `private`). |
| `./videogen facebook <sb> [video] [--draft] [--schedule "DD/MM/YYYY HH:mm"]` | **Facebook Reels** | Uploads/schedules 9:16 video to Meta Business Suite via CDP (`--draft` saves for review). |
| `./videogen tiktok <sb \| video.mp4> [thumb.jpg] ["caption"] [--schedule "DD/MM/YYYY HH:mm"]` | **TikTok Studio** | Uploads/schedules 9:16 video to TikTok Studio via CDP. |
| `./videogen podcast-short <clip_spec.json> [--style=both\|clean\|motion] [--voice=original\|dub] [--out-dir=dir]` | **9:16 Clip & Motion Overlay** | Cuts a 1080×1920 clip using framing crops and renders a clean ASS variant and/or a HyperFrames motion-overlay variant driven purely by `spec.scenes`. |
| **`./videogen run <sb> [--720p] [--force]`** | **Full Pipeline** | Executes the end-to-end pipeline autonomously from storyboard to master video (auto-creating `characters[]` when defined and skipping TTS in silent-cinema mode). |
| **`./videogen loop [sbs...] [--draft] [--no-upload] [--720p] [--force]`** | **Batch Loop** | Runs sequential batch production across specified storyboards or all `storyboards/*.json`. |

### 3D Base Reference, Forma Parametric Assets & Flow Media References (Opt-In)
For shots that require exact 3D camera blocking or custom geometry before Google Flow stylization, copy `examples/storyboards/template_3d_previz_16x9.json`:
- **Parametric 3D Props (`./videogen asset3d`):** Compiles Forma-Pipe specs (`forma-3d` / `sculta-3d`) into watertight `.glb` meshes with deterministic MD5 caching (`assets/3d/_cache/`). Shots can also embed `forma_pipe` or `forma_file` directly inside `shot.previz.assets[]`.
- **Headless Blender Previz (`./videogen previz`):** Renders `clay` (`BLENDER_WORKBENCH`), `lit` / `eevee_lit` (headless CPU studio Cycles), or `wireframe` MP4 references into `renders/<episode>/previz/<shot_id>_previz.mp4`, with optional `export_keyframes: true` (`_start.png` / `_end.png`) and `export_depth: true` (`_depth.mp4`). Supports `.glb`/`.gltf`/`.obj`/`.fbx`/`.stl` imports, built-in primitives (`cube`, `sphere`, `cylinder`, `cone`, `plane`, `torus`, `humanoid_mannequin`), object motion, and camera rigs (`static`, `orbit`, `dolly_in`, `dolly_out`, `pan_left`, `pan_right`, `crane_up`, `flythrough`, `cutaway`, custom `keyframes`).
- **Google Flow Video/Image Ingredients:** Set `"reference_video": "auto"` (or a local `.mp4`/`.mov`/`.webm` path) or typed `"ingredients": [{ "type": "video"|"image"|"character", "path"|"name": "..." }]` on any shot. `engine/flow.js` auto-enables `flow_mode: "ingredients"`, uploads local media via CDP `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles`, waits for transcoding to finish, attaches the chip, and invalidates the render cache whenever the local reference file changes.
- **Director's Board A/B Comparison:** `./videogen board` displays 3D previz videos with a `3D PREVIZ` badge before final renders exist, and adds a `Final | 3D Previz` toggle once both exist.

### 9:16 Clip & Motion Overlay (`./videogen podcast-short`)
A parameter-driven compositor turning any source video into a vertical 9:16 clip. Copy `examples/storyboards/podcast_short_template.json` and replace every `YOUR_*` placeholder:
- **Framing:** `framing.segments` (`[{ start, end, crop: { w, h, x, y } }]`) or a single `framing.crop` (defaults to centered full-height 9:16 crop).
- **Audio:** `voice_mode: "original"` normalizes source audio; `voice_mode: "dub"` mixes a rendered voiceover (`master_dub_audio`) with optional source volume (`audio_mix.original_volume`).
- **Subtitles & Overlay Scenes:** `subtitles` positions highlighted ASS captions; `--style=motion` renders `scenes` via `npx hyperframes` supporting `comparison_bars`, `metric_counter`, `trend_line`, `pillar_cards`, `balance_scale`, `funnel`, `gauge`, `spectrum_slider`, `text_callout`, and `step_flow`. No overlay scenes are injected unless declared in `spec.scenes`.

---

## 📖 Storyboard Specification (SSOT)

Every production is declared in a private JSON storyboard inside `storyboards/` (copy `examples/storyboards/universal_template.json` or `examples/storyboards/template_short_9x16.json` to start):

```json
{
  "project": {
    "id": "${PROJECT_SLUG}",
    "title": "${VIDEO_TITLE}",
    "series": "${SERIES_NAME}",
    "aspect_ratio": "16:9",
    "model": "Omni 1.1 Flash",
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
2. **Director's Visual Review Board (`lavish-axi`):**
   - Run `./videogen board storyboards/<project>.json --open` to launch in `lavish-axi`, or open `.lavish/director_board.html` directly in any browser.
3. **Quota Preflight Telemetry (`quota-axi`):**
   - Checked in `./videogen doctor` and before ElevenLabs synthesis in `./videogen voice`; non-blocking fallback when CLI keys are unconfigured.
4. **Visual Diagnostic Telemetry (`chrome-devtools-axi`):**
   - Multi-platform uploaders capture diagnostic screenshots on unexpected dialogs (`captureDiagnosticScreenshot`), supporting isolated sessions via `CHROME_DEVTOOLS_AXI_SESSION`.

---

## 🎬 Generic Prompt & Script Playbooks

Included under `skills/` (100% channel-agnostic):
- [`skills/omni-video-prompts.md`](skills/omni-video-prompts.md): Google Flow Timeline Prompting, Zero Physical Descriptors rule for `@Character` chips, Safety Filter vocabulary, and Pure SFX / Clean Footage guardrails.
- [`skills/faceless-script-writer.md`](skills/faceless-script-writer.md): Retention-engineered script templates across educational explainers, documentaries, and mystery/crime formats.

---

## 📂 Directory Layout

```
VideoGen/
├── videogen                  # Unified Central Executable CLI
├── engine/                   # Modular Core Backend (Zero Hardcoded Channel Data)
│   ├── config.js             # Cross-platform paths, channel routing & auto-directory creation
│   ├── cdp.js                # WebSocket & HTTP Chrome DevTools client + screenshot helpers
│   ├── bridge.js             # Chrome & WSL2 proxy health verification
│   ├── cdp_proxy.js          # Loopback/WSL-restricted TCP forwarder (9223 -> 9222)
│   ├── board.js              # Director's Visual Review Board generator (Lavish HTML & DaisyUI)
│   ├── flow.js               # Google Flow automation (settings lock, chips, media upload, downloads)
│   ├── previz.js             # Headless Blender 3D Base Reference Engine orchestrator & MD5 cache
│   ├── blender_templates/    # Headless Blender 4.x Python previz scene/camera renderer
│   ├── forma.js              # Forma 3D (forma-3d / sculta-3d) parametric .glb asset compiler & cache
│   ├── explainer.js          # Semantic visual clause segmenter & multi-cut pacing engine
│   ├── tts.js                # Multi-engine TTS coordinator (VieNeu, F5-TTS, ElevenLabs CDP)
│   ├── vieneu_engine.py      # Local VieNeu-TTS v3 Turbo engine (48 kHz)
│   ├── f5_engine.py          # Local F5-TTS zero-shot voice cloning engine
│   ├── voice_profiles.example.json # Runtime stock fallback profile map for VieNeu-TTS
│   ├── thumbnail.js          # Google Flow image-mode 16:9 thumbnail generator & 1080p scaler
│   ├── subtitles.js          # Dual-Zone ASS & Kinetic Shorts ASS subtitle generator
│   ├── compositor.js         # FFmpeg Concat Filter, static-cut `ffconcat`, silent-cinema & mixing
│   ├── shorts.js             # Vertical 9:16 Shorts highlight extractor (cinematic blur canvas)
│   ├── podcast_clipper.js    # Parameter-driven 9:16 clip compositor (clean + HyperFrames motion)
│   ├── podcast_hyperframes/  # HyperFrames page template & generic overlay components
│   ├── archive.js            # External drive archival & local temp cleanup
│   ├── doctor.js             # System diagnostics, quota preflight & Zero-Leak audit
│   ├── jev.js                # TypeSafe Jev System One AI wrapper
│   ├── pipeline_loop.js      # Continuous sequential batch production runner
│   ├── youtube.js            # YouTube Studio upload wrapper
│   ├── youtube_uploader.js   # CDP script for YouTube Studio (fail-closed channel lock)
│   ├── facebook.js           # Facebook Reels upload wrapper
│   ├── facebook_uploader.js  # CDP script for Meta Business Suite (Facebook Reels)
│   └── tiktok_uploader.js    # CDP script for TikTok Studio upload & scheduling
├── tests/                    # Automated Unit & Synthetic FFmpeg Integration Tests (`npm test`)
├── examples/                 # Public Placeholder-Only Templates (Tracked in Git)
│   ├── pronunciation_dict.example.json # Generic phonetic pronunciation map
│   ├── voice_profiles.example.json     # Generic voice profile placeholder schema
│   └── storyboards/
│       ├── universal_template.json     # Universal 6D declarative storyboard template
│       ├── template_short_9x16.json    # Neutral 9:16 vertical short storyboard template
│       ├── template_3d_previz_16x9.json # Neutral 16:9 Forma + Blender 3D Previz -> Flow reference template
│       └── podcast_short_template.json # Placeholder clip spec for ./videogen podcast-short
├── skills/                   # Universal Prompt & Scriptwriting Guides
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
- `tests/test_board_and_axi.js` — Director's Board HTML generation, badges, `lavish-axi` / standalone fallback, and `quota-axi` preflight.
- `tests/test_facebook_uploader.js` — Caption building, storyboard metadata extraction, and Meta Business Suite CDP helpers.
- `tests/test_tiktok_uploader.js` — TikTok Studio exports, option validation, and modal clearance.
- `tests/test_pipeline_loop.js` — Storyboard discovery/resolution, end-to-end FFmpeg assembly, and Anti-Video-Doubling MD5 assertions.
- `tests/test_security_and_pacing_fixes.js` — CDP proxy ACLs, Zero-Leak hook/doctor checks, command injection hygiene, multi-image clause pacing, single-pass FFmpeg composition, and CDP connection pooling.
- `tests/test_clip_motion_and_flow_helpers.js` — Generic HyperFrames overlay components, 9:16 framing/subtitles, Flow error/credit helpers, and upload path staging.
- `tests/test_ingredients_and_cinema_mode.js` — Exact `@Character` ingredient matching, Flow `/character` route config, `ffprobe` validation, and silent-cinema assembly.
- `tests/test_title_card_logo.js` — RGBA PNG logo probing, translucent scrim overlays, and fallback handling in silent-cinema title cards.
- `tests/test_flow_media_ingredients.js` — Typed Flow `ingredients[]`, `reference_video: "auto"`, cache hash invalidation, bilingual tab matching, and mocked CDP media upload state machine.
- `tests/test_previz_and_forma.js` — Forma 3D parametric `.glb`/`.png` compilation & MD5 caching, Blender previz config/hashing/discovery, Director's Board 3D previz & A/B toggle markup, and `doctor.js` optional 3D capability checks.

---

## 🤝 Contributing & License

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for development setup, Zero-Leak preflight rules, and pull request guidelines.
See [`WORKFLOW.md`](WORKFLOW.md) for the complete technical pipeline reference.

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for details.

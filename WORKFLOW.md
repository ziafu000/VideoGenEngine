# VideoGenEngine — Technical Pipeline Reference

Technical reference for the **VideoGenEngine** open-source video production backend, covering browser CDP automation (Google Flow & ElevenLabs), local neural TTS (`vieneu`, `f5-tts`), Timeline Prompting, FFmpeg single-pass compositing, Director's Visual Review Board, and multi-platform CDP uploaders.

> **Core Backend vs. User Channel Workspace Boundary:** VideoGenEngine is a 100% generic, parameter-driven backend. All private channel IDs, channel aliases, storyboards, scripts, voice samples, BGM tracks, logos, art-style guides, and `.env` configurations live exclusively in your gitignored local workspace (`storyboards/`, `assets/`, `.env`) and are never tracked in this repository.

---

## 1. System Components & Architecture

### 1.1. Visual & Sound Effects Engine (Google Flow via CDP)
- Operated via Chrome DevTools Protocol (CDP) using a dedicated Chrome automation profile.
- **Video Mode:** Supports `Omni 1.1 Flash` and `Veo 3.1` variants (4s / 6s / 8s / 10s clips, 16:9 or 9:16), optional Video → Ingredients (`flow_mode: "ingredients"`) with exact `@Character` chip matching and CDP media upload for local `video`/`image` references (`reference_video` or typed `ingredients[]`), and Cloud AI 1080p Super-Resolution (with 720p direct CDN fallback).
- **Image Mode:** Supports zero-credit static frame generation (`Nano Banana Pro`) with automated UI preflight settings lock (`ensureFlowSettings` in `engine/flow.js`), in-browser Base64 extraction over CDP (preserving session cookies), and MD5 deduplication against duplicate generations.
- **Audio Separation:** Prompts instruct Flow to produce pure diegetic sound effects (`AUDIO: SFX ONLY`) with zero speech or burned-in text.

### 1.2. Multi-Engine Voiceover Architecture
VideoGenEngine supports three interchangeable TTS engines configured via `voice.provider` (or `tts_provider`) in storyboard JSON. Each provider reads its voice configuration from its own runtime source (private voice assets and storyboards remain in gitignored `assets/` and `storyboards/`):

- **Mode A — Local Neural TTS (`vieneu`, `engine/vieneu_engine.py`):**
  - Synthesizes **48 kHz** audio locally on GPU/CPU with zero API cost.
  - **Sampling Temperature:** Lowering `temperature` to `0.4`–`0.5` (from the higher default) sharpens consonant articulation and steadies cadence.
  - **Watermark Toggle:** Setting `apply_watermark: false` removes high-frequency sibilant artifacts.
  - **Pronunciation & Phonetics:** Custom phonetic overrides for loanwords, abbreviations, or technical terms can be supplied in your private script or pronunciation dictionary.
  - **Profile Resolution Order (VieNeu only):** `assets/voice_profiles.json` (private, gitignored) → `engine/voice_profiles.json` (private, gitignored) → `engine/voice_profiles.example.json` (runtime stock fallback).

- **Mode B — Local Zero-Shot Voice Cloning (`f5-tts`, `engine/f5_engine.py`):**
  - Powered by F5-TTS DiT + Vocos 24 kHz vocoder running offline on local CUDA GPU (zero API cost).
  - **Reference Audio & Transcript:** Configured via storyboard `voice.ref_audio` / `voice.ref_text` / `voice.speed` when run through `engine/tts.js` (`./videogen voice`), or via `F5_REF_AUDIO` / `F5_REF_TEXT` / `F5_SPEED` environment variables when invoking `engine/f5_engine.py` directly (`f5-tts` does not read `assets/voice_profiles.json`).
  - **Speed & Trailing Dead-Silence Trimming:** Supports configurable playback speed (`speed` parameter) and 2-tier natural pause padding after silence trimming:
    - Intra-sentence clause padding: **0.08s (80ms)**.
    - Sentence-end breath pause: **0.22s (220ms)**.
    - Micro fade-in (**5ms**) / fade-out (**10ms**) to prevent boundary clicks.
  - **Pronunciation Dictionary:** Optional private `assets/pronunciation_dict.json` (see `examples/pronunciation_dict.example.json`) expands abbreviations and symbols before synthesis.
  - **Broadcast Studio EQ Chain:** Optional EQ chain with high-pass filter at **70 Hz**, warmth at **250 Hz (+1.2 dB)**, presence clarity at **3.5 kHz (+1.5 dB)**, and high-shelf air at **10 kHz (+2.0 dB)**.
  - **Exact Audio Duration Measurement:** `engine/explainer.js` and `engine/tts.js` probe generated audio clips with `ffprobe` to synchronize visual cut durations to the millisecond.

- **Mode C — Cloud Browser CDP (`elevenlabs`, `engine/tts.js`):**
  - Operates directly on an authenticated ElevenLabs Text-to-Speech browser tab, reading inline per-speaker calibration maps (`voice`, `stability`, `similarity`, `style`, `speed`) from `storyboard.voice_profiles` (does not read `assets/voice_profiles.json`), with non-blocking `quota-axi` preflight telemetry.
  - **Anti-Voice-Doubling Guard:** Guards against History API indexing latency by recording `previousHistoryId` before generation and waiting for a new matching history item before downloading. `engine/compositor.js` additionally enforces a strict MD5 uniqueness assertion across all voice files and halts assembly on any duplicate hash.

### 1.3. Post-Production & Audio Mixing (FFmpeg / HyperFrames)
- **Single-Pass Video Compositor (`engine/compositor.js`):** Stitches Flow video clips using the FFmpeg Concat Filter (re-indexing PTS across divergent MP4 timebases), scales to target resolution, mixes multi-track audio, and burns optional `libass` hardsubs in a single pass.
- **Static Image-Cut Assembly (`assembleStaticCuts`):** Compiles timed static frames via FFmpeg Concat Demuxer (`ffconcat version 1.0`) with zero Ken Burns pan/zoom latency for sub-second assembly synchronized to master narration audio.
- **Silent-Cinema Mode (`mode: "cinema_silent"` or `tts: false`):** Skips TTS, stitches clips with configurable `xfade_duration` transitions, mixes Flow SFX + BGM, and renders optional Unicode `title_card` (with optional transparent RGBA PNG `logo_path`, `logo_height`, `logo_gap`, and translucent `scrim` / `scrim_opacity`) and `closing_card` overlays.
- **9:16 Clip & HyperFrames Motion Overlay (`engine/podcast_clipper.js`):** Crops any source video into 1080×1920 segments and renders a clean ASS variant and/or a data-driven HyperFrames motion-overlay variant driven strictly by `spec.scenes`.
- **Integrity Verification:** Mandatory MD5 checksum assertions reject duplicate video clips or duplicate voice tracks prior to master output.

### 1.4. System One AI Decider (TypeSafe Jev)
- Integrates TypeSafe Jev (`jev-latest`, `engine/jev.js`) with graceful DOM heuristic fallbacks when `TYPESAFE_API_KEY` is unset:
  - **Pre-flight Prompt Screening (`noul`):** Evaluates policy risk before submission.
  - **Fast Policy Refusal Exit (`choice`):** Detects Google Flow refusals in 5–10s instead of waiting out 180–240s timeouts.
  - **Cloud 1080p Upscale Monitoring (`classify`):** Detects upscale queue errors in ~70ms and triggers clean 720p CDN fallback.
  - **Upload Metadata Verification:** Validates titles/descriptions before submission.

---

## 2. Environment Setup & Browser Bridge (Cross-Platform)

VideoGenEngine is a **100% pure Node.js engine** supporting **Windows Native (PowerShell / CMD)**, **macOS (`darwin`)**, **Linux Native**, and **WSL2** (WSL2 is strictly optional).

### 2.1. Prerequisites
- **Node.js:** v20+ (v22/v24 recommended).
- **FFmpeg & FFprobe** (compiled with `libass` and `freetype`):
  - **Windows Native:** `winget install Gyan.FFmpeg` (run `node videogen <command>` or `videogen <command>` after `npm link`).
  - **Linux Native / WSL2:** `sudo apt-get update && sudo apt-get install -y ffmpeg` (run `./videogen <command>`).
  - **macOS (`darwin`):** `brew install ffmpeg` (run `./videogen <command>` or `node videogen <command>`).
- **Optional Axi Tooling:**
  ```bash
  npm install -g lavish-axi quota-axi
  ```

### 2.2. Port Architecture & Starting the Bridge
- **Windows Native / macOS / Linux Native:** Connects directly to Chrome on `http://127.0.0.1:9222` (or `9223`).
- **WSL2 (Optional):** Windows Chrome binds `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222`, and `engine/cdp_proxy.js` forwards port `9223 -> 9222` strictly restricted to loopback (`127.0.0.1`, `::1`) and WSL (`172.16.0.0/12`). `config.toWinPath()` translates paths transparently when invoking Windows executables from WSL2 and returns native paths on `win32`/`darwin`/native Linux.

```bash
# macOS / Linux / WSL2:
./videogen bridge
./videogen bridge status

# Windows Native (PowerShell / CMD):
node videogen bridge
node videogen bridge status
```

---

## 3. Resolution Mode Selection

Before rendering video clips from Google Flow, select the target download resolution:

1. **1080p Full HD (`./videogen render <sb>` — default):** Triggers Google Cloud AI Super-Resolution after clip generation (~8.4 Mbps, 1920×1080). Automatically falls back to 720p direct CDN if Jev detects a cloud upscale error.
2. **720p Direct CDN (`./videogen render <sb> --720p`):** Downloads directly from Google's signed CDN (~0.8s per clip, zero cloud upscale queue dependency). Recommended for drafts and fast iteration.

You can also set top-level `resolution` or `project.resolution` in the storyboard JSON (CLI `--720p` always takes precedence; `VIDEOGEN_RESOLUTION` in `.env` applies only when `engine/flow.js` is called without an explicit `resolution` option).

---

## 4. Storyboard Specification (SSOT)

Every production is driven by a single declarative JSON storyboard inside your private `storyboards/<project_id>.json` directory (copy `examples/storyboards/universal_template.json` or `examples/storyboards/template_short_9x16.json` as a starting point):

```json
{
  "project": {
    "id": "sample_project_01",
    "title": "Sample Production Title",
    "series": "Sample Series",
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
      "dialogue": "Narration or character dialogue for shot 01.",
      "prompt": "Widescreen 16:9 medium tracking shot: [0.0s - 3.0s]: Opening action. [3.0s - 6.5s]: Focal shift. [6.5s - 10.0s]: Closing beat. AUDIO: SFX ONLY — ambient room tone and footsteps. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS."
    }
  ]
}
```

### Core Storyboard Fields Reference

| Field | Description |
| :--- | :--- |
| `geometry` / `project.aspect_ratio` | `"16:9"`, `"9:16"`, `"1:1"`, or `"4:5"` |
| `geometry.resolution` / `resolution` | `"1080p"` (Cloud Super-Resolution) or `"720p"` (Direct CDN) |
| `project.model` / `visuals.engine` | `"Omni 1.1 Flash"`, `"Veo 3.1"`, `"flow_video"`, or `"nano_banana_pro"` |
| `flow_project_url` | Optional Google Flow project URL opened before rendering or character creation |
| `flow_mode` | Optional `"ingredients"` to enable Video → Ingredients mode (auto-enabled when a shot defines `reference_video` or typed `ingredients[]`) |
| `characters[]` | Optional character asset specs (`name`, `portrait_prompt`, `body_prompt`, `description`, `reference_character`) created via `./videogen character` |
| `previz` | Optional storyboard-level 3D previz defaults (`style`, `fps`, `export_keyframes`, `export_depth`, `camera`, `ground`, `samples`) inherited by shots with a `previz` block |
| `mode` / `tts` | Set `mode: "cinema_silent"` or `tts: false` to skip TTS and assemble with `xfade_duration`, SFX/BGM mix, and Unicode/logo `title_card` / `closing_card` overlays |
| `voice` / `voice_profiles` | Provider (`vieneu`, `f5-tts`, `elevenlabs`); `vieneu` reads `voice.profile` from `assets/voice_profiles.json`, `f5-tts` reads `voice.ref_audio`/`ref_text`/`speed`/`studio_eq`, and `elevenlabs` reads inline `voice_profiles` per-speaker slider maps |
| `subtitles` / `hardsub` | `hardsub: false` for clean footage, or `hardsub: true` with `bouncy_neon` / `dual_zone_cinema` presets |
| `audio_mix` | Independent bus gains (`voice_volume`, `sfx_volume`, `bgm_path`, `bgm_volume`); set `bgm_volume: 0` to disable BGM |
| `youtube` / `facebook` | Target channel alias/ID (`youtube.channel`), title, description, caption, visibility (defaults to `unlisted` in direct `./videogen upload`, `private` in `./videogen run` / `./videogen loop`), and schedule (`DD/MM/YYYY HH:mm`) |
| `shots[]` | Ordered shot definitions (`id`, `duration`, `characters`, `ingredients`, `reference_video`, `previz`, `dialogue_tier`, `voice`, `prompt` / `flow_prompt` / `image_prompt`, `strategy`, `palette`) |

---

## 5. CLI Command Reference (`./videogen`)

See the [CLI Command Reference in README.md](README.md#-cli-command-reference-videogen) or run `./videogen --help` for the complete list of commands and flags.

---

## 6. End-to-End Pipeline Phases & Lavish Director's Board Gate

### Phase 1: Storyboard Authoring & Clause Segmentation (SSOT)
- Create `storyboards/<project>.json` from `examples/storyboards/universal_template.json` or `examples/storyboards/template_short_9x16.json`.
- For static image-cut explainers, `./videogen explainer <transcript.txt>` segments a transcript into semantic clauses, applies multi-cut pacing (`applyMultiImagePacing` in `engine/explainer.js`), and assigns visual strategy tags (`HOOK`, `LITERAL`, `METAPHOR`, `TITLE_CARD`, `SPLIT_SCREEN`, `POSE_CHURN`).

### Phase 2: Lavish Director's Board Visual UI Gate (`./videogen board`)
Before triggering batch generation, inspect the storyboard in the interactive Director's Visual Review Board:

```bash
# Generate and open in Lavish Visual Studio (falls back to system browser if lavish-axi is absent)
./videogen board storyboards/<project>.json --open

# Generate HTML artifacts without auto-opening
./videogen board storyboards/<project>.json
```

Outputs `.lavish/board_<project>.html` and mirrors to `.lavish/director_board.html`.

#### Board Architecture (`engine/board.js`)
- **Warm Studio Cutting-Room Palette:** Unified dark studio theme (`#1c1917` canvas, `#292524` cards, `#44403c` borders, `#f59e0b` amber accents) built on Tailwind CSS v4 & DaisyUI v5.
- **Typography Hierarchy:** Narration clauses at `16.5px` (`#fffbeb`), prompt blueprints at `13px` monospace (`#e2d6c3`), shot timecodes at `15px` bold (`#fbbf24`).
- **Centered Modal Lightbox & Shortcuts:** Fixed viewport-centered lightbox with backdrop blur (`Space` to open, `←`/`→` to step between shots, `C` to copy prompt, `Esc` to close).
- **Hot-DOM In-Place Polling (Zero Full-Page Reloads):** Polls `renders/<project>/` every 2.5s via `new Image()` probes, upgrading pending placeholders in-place to rendered previews, flipping badges to `Ready`, and updating the tab title `[X/Y · Z%]` and floating status pill without calling `location.reload()`.
- **Syntax-Safe Metadata Map:** Encapsulates shot metadata in an XSS-escaped `SHOTS_MAP` bound via `data-shot-id` (`openLightboxFor(this.dataset.shotId)`).
- **Standalone Zero-Dependency Fallback:** Open `.lavish/director_board.html` directly via `file://...` in any modern browser if `lavish-axi` is not installed.

#### Pre-Render Inspection Checklist
1. **WPS Pacing & Cut Density:** Verify each shot card's word count and WPS badge match your target narration cadence (for example, ~3.5–4.0 wps for steady 10s documentary shots, ~2.5–3.0 wps for brisk explainers, or multi-cut sub-second/1–3.5s pacing for static-cut sequences).
2. **Prompt Cleanliness Guardrails:** Confirm negative constraints (`AUDIO: SFX ONLY. STRICTLY NO VOICE... CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT...`) appear on every video prompt.
3. **Character Chips (`@Character`):** When chips are attached, confirm the prompt obeys the **Zero Physical Descriptors Rule** (no redundant hair/clothing/facial feature text).
4. **Targeted Single-Shot Re-Render:** Iterate on any single shot before batching:
   ```bash
   ./videogen render storyboards/<project>.json shot_03 --force
   ./videogen board storyboards/<project>.json
   ```

### Phase 3: Visual Rendering (`./videogen previz` / `./videogen render` / `./videogen character`)
- Optionally compiles Forma 3D props and renders headless Blender 3D previz clips (`./videogen previz`, or inline via `./videogen render --with-previz`; see [§8.6](#86-opt-in-3d-base-reference-engine--forma-parametric-assets-videogen-asset3d-videogen-previz)).
- Auto-creates `characters[]` on Flow `/character` if declared.
- Locks Flow UI settings, attaches `@Character` chips and local `video`/`image` references, runs Jev safety screening, and downloads verified media (`ffprobe` validated for video, MD5 deduplicated for images) into `renders/<project>/`.

### Phase 4: Voiceover Synthesis (`./videogen voice`)
- Runs configured provider (`vieneu`, `f5-tts`, or `elevenlabs`), applies silence trimming/EQ where configured, and outputs per-shot or clause audio into `audio/<project>/`.

### Phase 5: Subtitle Generation (`./videogen subs`)
- Compiles Dual-Zone ASS or Kinetic Shorts ASS when `hardsub: true`; skipped when `hardsub: false`.

### Phase 6: Master Assembly & Visual QA (`./videogen assemble`, `./videogen verify`)
- Validates unique MD5 checksums across video and audio inputs, composites master MP4 into `output/`, and extracts verification frames with `./videogen verify <video> [timestamps...]`.

### Phase 7: Publishing & Archival (`./videogen upload`, `facebook`, `tiktok`, `archive`)
- Publishes or schedules via CDP and optionally archives assets out of the repo working tree.

---

## 7. The 6-Dimensional Parameter Matrix

Every video format is composed from 6 orthogonal parameter dimensions in storyboard JSON:

```
┌────────────────────────────────────────────────────────────────────────┐
│                   UNIVERSAL PARAMETER MATRIX (6D)                      │
├────────────────────────────────────────────────────────────────────────┤
│ 1. GEOMETRY    : aspect_ratio ("9:16"|"16:9"|"1:1"|"4:5") · resolution │
│ 2. TIMELINE    : shots_count (N) · duration_per_shot (4s|6s|8s|10s)    │
│ 3. VOICE       : provider (vieneu|f5-tts|elevenlabs) · wps · tuning    │
│ 4. VISUALS     : engine (flow_video|nano_banana_pro) · chips · guards  │
│ 5. SUBTITLES   : hardsub (true|false) · style (clean|bouncy|dual_zone) │
│ 6. AUDIO MIX   : 3-bus gain balance (voice_volume, sfx_volume, bgm)    │
└────────────────────────────────────────────────────────────────────────┘
```

1. **Geometry:** `aspect_ratio` (`"9:16"`, `"16:9"`, `"1:1"`, `"4:5"`) and `resolution` (`"1080p"` or `"720p"`).
2. **Timeline:** `shots_count` × `duration_per_shot_sec` for video clips, or variable per-cut durations (`duration`) for static image-cut sequences (supporting rapid opening hooks, standard narrative cuts, and longer diagram/detail holds).
3. **Voice & Calibration:** `provider` (`"vieneu"`, `"f5-tts"`, `"elevenlabs"`), provider-specific voice config (`profile` from private `assets/voice_profiles.json` for `vieneu`; storyboard `voice.ref_audio`/`ref_text` or direct-CLI env vars for `f5-tts`; inline `storyboard.voice_profiles` for `elevenlabs`), `target_density_wps`, and engine settings (`temperature`, `watermark`, `speed`, `studio_eq`).
4. **Visuals & Guardrails:** `engine` (`"flow_video"` / `"omni_flash"` / `"veo"` vs `"nano_banana_pro"`), optional `@Character` chips, and mandatory clean-footage negative guardrails.
5. **Subtitles & Typography:** `hardsub: false` (`clean`), `bouncy_neon` (micro-chunked kinetic Shorts ASS), or `dual_zone_cinema` (Tier A bottom dialogue 34px + Tier B top HUD 28px).
6. **Audio Mixing Bus:** `voice_volume` (default `1.0`), `sfx_volume` (default `0.20`–`0.25`), `bgm_path` (private asset in `assets/`), and `bgm_volume` (`0.12`–`0.15` with automatic fade-out, or `0` to omit BGM completely).

---

## 8. Technical Architecture Standards

### 8.1. Universal Timeline Prompting Architecture (Google Flow 10s Video SOP)
To eliminate static, repetitive AI shots, 10-second Google Flow video prompts should divide the clip into **3 to 4 sequential micro-scenes** with explicit time markers (validated with a pre-flight warning in `engine/flow.js`):

```text
[Scene Overview & Primary Subject]
[0.0s - 3.0s]: [Opening framing, establishing shot, camera movement, initial subject action]
[3.0s - 6.5s]: [Camera transition, focal shift or close-up detail, subject reaction, lighting shift]
[6.5s - 10.0s]: [Camera pull-back or crane elevation, visual resolution]
CLEAN FOOTAGE ONLY. STRICTLY NO VOICE. NO SPEECH. NO DIALOGUE. NO TEXT. NO SUBTITLES. NO CAPTIONS. NO WATERMARK.
AUDIO: SFX ONLY. [Synchronized diegetic sound effects across beats]. NO MUSIC.
```

- **Camera Choreography:** Progress from establishing scale (Beat 1) → focal shift / detail (Beat 2) → perspective reveal / resolution (Beat 3).
- **Audio Separation:** Always enforce `AUDIO: SFX ONLY` in Flow prompts; all speech is synthesized exclusively by the TTS layer.
- **Zero Physical Descriptors with `@Character` Chips:** When attaching character ingredient chips, omit fixed physical attributes (hair color, facial structure, fixed outfit details) from the text prompt and focus strictly on action, expression, camera framing, lighting, and SFX.

### 8.2. FFmpeg Concat Filter Anti-Freeze Standard
- **The Timebase Drift Problem:** Raw MP4 clips downloaded from AI video models frequently carry heterogeneous container profiles and timebases (e.g., `mp42` at `90,000 tbn` mixed with `isom` at `12,288 tbn`).
- **Why `-c copy` Fails:** Naive FFmpeg Concat Demuxer (`-f concat -c copy`) produces non-monotonic DTS packet errors at cut boundaries, causing hardware/browser players to freeze on Shot 1 while audio keeps playing.
- **Standardized Single-Pass Concat Filter:** `engine/compositor.js` strictly avoids `-c copy` on Flow video clips and composes all clips in a single-pass FFmpeg filtergraph (`concat=n=N:v=1:a=1[v][a]`), decoding frames and re-indexing PTS into a unified timebase before encoding H.264/AAC directly to the master file (with zero intermediate `raw_master.mp4` write).

### 8.3. Static Image-Cut Pipeline (`ffconcat` & Multi-Image Pacing)
- **Automated Flow Settings Lock:** `ensureFlowSettings` in `engine/flow.js` verifies and locks Google Flow into Image mode, target aspect ratio, and `Nano Banana Pro` before each prompt batch.
- **Multi-Image Clause Pacing (`applyMultiImagePacing` in `engine/explainer.js`):** Automatically splits longer spoken clauses into multiple sequential visual cuts (`<= 1.8s` kept as 1 cut, `> 1.8s` split into 2 cuts, `> 3.2s` split into 3 cuts, and opening 4s segmented into rapid hook cuts), while ensuring TTS synthesizes only once per unique clause (`isContinuationSubCut` in `engine/tts.js`).
- **1-Pass Static Assembly (`assembleStaticCuts`):** Compiles timed still frames via `ffconcat version 1.0` muxed directly with the master voiceover WAV, with deterministic `finally`-block cleanup of temporary concat manifests.

### 8.4. Vertical 9:16 Shorts Extraction (`./videogen shorts`)
Extracts vertical highlight clips from a 16:9 master video (`engine/shorts.js`):
- **Cinematic Blur Canvas (1080×1920):** Blurred full-bleed background (`boxblur=luma_radius=35:luma_power=3`), centered 16:9 foreground (`1080×608`) with accent separators, and ASS overlays for top badge/hook titles and bottom CTA banners.

### 8.5. Thumbnail Generation Hygiene (`./videogen thumb`)
- Generates 16:9 candidate thumbnails via Google Flow Image Mode (`engine/thumbnail.js`) and upscales outputs to 1080p.
- **Negative Prompt Distinction:** Keep watermark/logo/artifact exclusions (`NO WATERMARK, NO LOGO`) in all prompts, while omitting `NO TITLE BANNER` / `NO TOP HEADER` on thumbnail prompts if your custom channel thumbnail prompt intentionally includes headline typography.

### 8.6. Opt-In 3D Base Reference Engine & Forma Parametric Assets (`./videogen asset3d`, `./videogen previz`)
- **Forma 3D Adapter (`engine/forma.js`):** Compiles Forma-Pipe expressions or `.forma`/`.pipe` files into watertight `.glb` meshes via `FORMA_BIN` → `forma` → `forma-3d` → `sculta` → `sculta-3d` → `npx -y forma-3d` (resolving Windows `.cmd` shims directly to Node JS entrypoints without shell execution). Supports `--out`, `--preview[=path]`, `--view` (`quad|front|back|right|left|top|iso`), `--size` (`64..2048`), `--unit` (`m|cm|mm|um|in|ft`), `--name`, and `--force`, with deterministic MD5 caching in `assets/3d/_cache/` (including preview `view`/`size` invalidation).
- **Headless Blender Previz (`engine/previz.js` + `engine/blender_templates/universal_previz.py`):** Discovers Blender via `BLENDER_BIN` → `blender` on `PATH` → macOS app bundle / Windows & WSL Program Files (highest version first). Renders declarative `shot.previz` blocks into `renders/<episode>/previz/<shot_id>_previz.mp4` (`clay` via `BLENDER_WORKBENCH` with Cycles CPU fallback; `lit` via headless Cycles CPU 3-point rig; `wireframe` overlay). Automatically compiles inline `forma_pipe`/`forma_file` assets, supports `.glb`/`.gltf`/`.obj`/`.fbx`/`.stl` imports, procedural primitives (`humanoid_mannequin`, `cube`, `sphere`, `cylinder`, `cone`, `plane`, `torus`), object `motion` (`to_pos`, `to_rot`, `to_scale`), Track-To camera rigs (`static`, `orbit`, `dolly_in`, `dolly_out`, `pan_left`, `pan_right`, `crane_up`, `flythrough`, `cutaway`, custom `keyframes`), and optional `export_keyframes` (`_start.png`/`_end.png`) and `export_depth` (`_depth.mp4`).
- **Google Flow Media Reference Bridge (`engine/flow.js` & `engine/board.js`):** Shots with `"reference_video": "auto"` (resolving `renders/<episode>/previz/<shot_id>_previz.mp4`), `"reference_video": "<path>"`, or typed `"ingredients": [{ "type": "video"|"image"|"character", "path"|"name": "..." }]` (`.mp4`/`.mov`/`.webm` for video; `.png`/`.jpg`/`.jpeg`/`.webp` for image) auto-enable `flow_mode: "ingredients"`. Local `path` entries always upload fresh file content via CDP `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles` (existing Flow library items are attached via `{ type, name }`), wait for transcoding completion, and invalidate Flow render caches whenever the local reference file changes. Use `./videogen render <storyboard.json> --with-previz` to run 3D previz and Flow in one command, and `./videogen board` to inspect `3D PREVIZ` cards and compare `Final | 3D Previz` side by side.

---

## 9. Multi-Platform CDP Uploader Contract, Batch Loop & Archival

### 9.1. Supported Uploaders & Invocation
```bash
# YouTube Studio (fail-closed channel ID verification; direct upload defaults to unlisted unless youtube.visibility or --schedule is set; run/loop default to private)
./videogen upload storyboards/<project>.json [--channel <id_or_alias>] [--schedule "DD/MM/YYYY HH:mm"]

# Meta Business Suite (Facebook Reels)
./videogen facebook storyboards/<project>.json [--draft] [--schedule "DD/MM/YYYY HH:mm"]

# TikTok Studio
./videogen tiktok storyboards/<project>.json [thumbnail.jpg] ["caption"] [--schedule "DD/MM/YYYY HH:mm"]
```

### 9.2. Strict YouTube Channel Routing & Fail-Closed Lock
- Navigating to bare `https://studio.youtube.com` can redirect to a Google account's default personal channel instead of the target brand channel.
- **Contract (`engine/config.js` & `engine/youtube_uploader.js`):**
  1. Target channels are specified via storyboard (`youtube.channel` / `youtube.channel_id` / top-level `channel`) or CLI (`--channel <id_or_alias>`), and aliases are resolved via private `.env` `YOUTUBE_CHANNELS_JSON='{"alias":"UC..."}'` in `engine/config.js` (`resolveChannelUrl`).
  2. The uploader navigates explicitly to `https://studio.youtube.com/channel/${channelId}` and verifies `curUrl.includes(targetCid)` before opening the upload modal.
  3. **Fail-Closed:** If the browser URL does not match `targetCid` after navigation, the uploader aborts with an error rather than uploading to the wrong channel.
  4. **Positive Completion Verification:** Both YouTube and Facebook uploaders require positive post-publish confirmation (`finalUrl` + `videoId` on YouTube; `confirmed: true` on Facebook) before reporting success.

### 9.3. CDP Navigation, Dialog Hygiene & Prechecks Bypass
- **Dirty-State Dialogs:** Uploaders listen for `Page.javascriptDialogOpening` and accept `beforeunload` confirmation prompts when navigating away from dirty upload forms.
- **Diagnostic Screenshots:** Unexpected modals trigger `captureDiagnosticScreenshot` (CDP `Page.captureScreenshot` with `chrome-devtools-axi` fallback, respecting `CHROME_DEVTOOLS_AXI_SESSION`).
- **YouTube Prechecks Warning Auto-Bypass:** After clicking `#done-button`, `engine/youtube_uploader.js` waits for `ytcp-prechecks-warning-dialog` (shown when preliminary checks are still running) and clicks `#secondary-action-button` ("Publish anyway") so uploads do not stall in Draft state.
- **Daily Upload Quota:** New YouTube channels may hit daily upload limits; when encountered, schedule remaining uploads after the 24-hour quota reset or enable Advanced Features verification in YouTube Studio.

### 9.4. Continuous Batch Production Loop (`./videogen loop`)
```bash
# Process specific storyboards sequentially
./videogen loop storyboards/proj_01.json storyboards/proj_02.json

# Process all storyboards in storyboards/*.json
./videogen loop

# Production-only (render + voice + assemble, skip publishing)
./videogen loop --no-upload

# Save uploads as drafts
./videogen loop --draft
```
Batch execution reports `success: false` if any requested publication step fails, and marks items `productionOnly: true` when `--no-upload` is specified.

### 9.5. Post-Production Archival & Workspace Hygiene (`./videogen archive`)
Configure external archive destinations in your local `.env`:
```bash
DEST_ORIGINAL=/path/to/archive/original
DEST_FINAL=/path/to/archive/final
```
Run:
```bash
./videogen archive storyboards/<project>.json
```
Migrates raw clips, synthesized voiceovers, storyboard backups, and final master videos to external storage and cleans temporary local directories (`renders/`, `audio/`, `output/`).

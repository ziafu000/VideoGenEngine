# VideoGenEngine — Technical Pipeline Reference

Technical reference for the **VideoGenEngine** open-source video production backend, covering headless API & browser CDP adapters, local neural TTS (`chatterbox`, `vieneu` CUDA/ONNX, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`), Timeline Prompting, FFmpeg single-pass compositing, and multi-platform CDP uploaders.

> **Core Backend vs. User Channel Workspace Boundary:** VideoGenEngine is a 100% generic, parameter-driven backend. All private channel IDs, channel aliases, storyboards, scripts, voice samples, BGM tracks, logos, art-style guides, and `.env` configurations live exclusively in your gitignored local workspace (`storyboards/`, `assets/`, `.env`) and are never tracked in this repository.

---

## 1. System Components & Architecture

### 1.1. Unified Provider Registry & Visual Engine (`engine/providers/`, `engine/flow.js`)
- Visual generation (`image`, `video`, `character_sheet`) and `llm` text/vision contracts are routed through a zero-dependency **Unified Provider Registry** (`engine/providers/`):
  - **`google-flow` (Default, Chrome CDP):**
    - **Video Mode:** Defaults to **`Omni 1.2 Flash`** (`omni-1.2`), supporting data-driven catalog aliases (`Omni 1.1 Flash`, `Veo 3.1 - Lite`, `Veo 3.1`) and arbitrary pass-through model labels, 3s–15s slider or 4s/6s/8s/10s clip durations, 16:9 or 9:16, optional Video → Ingredients (`flow_mode: "ingredients"`) with exact `@Character` chip matching and CDP media upload (`reference_video` or typed `ingredients[]`), and Cloud AI 1080p Super-Resolution (with 720p direct CDN fallback).
    - **Image Mode:** Defaults to **`Nano Banana 3`** (`nano-banana-3`; 100% backward-compatible with `Nano Banana Pro`, `Nano Banana 2.1`, `Nano Banana 2 Lite`), with automated generic model selection & exact active-model preflight (`ensureFlowSettings`), aspect-ratio dropdown/radio support, in-browser Base64 extraction over CDP (preferring the original-size `=s0` file and falling back to the tile preview if unavailable), and MD5 deduplication.
    - **Manual editor required:** Automation drives Flow's manual editor. When the full-screen "new Flow Agent" experience is showing, preflight switches off **Settings → General → Use new Flow Agent** (an account preference that stays off). When the manual editor opens with the in-prompt `<flow-agent-mode-switch>` on (which mounts `<flow-creative-agent-prompt-box>` and hides `.settings-trigger-button`), preflight toggles that switch off directly and waits for the manual settings trigger to reappear without entering the full-screen Settings flow.
    - **Upload consent:** Flow may ask the account owner to accept upload-rights terms before taking a local video or image reference. The engine never accepts it for you: it stops with a `[Flow Preflight Error]`. Upload any file once by hand, choose "I agree, don't show again", and rerun.
    - **Downloads:** A `1080p` result is accepted only when the downloaded file really is at least 1080 pixels on its short side.
    - **Anti-Ban Pacing & Fail-Closed Circuit Breaker:** Applies bounded random jitter (`FLOW_JITTER_MIN_MS`–`FLOW_JITTER_MAX_MS`, default `4000`–`12000` ms) between prompt submissions and tab/project switches, and enforces `FlowCircuitBreaker` (`engine/flow.js` + `engine/jev.js`): halts immediately on CAPTCHA, human verification, rate-limit / HTTP 429, or visible `<flow-credit-banner>`, or after `FLOW_CIRCUIT_BREAKER_THRESHOLD` consecutive policy refusals (default `2`, reset on any successful turn). Never solves, clicks through, waits out, or bypasses CAPTCHA or human-verification gates.
  - **`gateway` (Optional, Zero-Dep Node 20 `fetch`):** OpenAI / LiteLLM / Vercel AI Gateway / OpenRouter compatible HTTP adapter supporting `POST /v1/images/generations`, async submit+poll video (`/v1/videos/generations`), and `POST /v1/chat/completions` (text + multimodal vision). Configured via `VIDEOGEN_GATEWAY_URL` (`https://` or loopback `http://127.0.0.1` / `localhost` only) and `VIDEOGEN_GATEWAY_API_KEY` (never logged or hashed).
  - **`comfyui` (Local Workflow API, Zero Runtime Dependencies):** `engine/providers/comfyui.js` supports loopback-only ComfyUI API graphs (native Node fetch, no paid calls or CDP), with `COMFYUI_URL` defaulting to `http://127.0.0.1:8188`. Set `COMFYUI_WORKFLOW` or a local storyboard/shot `comfyui_workflow` path; the adapter fills `{{prompt}}` and optional typed placeholders documented in README. Submit `POST /prompt` once, poll `GET /history/<prompt_id>` within the deadline, and fetch one saved PNG or MP4 using `GET /view`; select `comfyui_output_node` if multiple nodes save media. Reject redirects, invalid/oversize outputs and ambiguous results; apply atomic output writes and snapshot graph content in the render cache key. User supplies all required nodes/models; no automated installs.
  - **`open-media` (Zero-Config, Keyless Stock B-Roll — `engine/providers/open_media.js`):** Zero-dependency Node 20 `fetch` stock photo & video provider (`isPaid: false`, `requiresBridge: false`, `capabilities: { image: true, video: true }`) querying NASA Image & Video Library (`nasa`), Wikimedia Commons (`wikimedia`, sending a neutral `User-Agent`), and Internet Archive (`archive`) in default `auto` order (`nasa` → `wikimedia` → `archive`). Supports keyword search (cleaning prompt guardrails automatically) and deterministic pinned asset IDs (`shots[].open_media_id` or `model`: `nasa:<nasa_id>`, `wikimedia:File:<name>`, `archive:<identifier>`). Enforces a strict fail-closed open-license allowlist (`classifyOpenLicense`: Public Domain / NASA / US Government / CC0 / CC-BY; rejects missing, unknown, NC, ND, SA / ShareAlike, Fair use, or All rights reserved with `OPEN_MEDIA_NO_LICENSED_MATCH`), SSRF-safe HTTPS host & redirect validation, bounded download size (`VIDEOGEN_OPEN_MEDIA_MAX_BYTES`, default 200 MB), `ffprobe` validation with automatic FFmpeg codec normalization (non-MP4 `.webm`/`.ogv`/`.ogg`/`.mov` videos to H.264/AAC MP4; mismatched raster images to the target extension), and deterministic `<asset>.attribution.json` sidecars (cleaned up when overwritten by another provider or modality) propagated into `--stage-only` `metadata.json` (`attributions[]`).
  - **`gemini` (Optional, Zero-Dep Pure Headless Node 20 `fetch` — `engine/providers/gemini.js`):** Official Gemini Interactions + resumable Files API adapter (`requiresBridge: false`, `bridgeTabs: []`, zero Chrome CDP calls):
    - **Video (`gemini-omni-1.2-flash`, `v1`, `background: true`, `store: true`):** Supports T2V (`3–15s`, `360p`/`720p`/`1080p`/`4k`, `16:9`/`9:16`), `first_frame` (`3–15s`), `first_frame` + `last_frame` (`3–10s`), R2V reference images (max `6` across generation, editing, and prompt-based extension), R2V reference videos (new generation only: max `3` on `3–10s`, max `1` on `11–15s`), prompt-based extension (`extend_from` / `previous_interaction_id`, `3–10s` per turn up to `30s`, leaving `video_config.task` unset so reference images stay allowed), video editing (`source_video` / `video`, local source `<= 10s`), optional FFmpeg `strip_audio: true` pre-processing (`-an`) with guaranteed cleanup, natural-language media binding (never emitting deprecated `<FIRST_FRAME>`/`<IMAGE_REF_N>`/`[# Sources ...]` tags), and best-effort remote Files API cleanup (`DELETE /v1beta/{file.name}`) in `finally`.
    - **Regional Restriction Fail-Closed:** Uploading videos to Gemini for edits, extensions, or references is unavailable in the EEA, Switzerland, the United Kingdom, and some US states. If an interaction completes with `total_output_tokens === 0` or missing video output, the adapter fails closed with `GEMINI_REGIONAL_OR_EMPTY_OUTPUT` (`regionalRestricted: true`, `fatal: true`) and never writes corrupt/empty MP4 files.
    - **Image (`gemini-nano-banana-3` default, `gemini-nano-banana-2.1`, `gemini-3.1-flash-lite-image`):** Uses `v1` by default and automatically opts in to `v1beta` when using `background` (e.g. `"transparent"`), `mime_type: "image/png"`, `"8K"`, `image_config.task` (`"upscale"`/`"svg_layering"`), or hard-mask `annotations`. Explicitly omits `max_output_tokens` on Nano Banana models.
    - **LLM (`gemini-helium` default, `gemini-4-neon`, `gemini-4-carbon`):** Text and multimodal vision over `POST /v1/interactions` with symlink-safe local image containment and byte limits.
    - **Security & Configuration:** Reads `GEMINI_API_KEY` (sent exclusively via `x-goog-api-key` HTTP header, never in URL query strings or logs), locks default base URL to `https://generativelanguage.googleapis.com` (loopback override allowed only via explicit test injection), and honors `GEMINI_API_TIMEOUT_MS` (default `600000`, up to `1200000`), `GEMINI_API_POLL_INTERVAL_MS` (default `5000`), `GEMINI_FILE_POLL_INTERVAL_MS` (default `min(2000, pollIntervalMs)`), `GEMINI_API_MAX_RETRIES` (default `3`), `GEMINI_API_MAX_MEDIA_BYTES` (default `250 MB`), and `GEMINI_API_MAX_VISION_BYTES` (default `20 MiB`). Core runtime deliberately excludes private-API reverse-engineering tools (e.g. `reverse-api-engineer`); Chrome CDP remains the sole user-owned bridge for Flow and studio uploaders.
- **Audio Separation:** Prompts instruct Flow to produce pure diegetic sound effects (`AUDIO: SFX ONLY`) with zero speech or burned-in text.

### 1.2. Modular TTS Provider Registry & Voiceover Architecture (`engine/tts_providers/`)
VideoGenEngine routes all TTS synthesis through a zero-dependency **TTS Provider Registry** (`engine/tts_providers/` exporting `registerTtsProvider()`, `getTtsProvider()`, `listTtsProviders()`, `resolveTtsProvider()`, `buildMissingTtsDepError()` — single metadata source for `./videogen providers --json` and `./videogen plan --json`). Configured via `voice.provider` (`auto`, `vieneu`, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, `none`, or custom registered adapters; legacy unset default remains `vieneu`; `kokoro` now routes directly to the native Kokoro-82M adapter instead of redirecting to `f5-tts`, while `f5`/`f5tts` remain aliases for `f5-tts`). Optional local Python dependencies are split per engine under `requirements/` (`requirements/chatterbox.txt`, `requirements/vieneu.txt`, `requirements/vieneu-onnx.txt`, `requirements/omnivoice.txt`, `requirements/qwen3-tts.txt`, `requirements/kokoro.txt`, `requirements/f5-tts.txt`), and Python resolution follows `<ENGINE>_PYTHON` > `VIDEOGEN_TTS_PYTHON` > legacy `VIENEU_PYTHON` (for `f5-tts`) > system Python (`config.resolveTtsPython`). Missing local dependencies fail closed with structured JSON-serializable `TTS_MISSING_DEP` errors (`missing_package`, `install_cmd`, `env_var`, `fallback_suggestion`), and SHA-256 cache keys incorporate resolved `provider`, `model`, `backend`/`device`, `voice`/`speaker`, `language`/`lang_code`, and `voice_design`/`instruct`.

- **Mode A — Local Neural TTS (`vieneu`, `engine/vieneu_engine.py`, Apache-2.0):**
  - Synthesizes **48 kHz** Vietnamese/English audio locally via **`--backend cuda|onnx|auto`** (`voice.settings.backend` / `VIENEU_BACKEND`): uses PyTorch CUDA when available and torch-free ONNX Runtime on CPU-only machines (fails closed if `--backend cuda` is explicitly requested without CUDA).
  - **Sampling Temperature & Watermarking:** `temperature: 0.4`–`0.5` sharpens articulation; `apply_watermark` defaults to `true` (configurable per private profile).
  - **Profile Resolution Order (VieNeu only):** `assets/voice_profiles.json` (private, gitignored) → `engine/voice_profiles.json` (private, gitignored) → `engine/voice_profiles.example.json` (runtime stock fallback).

- **Mode B — Local Expressive English GPU TTS (`chatterbox`, `engine/tts_providers/chatterbox_engine.py`, MIT):**
  - Chatterbox-Turbo (~350M params, ~1.5–2.2 GB VRAM FP16, CPU fallback) supporting `--batch-json`, optional 5s zero-shot voice cloning via `voice.ref_audio` (`CHATTERBOX_REF_AUDIO`), intact paralinguistic tags (`[laugh]`, `[chuckle]`, `[cough]`), isolated `CHATTERBOX_CACHE_DIR`, deterministic atomic WAV/MP3 output, exact `ffprobe` duration reporting, and anti-doubling MD5 uniqueness guard.

- **Mode C — Local Multilingual 600+ Languages & Voice Design (`omnivoice`, `engine/tts_providers/omnivoice_engine.py`, Apache-2.0):**
  - Powered by `k2-fsa/OmniVoice` with configurable checkpoints via `voice.model` or `OMNIVOICE_MODEL` (default `k2-fsa/OmniVoice`; supports fine-tunes such as `splendor1811/omnivoice-vietnamese`), optional zero-shot cloning (`voice.ref_audio` + optional `voice.ref_text`), natural-language Voice Design (`voice.voice_design` / `voice.instruct`), `--language`, `--speed`, isolated `OMNIVOICE_CACHE_DIR`, atomic output, and MD5 anti-doubling guard.

- **Mode D — Local Voice Design, CustomVoice & Cloning (`qwen3-tts`, `engine/tts_providers/qwen3_tts_engine.py`, Apache-2.0):**
  - Configurable `Qwen3-TTS` checkpoints via `voice.model` or `QWEN3_TTS_MODEL` (default `Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice` ~2.5–3.5 GB VRAM local; supports `0.6B`/`1.7B` `CustomVoice`, `Base`, and `VoiceDesign` checkpoints), preset speakers (`voice.speaker`), Voice Design / style instructions (`voice.instruct` / `voice.voice_design`), zero-shot cloning (`voice.ref_audio` + `voice.ref_text`), and isolated `QWEN3_TTS_CACHE_DIR`.

- **Mode E — Local 0-VRAM CPU Fallback (`kokoro`, `engine/tts_providers/kokoro_engine.py`, Apache-2.0):**
  - Lightweight 82M-param Kokoro-82M running fast on CPU (`device: "cpu"` default, 0 VRAM; optional CUDA) with built-in voice IDs (`voice.voice`, default `af_heart`), automatic `lang_code` mapping from `voice.language` (`en`/`en-us` → `a`, `en-gb` → `b`, etc.), configurable `--speed`, and isolated `KOKORO_CACHE_DIR`. Replaces the legacy `kokoro -> f5-tts` alias redirect.

- **Mode F — Local Zero-Shot Voice Cloning (`f5-tts`, `engine/f5_engine.py`, MIT):**
  - Powered by F5-TTS DiT + Vocos 24 kHz vocoder running offline on local CUDA GPU or CPU (zero API cost; retains `f5`/`f5tts` aliases).
  - **Reference Audio & Transcript:** Configured via storyboard `voice.ref_audio` / `voice.ref_text` / `voice.speed` with fallback to `F5_REF_AUDIO` / `F5_REF_TEXT` / `F5_SPEED` environment variables (defaults to `assets/voices/reference_voice.wav`; `f5-tts` does not read `assets/voice_profiles.json`).
  - **Speed, Silence Trimming, Pronunciation Dict & Studio EQ:** Configurable `speed`, 2-tier natural pause padding (`80ms` intra-clause, `220ms` sentence-end, `5ms`/`10ms` micro-fades), optional `assets/pronunciation_dict.json`, broadcast EQ chain (70 Hz HPF, 250 Hz +1.2 dB, 3.5 kHz +1.5 dB, 10 kHz +2.0 dB), and exact `ffprobe` duration sync.

- **Mode G — Automatic Routing (`provider: "auto"`) & Optional Browser CDP (`elevenlabs`, `engine/tts_providers/elevenlabs.js`):**
  - **`provider: "auto"`:** Selects the best ready/recommended TTS provider from `voice.language` + hardware + local Python/CDP probes (`vi` → `vieneu`; `en` GPU → `chatterbox`; `en` CPU → `kokoro`; `zh` → `qwen3-tts`/`f5-tts`; `multi` → `omnivoice` on GPU or `kokoro` on CPU). When `voice.provider` is omitted, preserves the legacy `vieneu` default deterministically.
  - **`elevenlabs`:** Operates on an authenticated ElevenLabs tab via inline `storyboard.voice_profiles`, `previousHistoryId` polling, `quota-axi` preflight, and MD5 anti-doubling assertions.

### 1.3. Post-Production & Audio Mixing (FFmpeg / HyperFrames)
- **Unified Storyboard Assembly (`assembleStoryboard` in `engine/compositor.js`):** Shared orchestration entrypoint used by `./videogen assemble`, `./videogen run`, and `./videogen loop`. Sanitizes storyboard/shot identifiers with path-containment checks, fails closed by default when required shot media is missing (`--allow-partial` opts in to skip missing shots), and routes across three assembly modes:
  - **Static Image-Cut Assembly (`assembleStaticCuts`):** Compiles timed static frames via FFmpeg Concat Demuxer (`ffconcat version 1.0`) for explicit static-cut storyboards and `render_mode: "image"` / `visuals.engine: "image_mode"` storyboards (unless silent-cinema or explicit motion pacing / `motion_effect` is requested).
  - **Silent-Cinema Mode (`mode: "cinema_silent"`, `tts: false`, or `voice.provider: "none"` / `TTS_PROVIDER=none`):** Skips TTS, stitches clips (converting still images via Ken Burns Motion Stills when needed) with configurable `xfade_duration` transitions, mixes Flow SFX + BGM, and renders optional Unicode `title_card` (with optional transparent RGBA PNG `logo_path`, `logo_height`, `logo_gap`, and translucent `scrim` / `scrim_opacity`) and `closing_card` overlays.
  - **Single-Pass Video Compositor (`compositeVideo`):** Stitches video clips (or Motion Stills fallback) using the FFmpeg Concat Filter (re-indexing PTS across divergent MP4 timebases), scales to target resolution, mixes multi-track audio, and burns optional `libass` hardsubs in a single pass.
- **9:16 Clip & HyperFrames Motion Overlay (`engine/podcast_clipper.js`):** Crops any source video into 1080×1920 segments and renders a clean ASS variant and/or a data-driven HyperFrames motion-overlay variant driven strictly by `spec.scenes`.
- **Integrity Verification:** Mandatory MD5 checksum assertions reject duplicate video clips or duplicate voice tracks prior to master output.

### 1.4. System One AI Decider (TypeSafe Jev)
- Integrates TypeSafe Jev (`jev-latest`, `engine/jev.js`) with graceful DOM heuristic fallbacks when `TYPESAFE_API_KEY` is unset:
  - **Pre-flight Prompt Screening (`noul`):** Evaluates policy risk before submission.
  - **Fast Policy Refusal Exit (`choice`):** Detects Google Flow refusals in 5–10s instead of waiting out 180–240s timeouts.
  - **Cloud 1080p Upscale Monitoring (`classify`):** Detects upscale queue errors in ~70ms and triggers clean 720p CDN fallback.
  - **Fail-Closed Circuit-Breaker Signals (`detectCircuitBreakerSignal`, `obstacle`):** Maps CAPTCHA, human-verification, rate-limit / HTTP 429, and `<flow-credit-banner>` signals to an immediate `action: "halt"` (with DOM/heuristic detection first and passive reCAPTCHA privacy-footer scrubbing) and counts policy refusals against `FLOW_CIRCUIT_BREAKER_THRESHOLD`.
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
  npm install -g quota-axi
  ```

### 2.2. Port Architecture & Starting the Bridge
- **Headless & Selective Bridge Preflight:** Orchestration commands (`render`, `voice`, `character`, `thumb`, `run`, `loop`) call `bridge.ensureBridge({ tabs })` only when a render or TTS step needs the render Chrome browser, opening only the required tabs derived from `provider.requiresBridge` / `provider.bridgeTabs` and `tts.ttsProviderRequiresBridge()`. Upload commands (`upload`, `facebook`, `tiktok`) and upload-only `run`/`loop` invocations do **not** call `bridge.ensureBridge()`; when publishing via CDP they run `cdp.assertCdpPublishIsolation()` and connect directly to the isolated publish Chrome instance, and when `--stage-only` is passed they skip both `assertCdpPublishIsolation()` and CDP publishing.
- **Isolated Render vs. Publish CDP Contexts (`engine/config.js`, `engine/cdp.js`):**
  - **Render context** (Google Flow, ElevenLabs): `CDP_RENDER_HOST`, `CDP_RENDER_PORT` (default `9223`; backward-compatible fallback to legacy `CDP_PORT`), `CDP_RENDER_PROFILE` (fallback `CHROME_PROFILE_DIR`), and `CDP_RENDER_USER_DATA_DIR` (fallback `CHROME_USER_DATA_DIR`).
  - **Publish context** (YouTube Studio, Meta Business Suite / Facebook Reels, TikTok Studio): `CDP_PUBLISH_HOST`, `CDP_PUBLISH_PORT` (default `9224`), `CDP_PUBLISH_PROFILE`, and `CDP_PUBLISH_USER_DATA_DIR` (deliberately never inherits legacy `CDP_PORT`, `CHROME_PROFILE_DIR`, or `CHROME_USER_DATA_DIR`).
  - **Fail-Closed Isolation Preflight (`verifyCdpIsolation` / `assertCdpPublishIsolation`):** Both `./videogen doctor` and every CDP uploader fail closed if render and publish share a TCP port, normalized profile, or normalized `user-data-dir`, or if a reachable render CDP browser hosts any publish route (`studio.youtube.com`, Meta Business Suite / Facebook Creator, or TikTok Studio). `./videogen bridge status` reports both render and publish endpoints plus the live isolation status.
- **Windows Native / macOS / Linux Native:** `./videogen bridge` connects to or launches the **render** Chrome instance directly on `http://127.0.0.1:9222` when `CDP_RENDER_PORT` uses its default and `CDP_PUBLISH_PORT !== 9222` (otherwise uses `CDP_RENDER_PORT`). Launch a separate Chrome instance for publishing on `CDP_PUBLISH_PORT` (default `9224`) with a distinct `--user-data-dir` and profile.
- **WSL2 (Optional):** `./videogen bridge` launches Windows render Chrome bound to `127.0.0.1` (default port `9222`, shifting away if needed to avoid colliding with `CDP_RENDER_PORT` or `CDP_PUBLISH_PORT`) and runs `engine/cdp_proxy.js` forwarding `CDP_RENDER_PORT` to that launch port (default `9223 -> 9222`), strictly restricted to loopback (`127.0.0.1`, `::1`), WSL (`172.16.0.0/12`), and the auto-detected primary WSL2 default-route guest IP in `CDP_ALLOWED_CLIENTS` (skipping virtual container bridges such as `docker*` and `br-*`). `config.toWinPath()` translates paths transparently when invoking Windows executables from WSL2 and returns native paths on `win32`/`darwin`/native Linux.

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

Every production is driven by a single declarative JSON storyboard validated against the canonical JSON Schema Draft 2020-12 (`examples/storyboards/schema_v2.json`) and zero-dependency runtime validator (`engine/storyboard_validator.js`). Start from `examples/storyboards/hello_world_offline.json` (runnable offline with zero API keys or Chrome), `examples/storyboards/universal_template.json`, or `examples/storyboards/template_short_9x16.json` inside your private `storyboards/<project_id>.json` directory:

```json
{
  "project": {
    "id": "sample_project_01",
    "title": "Sample Production Title",
    "series": "Sample Series",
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
| `geometry.resolution` / `resolution` | `"360p"`, `"720p"`, `"1080p"`, or `"4k"` (`google-flow` defaults to `"1080p"` Cloud Super-Resolution / `"720p"` Direct CDN; `gemini` Omni 1.2 supports `"360p"`–`"4k"`) |
| `provider` / `visuals.provider` / `project.model` / `visuals.image_model` | Provider (`"google-flow"`, `"gateway"`, `"gemini"`, `"comfyui"`, `"open-media"`, or `"offline"`) and model ID or `<provider>/<model>` string (defaults: `google-flow/omni-1.2` for video, `google-flow/nano-banana-3` for image; `gemini` defaults to `gemini-omni-1.2-flash` / `gemini-nano-banana-3` / `gemini-helium`; `open-media` defaults to `auto` (`nasa` → `wikimedia` → `archive`) or accepts pinned IDs; `"offline"` skips remote visual rendering for local stills/clips; backward-compatible with `"Omni 1.1 Flash"`, `"Nano Banana Pro"`, `engine: "nano_banana_pro"`). |
| `flow_project_url` | Optional Google Flow project URL opened before rendering or character creation |
| `flow_mode` | Optional `"ingredients"` to enable Video → Ingredients mode (auto-enabled when a shot defines `reference_video` or typed `ingredients[]`) |
| `characters[]` | Optional character asset specs (`name`, `portrait_prompt`, `body_prompt`, `description`, `reference_character`) created via `./videogen character` |
| `previz` | Optional storyboard-level 3D previz defaults (`style`, `environment`, `device`, `denoise`, `samples`, `fps`, `seed`, `backdrop_color`, `grade`, `timeout_ms`, `resume`, `export_keyframes`, `export_depth`, `camera`, `ground`) inherited by shots with a `previz` block |
| `mode` / `tts` | Set `mode: "cinema_silent"`, `tts: false`, or `voice.provider: "none"` to skip TTS and assemble with `xfade_duration`, SFX/BGM mix, and Unicode/logo `title_card` / `closing_card` overlays |
| `voice` / `voice_profiles` | Provider (`auto`, `chatterbox`, `vieneu`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, `none` — see [§1.2](#12-modular-tts-provider-registry--voiceover-architecture-enginetts_providers)); `vieneu` supports `voice.settings.backend` (`auto`\|`cuda`\|`onnx`) and `voice.profile` from `assets/voice_profiles.json`, `chatterbox` supports optional `voice.ref_audio`/`model`/`device`, `omnivoice` supports `voice.model`/`voice_design`/`instruct`/`ref_audio`/`language`/`speed`, `qwen3-tts` supports `voice.model`/`speaker`/`instruct`/`voice_design`/`ref_audio`/`ref_text`, `kokoro` supports `voice.voice`/`lang_code`/`speed`/`device`, `f5-tts` reads `voice.ref_audio`/`ref_text`/`speed`/`studio_eq`, and `elevenlabs` reads inline `voice_profiles` |
| `subtitles` / `hardsub` | `hardsub: false` for clean footage, or `hardsub: true` with `bouncy_neon` / `dual_zone_cinema` presets |
| `audio_mix` | Independent bus gains (`voice_volume`, `sfx_volume`, `bgm_path`, `bgm_volume`, optional `bgm_start_sec` defaulting to `0`; set `bgm_volume: 0` to disable BGM) and optional 2-pass loudness normalization (`normalize`: `true` or `{ enabled, target_lufs, true_peak_dbtp, lra }`) |
| `distribution` | Publish routing (`mode`: `"stage_only"` — automatically respected by `./videogen run` / `./videogen loop` unless `--platform` is explicitly passed — or `"cdp_upload"`; `targets`: array of non-empty platform strings such as `["youtube", "facebook", "tiktok"]` or `["stage_only"]`; optional `schedule`) |
| `youtube` / `facebook` / `tiktok` | Target channel alias/ID (`youtube.channel`), title, description, caption, visibility (defaults to `unlisted` in direct `./videogen upload`, `private` in `./videogen run` / `./videogen loop`), and schedule (`DD/MM/YYYY HH:mm` or `YYYY-MM-DD HH:mm`; uploaders fail closed on invalid schedule strings) |
| `shots[]` | Ordered shot definitions (`id`, `duration_sec` / `duration`, `provider`, `model`, `image_model`, `video_model`, `open_media_id`, `aspect_ratio`, `ratio`, `resolution`, `first_frame`, `last_frame`, `strip_audio`, `extend_from`, `previous_interaction_id`, `source_video`, `video`, `characters`, `ingredients`, `reference_video`, `previz`, `dialogue_tier`, `dialogue`, `voice`, `prompt` / `flow_prompt` / `image_prompt`, `strategy`, `palette`) |

---

## 5. CLI Command Reference (`./videogen`)

See the [CLI Command Reference in README.md](README.md#-cli-command-reference-videogen) or run `./videogen --help` for the complete list of commands and flags.

---

## 6. End-to-End Pipeline Phases

### Phase 1: Discovery, Scaffolding & Zero-Side-Effect Preflight (SSOT)
- Inspect system health and all 6 capability domains with `./videogen doctor --json` and `./videogen providers --json` (presenting headless APIs `gemini`/`gateway`/`open-media` and the offline smoke test ahead of optional CDP).
- List bundled playbooks with `./videogen skills` or use `./videogen skills --json` for names, descriptions and absolute paths. Print one by name with `./videogen skills agent-onboarding`.
- Scaffold a canonical v2 starter storyboard non-interactively with `./videogen init --slug <slug> --lang <en|vi|multi> --visual <...> --tts <...> --aspect <...> --platforms <...> [--channel-preset assets/channels/<name>.json] --json` (copies `.env.example` -> `.env` ONLY when `.env` is absent; copy `examples/channel_preset.example.json` into gitignored `assets/channels/` for reusable channel defaults).
- For static image-cut explainers, `./videogen explainer <transcript.txt>` segments a transcript into semantic clauses, applies multi-cut pacing (`applyMultiImagePacing` in `engine/explainer.js`), and assigns visual strategy tags (`HOOK`, `LITERAL`, `METAPHOR`, `TITLE_CARD`, `SPLIT_SCREEN`, `POSE_CHURN`).
- Before spending API quota or render time, run `./videogen validate storyboards/<project>.json --json` and `./videogen plan storyboards/<project>.json --stage-only --json` to verify schema types, placeholders, local assets, narration WPS pacing, negative prompt guardrails (`CLEAN FOOTAGE ONLY... AUDIO: SFX ONLY`), channel aliases, env vars, and opt-in Python packages — optionally validating a single shot first via `./videogen render storyboards/<project>.json shot_01 --force`.

### Phase 2: Visual Rendering (`./videogen previz` / `./videogen render` / `./videogen character`)
- Optionally compiles Forma 3D props and renders headless Blender 3D previz clips (`./videogen previz`, or inline via `./videogen render --with-previz`; see [§8.6](#86-opt-in-3d-base-reference-engine--forma-parametric-assets-videogen-asset3d-videogen-previz)).
- Auto-creates `characters[]` on Flow `/character` if declared.
- Locks Flow UI settings, attaches `@Character` chips and local `video`/`image` references, runs Jev safety screening, and downloads verified media atomically (`.tmp` -> `ffprobe` validation -> rename) into `renders/<project>/` with required sidecar `.hash` validation incorporating prompt, resolution, aspect ratio, clip duration, flow mode, provider, model, and ingredient fingerprints.

### Phase 3: Voiceover Synthesis (`./videogen voice`)
- Runs configured provider via `engine/tts_providers/` (`auto`, `chatterbox`, `vieneu`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, or `none`), applies silence trimming/EQ where configured, caches outputs deterministically via SHA-256 sidecars (`.voice_<shotId>.hash`), writes audio atomically, and outputs per-shot or clause audio plus `audio/<project>/clause_timings.json` (input storyboard JSON is never mutated on disk unless `--write-back-durations` is explicitly passed).

### Phase 4: Subtitle Generation (`./videogen subs`)
- Compiles Dual-Zone Cinema ASS or bold high-visibility Shorts ASS (`libass`) plus matching `.srt` softsubs when `hardsub: true`; skipped when `hardsub: false` (word-highlighted captions & HyperFrames motion overlays are provided by `./videogen podcast-short`).

### Phase 5: Master Assembly, Pre-Upload QC & Visual QA (`./videogen assemble`, `./videogen qc`, `./videogen verify`)
- Validates unique MD5 checksums across video and audio inputs, composites master MP4 into `output/`, computes O(1)-RAM streaming SHA-256 artifact hashes for publication idempotency, and extracts verification frames with `./videogen verify <video> [timestamps...]`.
- **Deterministic Pre-Upload FFmpeg QC Gate (`engine/qc.js`, `./videogen qc <video.mp4> [--storyboard <path>] [--json]`):** Runs `ffprobe` container/stream/duration verification plus a single FFmpeg pass (`blackdetect=d=0.5:pix_th=0.10,freezedetect=n=-60dB:d=1.5` and, when audio exists, `silencedetect=n=-50dB:d=1`). Enforced automatically before live platform uploads (`run`, `loop`, `upload`, `facebook`, `tiktok`; bypass intentionally via `--skip-qc`) and mode-aware so silent-cinema (`tts: false` / `cinema_silent` / `voice.provider: "none"`) skips audio/silence failure checks and static-cuts/image-mode (`visuals.pacing: "static_cuts"`, `visuals.engine: "image_mode"`, `render_mode: "image"`) downgrades `freezedetect` to a warning.
- **Opt-In Downloads Sync:** Copying finished masters, Shorts, and thumbnails into `WIN_DOWNLOADS_DIR` is **disabled by default** (keeping headless servers and tests clean). Set `VIDEOGEN_SYNC_DOWNLOADS=1` in `.env` to opt in.
- **Lifecycle, Atomic Lockfiles & Bounded Timeouts:** `engine/lifecycle.js` acquires an atomic per-storyboard lockfile (`renders/.locks/<storyboardId>.lock` via `'wx'`, storing PID, hostname, token, and expiry) across `./videogen run`, `loop`, `render`, `voice`, and `assemble` (ref-counted for same-process re-entrancy; stale locks from a dead PID or expired past `VIDEOGEN_LOCK_STALE_MS`, default `3600000` ms, are reclaimed through an atomic `.reclaim` guard). It installs normal-exit and `SIGINT`/`SIGTERM` handlers to release owned locks and clean up tracked subprocesses, pooled CDP clients, and registered scratch directories, and enforces configurable timeouts (`VIDEOGEN_FFMPEG_TIMEOUT_MS`, `VIDEOGEN_FFPROBE_TIMEOUT_MS`, `VIDEOGEN_TTS_TIMEOUT_MS`, `VIDEOGEN_HYPERFRAMES_TIMEOUT_MS`, `VIDEOGEN_HTTP_TIMEOUT_MS`).

### Phase 6: Publishing, Local Staging & Archival (`./videogen upload`, `facebook`, `tiktok`, `archive`)
- Publishes or schedules via CDP by default, or exports a sanitized local bundle (`video.mp4`, `thumbnail.jpg`, `metadata.json` — including `attributions[]` when `open-media` assets were used) to `output/ready_to_publish/<channel>/<storyboardId>/` via `--stage-only` (`engine/stage.js`), and optionally archives assets out of the repo working tree.

---

## 7. The 6-Dimensional Parameter Matrix

Every video format is composed from 6 orthogonal parameter dimensions in storyboard JSON:

```
┌────────────────────────────────────────────────────────────────────────┐
│                   UNIVERSAL PARAMETER MATRIX (6D)                      │
├────────────────────────────────────────────────────────────────────────┤
│ 1. GEOMETRY    : aspect_ratio ("9:16"|"16:9"|"1:1"|"4:5") · resolution │
│ 2. TIMELINE    : shots_count (N) · duration_per_shot (4s|6s|8s|10s)    │
│ 3. VOICE       : provider (auto|chatterbox|vieneu|omnivoice|qwen3-tts| │
│                  kokoro|f5-tts|elevenlabs|none)                        │
│ 4. VISUALS     : provider (google-flow|gateway|gemini|open-media) · model │
│ 5. SUBTITLES   : hardsub (true|false) · bouncy_neon|dual_zone|clean    │
│ 6. AUDIO MIX   : 3-bus gain balance (voice_volume, sfx_volume, bgm)    │
└────────────────────────────────────────────────────────────────────────┘
```

1. **Geometry:** `aspect_ratio` (`"9:16"`, `"16:9"`, `"1:1"`, `"4:5"`) and `resolution` (`"360p"`, `"720p"`, `"1080p"`, or `"4k"` — `"1080p"` / `"720p"` on `google-flow`, `"360p"`–`"4k"` on `gemini`).
2. **Timeline:** `shots_count` × `duration_per_shot_sec` for video clips, or variable per-cut durations (`duration`) for static image-cut sequences (supporting rapid opening hooks, standard narrative cuts, and longer diagram/detail holds).
3. **Voice & Calibration:** `provider` (`"auto"`, `"chatterbox"`, `"vieneu"`, `"omnivoice"`, `"qwen3-tts"`, `"kokoro"`, `"f5-tts"`, `"elevenlabs"`, `"none"`), provider-specific voice config (see [§1.2](#12-modular-tts-provider-registry--voiceover-architecture-enginetts_providers)), `target_density_wps`, and engine settings (`model`, `backend`, `device`, `voice_design`, `instruct`, `speaker`, `voice`, `temperature`, `watermark`, `speed`, `studio_eq`).
4. **Visuals & Guardrails:** `provider` (`"google-flow"`, `"gateway"`, `"gemini"`, `"open-media"`, or `"offline"`), `model` / `image_model` (defaults: `Omni 1.2 Flash` / `Nano Banana 3`; `gemini` supports `gemini-omni-1.2-flash`, `gemini-nano-banana-3`/`2.1`/`3.1-flash-lite-image`, `gemini-helium`/`gemini-4-neon`/`gemini-4-carbon`; `open-media` supports `auto`, `nasa`, `wikimedia`, `archive`, and pinned `shots[].open_media_id`; backward-compatible with `Omni 1.1 Flash`, `Nano Banana Pro`, `Veo 3.1`, and legacy `engine` values), optional `@Character` chips or media references, and mandatory clean-footage negative guardrails.
5. **Subtitles & Typography:** `hardsub: false` (`clean`), `bouncy_neon` (bold high-visibility yellow Shorts ASS via `libass` + matching `.srt`), or `dual_zone_cinema` (Tier A bottom dialogue 34px + optional Tier B top HUD 28px, overridable via `subtitles.dialogueFontSize` / `protocolFontSize` / `dialogueMarginV` / `protocolMarginV`); word-highlighted captions & HyperFrames overlays live in `./videogen podcast-short`.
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
- **Automated Flow Settings Lock:** `ensureFlowSettings` in `engine/flow.js` verifies an open project editor (clicking `Dự án mới` / `New project` from `/` when needed) and locks Google Flow into Image mode, target aspect ratio, `x1` output count, and the resolved image model (default `Nano Banana 3`, backward-compatible with `Nano Banana Pro`) before each prompt batch, failing fast with discovered DOM options if the requested model is absent.
- **Multi-Image Clause Pacing (`applyMultiImagePacing` in `engine/explainer.js`):** Automatically splits longer spoken clauses into multiple sequential visual cuts (`<= 1.8s` kept as 1 cut, `> 1.8s` split into 2 cuts, `> 3.2s` split into 3 cuts, and opening 4s segmented into rapid hook cuts), while ensuring TTS synthesizes only once per unique clause (`isContinuationSubCut` in `engine/tts.js`). Custom scene overrides (`--scenes` or auto-discovered `storyboards/*_scenes.json`) are loaded strictly via `JSON.parse()` from `.json` files (non-`.json` / JS module paths are rejected).
- **1-Pass Static Assembly (`assembleStaticCuts`):** Compiles timed still frames via `ffconcat version 1.0` muxed directly with the master voiceover WAV, with deterministic `finally`-block cleanup of temporary concat manifests.

### 8.4. Vertical 9:16 Shorts Extraction (`./videogen shorts`)
Extracts vertical highlight clips from a 16:9 master video (`engine/shorts.js`):
- **Cinematic Blur Canvas (1080×1920):** Blurred full-bleed background (`boxblur=luma_radius=35:luma_power=3`), centered 16:9 foreground (`1080×608`) with accent separators, and ASS overlays for top badge/hook titles and bottom CTA banners.

### 8.5. Thumbnail Generation Hygiene (`./videogen thumb`)
- Generates 16:9 or 9:16 candidate thumbnails via the Unified Provider Registry (`engine/thumbnail.js` → `engine/providers/`, defaulting to `google-flow` / `Nano Banana 3`) and upscales outputs to Full HD (1920×1080 or 1080×1920).
- **Negative Prompt Distinction:** Keep watermark/logo/artifact exclusions (`NO WATERMARK, NO LOGO`) in all prompts, while omitting `NO TITLE BANNER` / `NO TOP HEADER` on thumbnail prompts if your custom channel thumbnail prompt intentionally includes headline typography.

### 8.6. Opt-In 3D Base Reference Engine & Forma Parametric Assets (`./videogen asset3d`, `./videogen previz`)
- **Forma 3D Adapter (`engine/forma.js`):** Compiles Forma-Pipe expressions or `.forma`/`.pipe` files into watertight `.glb` meshes via `FORMA_BIN` → `forma` → `forma-3d` → `sculta` → `sculta-3d` → `npx -y forma-3d` (resolving Windows `.cmd` shims directly to Node JS entrypoints without shell execution). Supports `--out`, `--preview[=path]`, `--view` (`quad|front|back|right|left|top|iso`), `--size` (`64..2048`), `--unit` (`m|cm|mm|um|in|ft`), `--name`, and `--force`, with deterministic MD5 caching in `assets/3d/_cache/` (including preview `view`/`size` invalidation).
- **Headless Blender Previz & Lookdev (`engine/previz.js` + `engine/blender_templates/universal_previz.py`):** Discovers Blender via `BLENDER_BIN` → `blender` on `PATH` → macOS app bundle / Windows & WSL Program Files (highest version first). Renders declarative `shot.previz` blocks into `renders/<episode>/previz/<shot_id>_previz.mp4` (`clay` via `BLENDER_WORKBENCH` with Cycles CPU fallback; `lit` via headless Cycles 3-point rig; `wireframe` overlay; `lookdev` via Cycles `OPTIX`/`CUDA` GPU with automatic CPU fallback, `OPENIMAGEDENOISE`, deterministic `seed`, and `AgX - Base Contrast`). Supports `environment` presets (`default`, `studio_light` with transparent RGBA shadow-catcher floor + warm/cool softboxes + negative-fill flags, `dark_lookdev` with dark studio floor + camera-invisible softbox strips + negative-fill flags, `grid` with procedural 0.5m technical grid), declarative PBR `asset.material` presets (`glass`, `brushed_metal`, `polished_chrome`, `anodized`, `coated_lens`, `matte`) or bounded numeric objects, per-part `.glb` `asset.part_materials` maps, multi-segment piecewise eased camera tracks (`distance`, `elevation_deg`, `angle_deg`, `lens_mm`, `target` formatted as `[[t_norm, value, easing?], ...]` using start-tagged segment easing where `easing` on point `i` controls segment `[i → i+1]` and defaults to `"ease_in_out"`, supporting `linear`/`ease_*`/`power2_*`/`power3_*`), multi-part asset reveals (`part_in`, `build_z`), isolated previews via `--still <N>` (`<shot_id>_still_<N>.png`) and `--frames <start:end>` (`<shot_id>_frames_<start>_<end>.mp4`) without touching full-shot cache, `--resume` (atomic frame writes into a hash-keyed cache cleaned up only after `ffprobe`-verified encode, keyframe/depth post-processing, and cache hash write), strict `#RRGGBB` `backdrop_color` RGB FFmpeg compositing, and structured `grade` presets (`neutral_ink`, `warm_studio`, `none`) or bounded numeric parameters (`rs`, `gs`, `bs`, `rm`, `bm`, `saturation`, `black_lift`). See `examples/storyboards/template_3d_lookdev_16x9.json`.
- **Fast CPU-Only Pre-Render 3D Geometric Sanity Check (`./videogen previz <sb> [shots...] --check [--json] [--check-samples=<N>] [--strict]`):** Stages the exact Blender scene in headless `--background --factory-startup` mode without rendering Cycles/EEVEE pixels (~1–2s CPU-only) and inspects sampled keyframes (default `3`: start, mid, end; configurable via `--check-samples=<N>`) plus dense camera motion steps for: (1) camera frustum / subject framing (behind camera, out-of-frame, near/far clip planes, partial/tiny framing), (2) ground/floor contact clearance (penetration below floor vs. floating above floor), (3) pairwise world-space AABB mesh overlap between distinct staged subjects (excluding utility ground/camera/target objects), and (4) camera motion discontinuity / abrupt position or rotation jumps. Emits structured JSON (`ok`, `summary`, `issues[]` with `shot`, `code`, `severity`, `frame`, `object`, `detail`, and `metrics`), exiting `0` on pass or warnings-only (`--strict` fails on warnings) and non-zero on errors or missing Blender.
- **Google Flow Media Reference Bridge (`engine/flow.js`):** Shots with `"reference_video": "auto"` (resolving `renders/<episode>/previz/<shot_id>_previz.mp4`), `"reference_video": "<path>"`, or typed `"ingredients": [{ "type": "video"|"image"|"character", "path"|"name": "..." }]` (`.mp4`/`.mov`/`.webm` for video; `.png`/`.jpg`/`.jpeg`/`.webp` for image) auto-enable `flow_mode: "ingredients"`. Local `path` entries always upload fresh file content via CDP `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles` (existing Flow library items are attached via `{ type, name }`), wait for transcoding completion, and invalidate Flow render caches whenever the local reference file changes. Use `./videogen render <storyboard.json> --with-previz` to run 3D previz and Flow in one command.

### 8.7. Opt-In 2-Pass Audio Loudness Normalization (`audio_mix.normalize`)
- **Atomic 2-Pass `loudnorm` (`engine/compositor.js`):** When `audio_mix.normalize` is enabled (`true` or `{ enabled: true, target_lufs: -14, true_peak_dbtp: -1.5, lra: 11 }`), `assembleStoryboard` (used by `./videogen assemble`, `run`, and `loop` across static-cuts, silent-cinema, and voiced modes), `compositeVideo`, and `compositeSilentCinema` measure integrated loudness via FFmpeg `loudnorm` Pass 1 (`measureAudioLoudness` with `-vn`), apply linear 2-pass normalization atomically with video stream copy (`applyLoudnessNormalization`), and re-measure/log `LUFS / dBTP / LRA` telemetry. Disabled by default for 100% backward compatibility.

### 8.8. Unified Provider Registry & 5-Level Model Override Chain (`engine/providers/`)
- **Strict 5-Level Override Precedence:** `CLI (--provider / --model / --image-model)` > `Shot (shot.provider / shot.model / shot.image_model / shot.video_model)` > `Storyboard (sb.provider / sb.model / sb.image_model / visuals.* / project.* / legacy engine)` > `.env (VIDEOGEN_DEFAULT_PROVIDER / VIDEOGEN_DEFAULT_VIDEO_MODEL / VIDEOGEN_DEFAULT_IMAGE_MODEL / VIDEOGEN_DEFAULT_LLM_PROVIDER / VIDEOGEN_DEFAULT_LLM_MODEL)` > `Default (google-flow + Nano Banana 3 / Omni 1.2 Flash; gateway + gpt-4o-mini for llm)`.
- **`<provider>/<model>` Routing:** Supports qualified references such as `google-flow/omni-1.2`, `google-flow/nano-banana-3`, `gemini/gemini-omni-1.2-flash`, `gemini/gemini-nano-banana-3`, `gemini/gemini-helium`, `gateway/openai/gpt-image-1`, `gateway/fal-ai/kling-v2`, and `open-media/auto`, allowing mixed providers inside a single storyboard.
- **Provider-Neutral Helpers & Adapter Contract (`engine/providers/helpers.js`):** Shared ingredient resolution, content-hash caching, `ffprobe` video verification, streaming/chunked MD5 hashing (`hashFileMd5Stream` / `hashFileMd5ChunkedSync`, delegated to `engine/lifecycle.js`), bounded HTTP retries with `AbortController` deadline clamping (`fetchWithRetry`: retries `429`/`502`/`503`/`504` and transient network errors while respecting `Retry-After` and overall `timeoutMs`, failing fast on `400`/`401`/`403`/`404`/`422`, fatal errors, and caller cancellations), and secret-redacted structured error taxonomy (`createProviderError`, `redactProviderSecrets`, `isFatalProviderError`) live in `engine/providers/helpers.js` (re-exported by `engine/flow.js` for backward compatibility) so `engine/providers/index.js` and headless adapters run without importing `engine/flow.js` or Chrome CDP. Adapters declare `requiresBridge`, `bridgeTabs`, `isPaid` (billable remote API classification), optional `postImageDelayMs` (applied only when uncached render work remains), and optional `isFatalError(err, msg)`.
- **HTTP Gateway Security & Reliability (`engine/providers/gateway.js`):** Validates both URLs and DNS-resolved IPs against SSRF/DNS-rebinding before outbound requests and redirects (`validateResolvedGatewayUrl`, `validateResolvedMediaDownloadUrl`), enforces Vision image URL SSRF, symlink-safe path-containment, extension/MIME, and byte-size guards (`VIDEOGEN_GATEWAY_MAX_VISION_BYTES`, default 20 MiB), writes media via symlink-safe `lifecycle.writeFileAtomically`, and clamps retries (`VIDEOGEN_GATEWAY_MAX_RETRIES`, default `3`) and async video polling to `VIDEOGEN_GATEWAY_TIMEOUT_MS`.
- **Paid-Call Safety (`--max-paid-calls <N>` & Single-Submit Video POSTs):** `engine/providers/index.js` enforces `--max-paid-calls <N>` (or `VIDEOGEN_MAX_PAID_CALLS` in `.env`, surfaced via `estimated_paid_calls` / `max_paid_calls` in `./videogen plan --json`) fail-closed (`MAX_PAID_CALLS_EXCEEDED`) immediately before every billable `gemini`/`gateway` call across `render`, `character`, `thumb`, `run`, `loop`, and standalone provider calls (cache hits and free/offline/`open-media`/`google-flow` calls never burn budget). Both `engine/providers/gateway.js` and `engine/providers/gemini.js` pass `maxRetries: 0` on non-idempotent paid video-generation POST creation calls (while keeping read-only status polling and media download `GET` retries intact) so transient 503/network resets cannot silently submit duplicate paid jobs.
- **Capability Fail-Fast & Cache Invalidation:** `engine/providers/index.js` checks provider capabilities (`image`, `video`, `video_ingredients`, `character_sheet`, `llm`) before rendering starts (validating uncached shots after cache evaluation so already-cached storyboards can resume cleanly), and `computeShotContentHash` includes normalized `provider`, `model`, `open_media_id`, media ingredients, optional video frame-conditioning/extension/editing/chaining fields (`first_frame`, `last_frame`, `strip_audio`, `extend_from`, `source_video`/`video`, `video_task`, `previous_interaction_id`), and optional image parameters (`image_size`/image `resolution`, `background`, `mime_type`, `thinking_level`, `image_config`/`task`, `images`) when present so switching models or inputs invalidates stale cached renders cleanly (and `open-media` cache hits also require a valid `<asset>.attribution.json` sidecar). Run `./videogen providers` to inspect registered adapters and live readiness.

---

## 9. Multi-Platform CDP Uploader Contract, Batch Loop & Archival

### 9.1. Supported Uploaders, Invocation & `--stage-only` Export
```bash
# YouTube Studio (fail-closed channel ID verification; direct upload defaults to unlisted unless youtube.visibility or --schedule is set; run/loop default to private)
./videogen upload storyboards/<project>.json [--channel <id_or_alias>] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]

# Meta Business Suite (Facebook Reels)
./videogen facebook storyboards/<project>.json [video_file] [--draft] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]

# TikTok Studio
./videogen tiktok storyboards/<project>.json [thumbnail.jpg] ["caption"] [--schedule "DD/MM/YYYY HH:mm"] [--stage-only] [--skip-qc]
```

By default, CDP auto-upload remains enabled for direct uploader commands: all three uploaders run the pre-upload FFmpeg QC gate unless `--skip-qc` or `--stage-only` is passed (see [Phase 5](#phase-5-master-assembly-pre-upload-qc--visual-qa-videogen-assemble-videogen-qc-videogen-verify)), connect exclusively to the isolated **publish** CDP context (`CDP_PUBLISH_*`, default port `9224`), and enforce fail-closed `assertCdpPublishIsolation()` preflight before accessing any browser tab (see [§2.2](#22-port-architecture--starting-the-bridge)). Passing `--stage-only` (and, on `run`/`loop`, setting storyboard `distribution.mode: "stage_only"` without an explicit `--platform`) skips `assertCdpPublishIsolation()` and CDP publishing, using `engine/stage.js` (`stagePublishBundle`) to atomically export `video.mp4`, `thumbnail.jpg` (copied/converted from an existing thumbnail or extracted from frame 1 of `video.mp4`), and secret-scrubbed `metadata.json` under `output/ready_to_publish/<channel>/<storyboardId>/` with fail-closed path-segment validation.

### 9.2. Strict YouTube Channel Routing & Fail-Closed Lock
- Navigating to bare `https://studio.youtube.com` can redirect to a Google account's default personal channel instead of the target brand channel.
- **Contract (`engine/config.js` & `engine/youtube_uploader.js`):**
  1. Target channels are specified via storyboard (`youtube.channel` / `youtube.channel_id` / top-level `channel`) or CLI (`--channel <id_or_alias>`), and aliases are resolved via private `.env` `YOUTUBE_CHANNELS_JSON='{"alias":"UC..."}'` in `engine/config.js` (`resolveChannelUrl`).
  2. The uploader navigates explicitly to `https://studio.youtube.com/channel/${channelId}` and verifies `curUrl.includes(targetCid)` before opening the upload modal.
  3. **Fail-Closed:** If the browser URL does not match `targetCid` after navigation, the uploader aborts with an error rather than uploading to the wrong channel.
  4. **Positive Completion Verification:** All three uploaders require positive post-publish confirmation before reporting success (`finalUrl` + non-empty `video_id` enforced across `engine/youtube_uploader.js` and `engine/youtube.js`; `confirmed: true` on Facebook Reels and TikTok Studio, where TikTok verifies navigation to `/content`).

### 9.3. CDP Navigation, Dialog Hygiene & Prechecks Handling
- **Dirty-State Dialogs:** Uploaders listen for `Page.javascriptDialogOpening` and accept `beforeunload` confirmation prompts when navigating away from dirty upload forms.
- **Diagnostic Screenshots:** Unexpected modals trigger `captureDiagnosticScreenshot` (CDP `Page.captureScreenshot` with `chrome-devtools-axi` fallback, respecting `CHROME_DEVTOOLS_AXI_SESSION`), enforcing `targetDir` path containment and a 50-file retention cap across `diagnostic_*.png` and uploader `*_error_*.png` files.
- **YouTube Upload & Checks Gate:** Before clicking `#done-button`, `engine/youtube_uploader.js` waits for the byte upload to really finish (a processing note shown during upload does not count), then for Studio checks to report no issues (English or Vietnamese UI), with a 15-minute bound on each wait. A reported issue, quota error or timeout fails closed: Save/Schedule is not clicked and the draft stays in Studio.
- **WSL2 Upload Staging:** YouTube, Facebook Reels, and TikTok uploaders stage Linux-filesystem upload files (videos, plus optional YouTube and TikTok thumbnails) via `config.stageUploadFile()` into per-upload `videogen-upload-*` folders under the Windows Downloads directory and clean them up via `config.removeStagedUpload()` in `finally`. On YouTube, any staged video or thumbnail copy handed to Chrome is kept (and its path logged) if the upload is never confirmed complete.
- **TikTok Studio Locale & Scheduling:** `engine/tiktok_uploader.js` builds the upload URL from an explicit `locale` override, `TIKTOK_LOCALE` env/config, or default `en` (set `auto` to omit `?lang=`), parses `YYYY-MM-DD HH:mm`, `DD/MM/YYYY HH:mm`, or `{ day, month, year, hour, minute }` schedules, loops calendar month navigation up to 12 months (`navigateToCalendarMonth`), and fails closed if the schedule is invalid or the target month/year is unreachable (YouTube and Facebook Reels likewise fail closed on invalid schedules rather than publishing immediately).
- **TikTok Studio Post-Submit Modals:** After clicking Post/Schedule, `engine/tiktok_uploader.js` inspects all visible `.TUXModal` / `[role=dialog]` overlays (`handlePostSubmitModal`) and fails closed on copyright, policy, community-guideline, or still-checking warnings as well as any unrecognized or post-confirmation dialog (never auto-clicking `Post now` / `Vẫn đăng` / `Continue`); only non-blocking opt-out prompts (`Not now` / `Lúc khác` / `Để sau`) are dismissed.
- **YouTube Prechecks Handling:** After clicking `#done-button`, `ytcp-prechecks-warning-dialog` may appear while preliminary checks are still running. `engine/youtube_uploader.js` treats it as a post-save notice only if it says checks are still running, names no copyright or policy finding, and offers a single `Got it` / `Đã hiểu` button: it dismisses the notice, confirms the save/schedule, and reminds you to review the checks in Studio. Any other shape fails closed: it never clicks "Publish anyway", returns via `#primary-action-button` if visible, and reports the upload as failed.
- **Daily Upload Quota:** New YouTube channels may hit daily upload limits; when encountered, schedule remaining uploads after the 24-hour quota reset or enable Advanced Features verification in YouTube Studio.

### 9.4. Continuous Batch Production Loop (`./videogen loop`)
```bash
# Process specific storyboards sequentially
./videogen loop storyboards/proj_01.json storyboards/proj_02.json

# Process all storyboards in storyboards/*.json
./videogen loop

# Production-only (render + voice + assemble, skip publishing)
./videogen loop --no-upload

# Export sanitized ready_to_publish bundles without CDP publishing
./videogen loop --stage-only

# Save uploads as drafts
./videogen loop --draft

# Continue even if individual shots or TTS fail (overrides fail-closed default)
./videogen loop --no-upload --allow-partial
```
- **Fail-Closed Default:** Shot render failures/missing files, TTS synthesis errors, missing assembly inputs, pre-upload FFmpeg QC failures (`QC_FAILED` before live uploads unless `--skip-qc` is passed; see [Phase 5](#phase-5-master-assembly-pre-upload-qc--visual-qa-videogen-assemble-videogen-qc-videogen-verify)), and required render-bridge preflight failures (`bridge.ensureBridge`) abort the pipeline by default unless `--allow-partial` is passed (bridge and QC failures always fail closed unless explicitly opted out via `--skip-qc` for QC).
- **Inter-Episode Pacing, Quota Stop, Paid-Budget & Circuit-Breaker Halt:** Sleeps for a bounded random jitter interval (`FLOW_JITTER_MIN_MS`–`FLOW_JITTER_MAX_MS`, default `4000`–`12000` ms) between episodes unless an explicit `delayMs` override is supplied, shares a single `FlowCircuitBreaker` and a single `PaidCallBudget` (`--max-paid-calls <N>` / `VIDEOGEN_MAX_PAID_CALLS`; see [§8.8](#88-unified-provider-registry--5-level-model-override-chain-engineproviders)) across the batch — immediately halting the entire loop on `FlowCircuitBreakerError` or `MAX_PAID_CALLS_EXCEEDED` instead of skipping to the next episode — and halts on case-insensitive quota/rate-limit signals (`429`, `HTTP 429`, `quota exceeded`, `rate limit`, `too many requests`, `insufficient credit`).
- **Deferred Headless Preflight & Atomic Manifest:** When `loop` runs without explicit storyboard paths (auto-discovering `storyboards/*.json`), Chrome CDP checks are deferred per storyboard inside `engine/pipeline_loop.js` so headless storyboards never launch Chrome. Publication records in `output/publication_manifest.json` are serialized with an atomic lockfile and written atomically.
- **Multi-Platform Accounting:** Batch execution reports `success: false` if any requested publication step fails (including TikTok when `--platform=all` or `--platform=tiktok`), marks items `stageOnly: true` with `staged` bundle metadata when `--stage-only` or storyboard `distribution.mode: "stage_only"` (without explicit `--platform` or `--no-upload`) is active, and marks items `productionOnly: true` when `--no-upload` is specified without staging.

### 9.5. Post-Production Archival & Workspace Hygiene (`./videogen archive`)
Configure external archive destinations in your local `.env`:
```bash
DEST_ORIGINAL=/path/to/archive/original
DEST_FINAL=/path/to/archive/final
```
Run:
```bash
./videogen archive storyboards/<project>.json [--clean-all]
```
Migrates the target episode's raw clips/images, synthesized voiceovers, subtitles, storyboard backup, and final master video to external storage (`DEST_ORIGINAL`, `DEST_FINAL`), verifies copied files, and cleans only that episode's ephemeral files by default (preserving sibling episodes, `renders/.locks/`, and `output/ready_to_publish/`). Pass `--clean-all` to opt into legacy workspace-wide cleanup (still preserves `.gitkeep` and `renders/.locks/`).

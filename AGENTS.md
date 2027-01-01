# VideoGenEngine Agent Guide

Self-contained engineering and operational instructions for coding agents working on the open-source **VideoGenEngine** core backend repository.

Read `VISION.md` for product compass, invariants, and non-goals before proposing features or architectural changes.

---

## 0. First-Run Agent Protocol & 6-Step Golden Loop

Compact deterministic contract for coding agents (including small local/MoE models).
- **Live 6-domain catalog & readiness:** run `./videogen providers --json` (do not guess models/flags).
- **First-run interview, opt-in install table & Error->Fix lookup:** read [`skills/agent-onboarding.md`](skills/agent-onboarding.md) once on first run.
- **Deep pipeline internals:** read [`WORKFLOW.md`](WORKFLOW.md) on demand.

### Creative & Anime Director Skill Index (Load On Demand)
- **Showrunner & Continuity:** [`skills/film-director.md`](skills/film-director.md) — beat sheet, location escalation, 5s `--720p` test, `N -> N+1` continuity audit.
- **Action & Anime Fights:** [`skills/action-anime-director.md`](skills/action-anime-director.md) — simultaneous choreography, 4-beat impact, anime camera rigs, SFX taxonomy.
- **Refsheets & Identity Lock:** [`skills/visual-assets-refsheet.md`](skills/visual-assets-refsheet.md) — `#808080` plates & `./videogen refsheet` (`2–9` images -> `16:9`/`9:16` grid + `prompt_binding_snippet`).
- **Video Prompting & Starter Template:** [`skills/omni-video-prompts.md`](skills/omni-video-prompts.md) & [`examples/storyboards/template_anime_fight_16x9.json`](examples/storyboards/template_anime_fight_16x9.json).

### Hard Agent Rules
1. **Headless & Local Staging First:** Default to official headless APIs (`gemini`/`gateway`), $0 keyless stock (`open-media`), or offline assembly (`examples/storyboards/hello_world_offline.json`) and `--stage-only`.
2. **Never Auto-Install Heavy Weights:** Never run `pip install` for PyTorch/TTS without user consent; present `pip install -r requirements/<engine>.txt`.
3. **Never Demand WSL2 or Chrome CDP:** Runs natively on Windows (`node videogen`), macOS, Linux, and optional WSL2. Only use `./videogen bridge` or live CDP uploaders when opted in.
4. **Zero-Leak Boundary:** Real storyboards live in `storyboards/`, channel presets in `assets/channels/` (from `examples/channel_preset.example.json`), secrets/channel IDs in `.env`.

### 6-Step Golden Loop
1. **Discover (0 side effects):** `./videogen doctor --json && ./videogen providers --json`
   Run `./videogen skills` to list bundled playbooks, `./videogen skills --json` for structured discovery, or `./videogen skills agent-onboarding` to read the onboarding guide.
2. **Interview (1 turn):** Use `skills/agent-onboarding.md` to confirm Visual, Voice/TTS, Language, Aspect, and Publish (`--stage-only` default vs multi-platform CDP).
3. **Optional Offline Smoke Test:** Generate 2 frames into `renders/hello_world_offline/shot_01.png` & `shot_02.png`, then `./videogen validate examples/storyboards/hello_world_offline.json --json && ./videogen assemble examples/storyboards/hello_world_offline.json`.
4. **Scaffold (`.env` only if absent + canonical v2 storyboard):**
   `./videogen init --slug <slug> --lang <en|vi|multi> --visual <gemini|gateway|open-media|google-flow|offline> --tts <auto|chatterbox|vieneu|f5-tts|none|...> --aspect <9:16|16:9|1:1> --platforms <csv> [--channel-preset assets/channels/<name>.json] --json`
5. **Edit & Preflight (0 API/render spend):** Edit `storyboards/<slug>.json` (`id`, `duration_sec`, `prompt`, optional `voice: { speaker, text, voice_delay_sec }`), then `./videogen validate storyboards/<slug>.json --json && ./videogen plan storyboards/<slug>.json --stage-only --json`.
6. **Produce, QC & Optional Publish:** `./videogen run storyboards/<slug>.json --stage-only [--max-paid-calls <N>]` and `./videogen qc <video.mp4> --storyboard storyboards/<slug>.json --json` (optional live CDP upload only with consent, auto-gated by QC unless `--skip-qc`: `./videogen upload|facebook|tiktok storyboards/<slug>.json`).

---

## 1. Project Mission & Core Principles
- **100% Native Cross-Platform Execution (WSL2 is Strictly Optional):** VideoGenEngine is a **100% pure Node.js backend** running natively on **Windows Native (PowerShell / CMD)**, **macOS (`darwin`)**, **Linux Native**, and **WSL2**. **Coding agents MUST NEVER require Windows or macOS users to install WSL2.**
  - **Windows Native (`win32`):** Run `node videogen <command>` (or `videogen <command>` after `npm link`). `engine/config.js` and `engine/bridge.js` detect `process.platform === 'win32'`, resolve native Windows paths without `wslpath`, and connect directly to Chrome on `127.0.0.1:9222` (or `9223`).
  - **macOS (`darwin`) & Linux Native:** Run `./videogen <command>` or `node videogen <command>`. Connects directly to local Chrome on `127.0.0.1:9222`.
  - **WSL2 (Optional):** Supported automatically via `config.toWinPath()` translation and loopback/WSL-restricted TCP proxy (`9223 -> 9222`).
- **Universal Open-Source Core Backend (Zero Hardcoded Channel Data):** Engine source code (`engine/`, `videogen`), public templates (`examples/`), generic guides (`skills/`), and docs (`README.md`, `WORKFLOW.md`, `AGENTS.md`) MUST contain **zero hardcoded channel names, YouTube Channel IDs, series titles, episode scripts, personal/persona voice names, or channel-specific art-style recipes**.
- **Core Backend vs. User Channel Workspace Isolation:**
  - **Tracked Core Backend:** `videogen`, `engine/`, `examples/` (placeholder-only schemas), `skills/` (channel-agnostic playbooks), `tests/`, and technical docs.
  - **Gitignored User Channel Workspace:** `storyboards/`, `assets/` (private voice samples, `assets/channels/*.json` presets, `voice_profiles.json`, `pronunciation_dict.json`, BGM, SFX, branding), `.env` (channel IDs, `YOUTUBE_CHANNELS_JSON`, credentials, archive paths), and ephemeral build directories (`renders/`, `audio/`, `output/`).
  - Channel routing is resolved purely via storyboard `"youtube": { "channel": "${CHANNEL_ALIAS_OR_ID}" }`, CLI `./videogen upload <sb> --channel <id_or_alias>`, or local gitignored `.env` (`YOUTUBE_CHANNELS_JSON='{"alias":"UC..."}'`).
- **Provider-Agnostic Pure Headless Architecture:** Prioritizes official headless API adapters (`gemini` via Gemini Interactions/Files API and `gateway` via OpenAI-compatible HTTP gateways), custom `registerProvider()` / `registerTtsProvider()` adapters, and local open-weight runtimes (`vieneu` CUDA/ONNX, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, headless Blender, Forma 3D, FFmpeg) alongside optional user-owned Chrome DevTools Protocol (CDP) adapters (`google-flow`, `elevenlabs`, studio uploaders). Never introduce mandatory paid external API endpoints, private-API reverse engineering (`reverse-api-engineer`) in core runtime, or required runtime npm dependencies.
- **The 6-Dimensional Parameter Matrix:**
  Every video format is declared purely through 6 orthogonal parameter dimensions in storyboard JSON:
  1. **Geometry:** `aspect_ratio` (`9:16`, `16:9`, `1:1`, `4:5`) & `resolution` (`1080p` Cloud Super-Res vs. `720p` Direct CDN).
  2. **Timeline:** `shots_count` × `duration_per_shot_sec` (4s, 6s, 8s, 10s) for video clips, or variable per-cut durations for static image-cut sequences.
  3. **Voice & Calibration:** `provider` (`auto`, `vieneu`, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, `none`), provider-specific voice config (`assets/voice_profiles.json` for `vieneu`, optional `ref_audio`/`voice_design`/`instruct`/`speaker`/`voice` for local engines, inline `storyboard.voice_profiles` for `elevenlabs`), `target_density_wps`, and engine parameters (`model`, `backend`, `device`, `temperature`, `watermark`, `speed`, `studio_eq`).
  4. **Visuals & Guardrails:** `provider` (`google-flow`, `gateway`, `gemini`, `open-media`), `model` / `image_model` (defaults: `Omni 1.2 Flash` / `Nano Banana 3`, backward-compatible with `Omni 1.1 Flash`, `Nano Banana Pro`, `Veo 3.1`; `open-media` fetches $0 keyless PD/CC0/CC-BY stock from NASA/Wikimedia/Internet Archive with sidecar & staged attribution), optional `@Character` ingredient chips (`flow_mode: "ingredients"`), and prompt cleanliness guardrails.
  5. **Subtitles & Typography:** `hardsub` (`true` vs. `false`) and presets (`clean`, `bouncy_neon`, `dual_zone_cinema`), or data-driven HyperFrames overlays via `./videogen podcast-short`.
  6. **Audio Mixing Bus:** 3-channel independent gain matrix (`voice_volume`, `sfx_volume`, `bgm_path`, `bgm_volume`; set `bgm_volume: 0` to omit BGM).

---

## 2. System Architecture & Directory Structure
```
VideoGen/
├── AGENTS.md                 # Core backend agent guide (this file)
├── CLAUDE.md                 # Imports AGENTS.md via @AGENTS.md
├── CONTRIBUTING.md           # Open-source contribution & Zero-Leak guide
├── README.md                 # Public project overview & CLI reference
├── WORKFLOW.md               # Technical pipeline reference
├── videogen                  # Unified Central CLI Orchestrator (v2.0)
├── engine/                   # Modular Core Backend
│   ├── config.js             # Cross-platform paths, quoted .env parsing, TTS Python resolution, channel routing, sanitization
│   ├── capabilities.js       # Hardware/Python/3D probes & 6-domain provider catalog builder
│   ├── init.js               # Non-interactive project & canonical v2 storyboard scaffolding
│   ├── plan.js               # Zero-side-effect execution planner & dependency preflight
│   ├── storyboard_validator.js # Zero-dependency runtime validator & JSON-Pointer linter matching schema_v2.json
│   ├── lifecycle.js          # Signal cleanup, atomic storyboard lockfiles, bounded timeouts, atomic I/O
│   ├── providers/            # Unified Provider Registry (catalog, helpers, index, gemini, gateway, open_media, google_flow)
│   ├── cdp.js                # Unified CDP WebSocket/HTTP client, connection pool & screenshots
│   ├── bridge.js             # Chrome remote debugging & WSL2 proxy verification
│   ├── cdp_proxy.js          # Loopback/WSL-restricted TCP proxy (9223 -> 9222)
│   ├── flow.js               # Google Flow automation (settings lock, chips, prompts, downloads)
│   ├── previz.js             # Headless Blender 3D previz & lookdev orchestrator
│   ├── forma.js              # Forma 3D parametric .glb asset compiler
│   ├── explainer.js          # Semantic clause segmenter & multi-image cut pacing engine
│   ├── tts.js                # Multi-engine TTS coordinator facade delegating to engine/tts_providers/
│   ├── tts_providers/        # Modular TTS Provider Registry (index, helpers, vieneu, chatterbox, omnivoice, qwen3_tts, kokoro, f5, elevenlabs, planned)
│   ├── vieneu_engine.py      # Local VieNeu-TTS v3 Turbo neural engine (48 kHz CUDA/ONNX)
│   ├── f5_engine.py          # Local F5-TTS zero-shot voice cloning engine
│   ├── voice_profiles.example.json # Runtime stock fallback profile map for VieNeu-TTS
│   ├── thumbnail.js          # 16:9 / 9:16 thumbnail generator via engine/providers/ & 1080p scaler
│   ├── subtitles.js          # Subtitle generator (Dual-Zone ASS, Shorts ASS & SRT via libass)
│   ├── compositor.js         # FFmpeg Concat Filter, static-cut ffconcat, silent-cinema & mixing
│   ├── qc.js                 # Deterministic FFmpeg post-render QC gate (black/freeze/silence, mode-aware)
│   ├── refsheet.js           # 0-dep FFmpeg multi-reference contact sheet builder (2-9 imgs -> 16:9/9:16 + JSON slot map)
│   ├── shorts.js             # Vertical 9:16 Shorts highlight extractor (cinematic blur canvas)
│   ├── podcast_clipper.js    # Parameter-driven 9:16 clip & HyperFrames motion compositor
│   ├── podcast_hyperframes/  # HyperFrames page template & generic overlay components
│   ├── stage.js              # Local ready-to-publish staging exporter (--stage-only)
│   ├── archive.js            # External drive archival & workspace cleanup
│   ├── doctor.js             # System diagnostics (--json), quota preflight & Zero-Leak audit
│   ├── jev.js                # TypeSafe Jev System One AI wrapper
│   ├── pipeline_loop.js      # Sequential batch production runner
│   ├── youtube.js            # YouTube Studio upload wrapper
│   ├── youtube_uploader.js   # CDP script for YouTube Studio (fail-closed channel lock)
│   ├── facebook.js           # Facebook Reels upload wrapper
│   ├── facebook_uploader.js  # CDP script for Meta Business Suite (Facebook Reels)
│   └── tiktok_uploader.js    # CDP script for TikTok Studio upload & scheduling
├── requirements.txt          # Opt-in Python TTS dependency index (zero unconditional installs)
├── requirements/             # Per-engine opt-in Python requirements (vieneu, vieneu-onnx, f5-tts, chatterbox, omnivoice, qwen3-tts, kokoro)
├── examples/                 # Placeholder-only public templates & schema (tracked)
│   ├── channel_preset.example.json
│   ├── pronunciation_dict.example.json
│   ├── voice_profiles.example.json
│   └── storyboards/
│       ├── schema_v2.json
│       ├── hello_world_offline.json
│       ├── template_en_chatterbox.json
│       ├── template_vi_vieneu.json
│       ├── template_multilingual_omnivoice.json
│       ├── template_anime_fight_16x9.json
│       ├── universal_template.json
│       ├── template_short_9x16.json
│       └── podcast_short_template.json
├── skills/                   # Channel-agnostic onboarding, directing, refsheet & scriptwriting playbooks
│   ├── agent-onboarding.md
│   ├── film-director.md
│   ├── action-anime-director.md
│   ├── visual-assets-refsheet.md
│   ├── omni-video-prompts.md
│   └── faceless-script-writer.md
├── tests/                    # Offline unit & synthetic FFmpeg integration tests (`npm test`)
├── storyboards/              # Private user storyboards (gitignored)
├── assets/                   # Private user voices, BGM, SFX, profiles, branding (gitignored)
├── renders/                  # Temporary rendered clips/frames (gitignored)
├── audio/                    # Temporary synthesized audio (gitignored)
└── output/                   # Temporary final videos (gitignored)
```

---

## 3. Core Backend Engineering & Operational Standards

### 3.1. Browser Bridge Connection (Cross-Platform)
Before any browser automation, verify the CDP bridge:
```bash
# macOS / Linux / WSL2:
./videogen bridge [status]

# Windows Native (PowerShell / CMD):
node videogen bridge [status]
```
- **Windows Native (`win32`), macOS (`darwin`), Linux Native:** Connects directly to Chrome on `127.0.0.1:9222` (or `9223`).
- **WSL2 (Optional):** Windows Chrome binds `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222`, and `engine/cdp_proxy.js` forwards `9223 -> 9222` restricted to loopback (`127.0.0.1`, `::1`) and WSL (`172.16.0.0/12`).

### 3.2. Storyboard & Prompt Hygiene
1. **Prompt Cleanliness Guardrails (Video Mode):**
   Prompts sent to Google Flow video models should end with:
   `AUDIO: SFX ONLY. STRICTLY NO VOICE. NO SPEECH. NO DIALOGUE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.`
   When `@Character` chips are attached, omit physical appearance descriptions (Zero Physical Descriptors Rule) and direct only action, expression, camera, lighting, and SFX.
2. **Subtitle Modes:**
   - `"hardsub": false` for clean footage.
   - `"hardsub": true` with `bouncy_neon` (high-visibility bold yellow Shorts ASS via `libass`) or `dual_zone_cinema` (Tier A bottom dialogue + optional Tier B top HUD) plus matching `.srt` softsubs; use `./videogen podcast-short` for word-highlighted captions & HyperFrames motion overlays.
3. **Pre-Batch Verification:**
   - Run `./videogen validate <sb> --json` and `./videogen plan <sb> --json` (zero side effects) to verify schema types, placeholders, local assets, WPS density, video prompt guardrails, channel aliases, and runtime dependencies before rendering; optionally test a single shot via `./videogen render <sb> <shot_id> --force`.

### 3.3. Multi-Engine TTS Technical Protocols
Configured via `voice.provider` (`auto`, `vieneu`, `chatterbox`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, `none`) and routed through `engine/tts_providers/`, with opt-in per-engine dependencies in `requirements/<engine>.txt` and Python resolution order `<ENGINE>_PYTHON` > `VIDEOGEN_TTS_PYTHON` > legacy `VIENEU_PYTHON` (for `f5-tts`) > system Python. Missing local TTS dependencies fail closed with structured JSON-serializable `TTS_MISSING_DEP` errors (never auto-installing).
1. **Local VieNeu-TTS (`vieneu` — `engine/vieneu_engine.py`):**
   - 48 kHz local neural synthesis with `--backend cuda|onnx|auto` (`voice.settings.backend` / `VIENEU_BACKEND`) for CUDA GPU or torch-free CPU ONNX. Recommended tuning: `temperature: 0.4`–`0.5`; `apply_watermark` defaults to `true`.
   - Profile resolution priority (only `vieneu` reads `assets/voice_profiles.json`): `assets/voice_profiles.json` → `engine/voice_profiles.json` → `engine/voice_profiles.example.json` (keep `engine/voice_profiles.example.json` valid JSON with runtime-safe stock fallback defaults; keep placeholder-only templates in `examples/voice_profiles.example.json`).
2. **Local Chatterbox-Turbo (`chatterbox` — `engine/tts_providers/chatterbox_engine.py`):**
   - MIT English expressive GPU TTS (~350M params, ~1.5–2.2 GB VRAM FP16, CPU fallback) with optional 5s zero-shot voice cloning via `voice.ref_audio`, intact paralinguistic tags (`[laugh]`, `[chuckle]`, `[cough]`), atomic WAV/MP3 output, `ffprobe` duration reporting, and anti-doubling MD5 guard.
3. **Local OmniVoice (`omnivoice` — `engine/tts_providers/omnivoice_engine.py`):**
   - Apache-2.0 `k2-fsa/OmniVoice` multilingual TTS (600+ languages) supporting zero-shot cloning (`voice.ref_audio`), Voice Design (`voice.voice_design` / `voice.instruct`), and configurable checkpoints via `voice.model` or `OMNIVOICE_MODEL` (e.g. `splendor1811/omnivoice-vietnamese`).
4. **Local Qwen3-TTS (`qwen3-tts` — `engine/tts_providers/qwen3_tts_engine.py`):**
   - Apache-2.0 Qwen3-TTS supporting configurable checkpoints (`Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice` default ~2.5–3.5 GB VRAM local; `Base` / `VoiceDesign` / `1.7B` via `voice.model` or `QWEN3_TTS_MODEL`), preset speakers (`voice.speaker`), Voice Design (`voice.instruct` / `voice.voice_design`), and zero-shot cloning (`voice.ref_audio`).
5. **Local Kokoro-82M (`kokoro` — `engine/tts_providers/kokoro_engine.py`):**
   - Apache-2.0 82M-param 0-VRAM CPU English/multilingual fallback (`voice.voice`, `lang_code` derived from `voice.language`, `device: "cpu"` default). Replaces the legacy `kokoro -> f5-tts` alias redirect and serves as the `provider: "auto"` CPU-only English fallback.
6. **Local F5-TTS (`f5-tts` — `engine/f5_engine.py`):**
   - Zero-shot voice cloning from private reference audio configured via storyboard `voice.ref_audio` / `voice.ref_text` / `voice.speed` with fallback to `F5_REF_AUDIO` / `F5_REF_TEXT` / `F5_SPEED` env vars (does not read `assets/voice_profiles.json`; retains `f5`/`f5tts` aliases).
   - Supports configurable `speed`, trailing dead-silence trimming with 2-tier padding (`80ms` intra-clause, `220ms` sentence-end, `5ms`/`10ms` micro-fades), optional `assets/pronunciation_dict.json`, broadcast EQ chain, and exact `ffprobe` clip duration sync.
7. **Cloud Browser CDP (`elevenlabs` — `engine/tts_providers/elevenlabs.js`):**
   - Reads inline per-speaker voice entries (`voice` / `voiceName` / `searchKey`) from `storyboard.voice_profiles` (does not read `assets/voice_profiles.json` and does not automate Radix sliders).
   - Preflights quotas via `quota-axi` (non-blocking fallback when unconfigured).
   - **Anti-Voice-Doubling Guard:** Captures `previousHistoryId` before synthesis and waits for a new matching history item; `engine/tts_providers/helpers.js` and `engine/compositor.js` enforce MD5 uniqueness assertions across voice files and abort on duplicate hashes.

### 3.4. Visual Production Technical Protocols (`engine/flow.js`, `engine/explainer.js`, `engine/thumbnail.js`)
1. **Video Mode (`Omni 1.2 Flash` / `Omni 1.1 Flash` / `Veo 3.1`):**
   - Supports `16:9` (`crop_16_9`) and `9:16` (`crop_9_16`), optional `flow_mode: "ingredients"` with exact ingredient matching (`matchExactIngredientOption`), and Flow `/character` asset creation (`./videogen character`).
   - Cloud 1080p Super-Resolution is monitored via TypeSafe Jev (`browser-jev classify`), falling back to 720p direct CDN on cloud queue errors (~70ms).
   - Existing clips validated by `ffprobe` are skipped only when a matching sidecar `.hash` exists (covering prompt, provider/model, resolution, ratio, duration, flow mode, and ingredients) and `--force` is not set.
2. **Image Mode (`Nano Banana 3` default / `Nano Banana Pro` — 0 Credits):**
   - `ensureFlowSettings` locks Google Flow into Image mode, target aspect ratio, and the resolved image model via `engine/providers/catalog.js` before batch submission (fail-closed on empty DOM or missing dropdown option).
   - Downloads signed CDN images inside the authenticated Chrome session via CDP `evaluate()` returning Base64 (sliced with `indexOf(',')` to avoid string duplication), enforces MD5 deduplication against `seenHashes`, and prunes offscreen Flow DOM/Blob memory (`pruneFlowDomMemory`, `cdp.releaseMemory`).
   - `applyMultiImagePacing` in `engine/explainer.js` splits long spoken clauses into multiple timed cuts while `tts.isContinuationSubCut` ensures voice is synthesized only once per unique clause.
3. **Thumbnail Prompt Hygiene (`engine/thumbnail.js`):**
   - Episode frame prompts should block unintended headers/banners (`NO TITLE BANNER, NO TOP HEADER, NO WATERMARK, NO LOGO`), whereas thumbnail prompts should omit `NO TITLE BANNER` / `NO TOP HEADER` whenever the user's custom thumbnail prompt intentionally includes top headline typography.

### 3.5. Master Video Assembly & Compositing (`engine/compositor.js`, `engine/shorts.js`, `engine/podcast_clipper.js`)
- **Single-Pass Concat Filter (Anti-Freeze Standard):** Never use FFmpeg Concat Demuxer (`-c copy`) on Google Flow MP4 clips (divergent container timebases cause non-monotonic DTS frame freezes). `engine/compositor.js` uses a single-pass `concat=n=N:v=1:a=1` filtergraph encoding directly to the master file without intermediate `raw_master.mp4`.
- **Static Hard-Cut Assembly (`assembleStaticCuts`):** Compiles timed still frames via `ffconcat version 1.0` muxed with master voiceover audio, cleaning up `concat_plan.txt` deterministically in `finally`.
- **Silent-Cinema Mode (`mode: "cinema_silent"` or `tts: false`):** Skips TTS, composites clips with optional `xfade_duration`, mixes SFX + BGM, and renders optional Unicode `title_card` (with optional RGBA PNG `logo_path`, `logo_height`, `logo_gap`, `scrim`, `scrim_opacity`) and `closing_card`.
- **9:16 Shorts & Clip Overlays:** `engine/shorts.js` extracts 9:16 blur-canvas highlights from 16:9 masters; `engine/podcast_clipper.js` + `engine/podcast_hyperframes/` render clean ASS and/or data-driven HyperFrames motion overlays solely from `spec.scenes`.
- **Configurable Audio Bus & MD5 Guard:** Independent `voice_volume`, `sfx_volume`, `bgm_path`, `bgm_volume` (`0` omits BGM), isolated per-invocation scratch directories, and mandatory MD5 uniqueness assertions on video and audio inputs.
- **Pre-Upload FFmpeg QC Gate & Paid-Call Safety (`engine/qc.js`, `engine/providers/`):** `./videogen qc` runs `ffprobe` + single-pass `blackdetect`/`freezedetect`/`silencedetect` (mode-aware for `cinema_silent` and `static_cuts`) and runs automatically before live uploads (`run`, `loop`, `upload`, `facebook`, `tiktok`; bypass via `--skip-qc`); `--max-paid-calls <N>` / `VIDEOGEN_MAX_PAID_CALLS` caps billable `gemini`/`gateway` calls fail-closed (excluding cache hits and free/CDP providers), and paid video POST submissions disable blind multi-retries (`maxRetries: 0`).

### 3.6. Multi-Platform CDP Uploaders (`youtube_uploader.js`, `facebook_uploader.js`, `tiktok_uploader.js`)
- **Fail-Closed Channel Lock & Visibility Defaults:** `engine/youtube_uploader.js` navigates explicitly to `https://studio.youtube.com/channel/${targetCid}` and aborts if `curUrl` does not match `targetCid`. Direct `./videogen upload`, `engine/youtube.js`, and `engine/youtube_uploader.js` default visibility to `unlisted` unless `youtube.visibility` or `--schedule` is set, whereas `./videogen run` and `./videogen loop` (`engine/pipeline_loop.js`) default to `private`.
- **Positive Confirmation:** Uploaders must verify positive completion signals (`finalUrl` + `videoId` on YouTube; `confirmed: true` on Facebook) before reporting success; `engine/pipeline_loop.js` propagates upload failures into batch results (`success: false`).
- **Navigation & Dialog Hygiene:** Listen for `Page.javascriptDialogOpening` to accept `beforeunload` prompts, never bypass `ytcp-prechecks-warning-dialog` (only the recognized single-button post-save informational notice is dismissed and counted as confirmed; any other shape fails closed), and capture diagnostic screenshots via `captureDiagnosticScreenshot` on unexpected UI states.

---

### Local ComfyUI provider
- Use `comfyui` for user-installed ComfyUI workflows; prefer loopback `COMFYUI_URL`, never install models or custom nodes automatically. See README Local ComfyUI for the API-format template paths and placeholders.
- Keep it headless and free of API keys/Chrome. `providers --json` checks reachability and `plan --json` validates template configuration before rendering. Never blindly repeat a `POST /prompt`; respect timeouts and verify a single saved PNG/MP4 before atomic write.
- Keep the prepared workflow snapshot in the content hash so template or seed edits never silently reuse a stale shot. Use the offline `tests/test_comfyui_provider.js` suite; no live generation is necessary for testing.

## 4. Security, Git Discipline & Automated Zero-Leak Guard
1. **Command Injection & Path Safety:**
   - Never use shell-interpolated `execSync()` in `engine/*.js`; always use `execFileSync()` / `spawnSync()` with explicit argument arrays.
   - Always sanitize identifiers via `config.sanitizeIdentifier()` and enforce containment via `config.isPathContained()`.
   - Verify trusted origins before downloading or attaching CDP tabs (`cdp.getClientForPage`, `flow.downloadLatestDirect`).
2. **Automated Pre-Commit & Doctor Zero-Leak Guards:**
   - `.githooks/pre-commit` and `engine/doctor.js` enforce unified Zero-Leak guards across tracked/staged files—blocking `.env*` (except `.env.example`), private directories (`assets/*`, `audio/*`, `output/*`, `renders/*`, `storyboards/*`, allowing only `.gitkeep`), YouTube Channel IDs (`UC...`), API keys/PEM private keys, local home paths, and custom private tokens from local `.env` (`ZERO_LEAK_BLOCKLIST`, `YOUTUBE_CHANNELS_JSON`).
   - Never hardcode Base64 or plaintext private channel blocklists in tracked code.
   - Run `./videogen doctor` and `npm test` before committing.
3. **Strict Separation of Code vs. Private Workspace Data:**
   - `storyboards/`, `assets/`, `.env`, `local_*.js`, and `local_*.py` are gitignored. Never force-add private channel files.
   - Keep `engine/`, `videogen`, `examples/`, `skills/`, and docs 100% generic, reusable, and free of channel-specific content.
4. **Branch & Commit Hygiene:**
   - Work in an isolated branch or worktree.
   - Do not push to default branch or merge PRs without explicit authorization.
   - Never include AI co-author trailers in commit messages.

---

## 5. Audit & Sync Directive for Agents
1. **Code vs. Docs Parity:** Keep CLI flags, config options, templates, and uploader contracts synchronized across `README.md`, `WORKFLOW.md`, and `AGENTS.md`.
2. **Zero-Regression Discipline:** Validate changes with `./videogen doctor`, `npm test`, and `.githooks/pre-commit` before reporting completion.

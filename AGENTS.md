# VideoGenEngine Agent Guide

Self-contained engineering and operational instructions for coding agents working on the open-source **VideoGenEngine** core backend repository.

---

## 1. Project Mission & Core Principles
- **100% Native Cross-Platform Execution (WSL2 is Strictly Optional):** VideoGenEngine is a **100% pure Node.js backend** running natively on **Windows Native (PowerShell / CMD)**, **macOS (`darwin`)**, **Linux Native**, and **WSL2**. **Coding agents MUST NEVER require Windows or macOS users to install WSL2.**
  - **Windows Native (`win32`):** Run `node videogen <command>` (or `videogen <command>` after `npm link`). `engine/config.js` and `engine/bridge.js` detect `process.platform === 'win32'`, resolve native Windows paths without `wslpath`, and connect directly to Chrome on `127.0.0.1:9222` (or `9223`).
  - **macOS (`darwin`) & Linux Native:** Run `./videogen <command>` or `node videogen <command>`. Connects directly to local Chrome on `127.0.0.1:9222`.
  - **WSL2 (Optional):** Supported automatically via `config.toWinPath()` translation and loopback/WSL-restricted TCP proxy (`9223 -> 9222`).
- **Universal Open-Source Core Backend (Zero Hardcoded Channel Data):** Engine source code (`engine/`, `videogen`), public templates (`examples/`), generic guides (`skills/`), and docs (`README.md`, `WORKFLOW.md`, `AGENTS.md`) MUST contain **zero hardcoded channel names, YouTube Channel IDs, series titles, episode scripts, personal/persona voice names, or channel-specific art-style recipes**.
- **Core Backend vs. User Channel Workspace Isolation:**
  - **Tracked Core Backend:** `videogen`, `engine/`, `examples/` (placeholder-only schemas), `skills/` (channel-agnostic playbooks), `tests/`, and technical docs.
  - **Gitignored User Channel Workspace:** `storyboards/`, `assets/` (private voice samples, `voice_profiles.json`, `pronunciation_dict.json`, BGM, SFX, branding), `.env` (channel IDs, `YOUTUBE_CHANNELS_JSON`, credentials, archive paths), and ephemeral build directories (`renders/`, `audio/`, `output/`, `.lavish/`).
  - Channel routing is resolved purely via storyboard `"youtube": { "channel": "${CHANNEL_ALIAS_OR_ID}" }`, CLI `./videogen upload <sb> --channel <id_or_alias>`, or local gitignored `.env` (`YOUTUBE_CHANNELS_JSON='{"alias":"UC..."}'`).
- **Zero Paid API Cost Architecture:** Drives the user's existing browser workspaces (Google Flow, ElevenLabs) over Chrome DevTools Protocol (CDP) and local neural TTS engines (`vieneu`, `f5-tts`). Never introduce mandatory paid external API endpoints.
- **The 6-Dimensional Parameter Matrix:**
  Every video format is declared purely through 6 orthogonal parameter dimensions in storyboard JSON:
  1. **Geometry:** `aspect_ratio` (`9:16`, `16:9`, `1:1`, `4:5`) & `resolution` (`1080p` Cloud Super-Res vs. `720p` Direct CDN).
  2. **Timeline:** `shots_count` × `duration_per_shot_sec` (4s, 6s, 8s, 10s) for video clips, or variable per-cut durations for static image-cut sequences.
  3. **Voice & Calibration:** `provider` (`vieneu`, `f5-tts`, `elevenlabs`), provider-specific voice config (`assets/voice_profiles.json` for `vieneu`, storyboard `voice.ref_audio`/`ref_text` or direct-CLI env vars for `f5-tts`, inline `storyboard.voice_profiles` for `elevenlabs`), `target_density_wps`, and engine parameters (`temperature`, `watermark`, `speed`, `studio_eq`).
  4. **Visuals & Guardrails:** `engine` / `model` (`Omni 1.1 Flash`, `Veo 3.1`, `flow_video`, `nano_banana_pro`), optional `@Character` ingredient chips (`flow_mode: "ingredients"`), and prompt cleanliness guardrails.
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
│   ├── config.js             # Cross-platform paths, host detection, channel routing, sanitization
│   ├── cdp.js                # Unified CDP WebSocket/HTTP client, connection pool & screenshots
│   ├── bridge.js             # Chrome remote debugging & WSL2 proxy verification
│   ├── cdp_proxy.js          # Loopback/WSL-restricted TCP proxy (9223 -> 9222)
│   ├── board.js              # Director's Visual Review Board generator (Lavish HTML & DaisyUI)
│   ├── flow.js               # Google Flow automation (settings lock, chips, prompts, downloads)
│   ├── explainer.js          # Semantic clause segmenter & multi-image cut pacing engine
│   ├── tts.js                # Multi-engine TTS coordinator (VieNeu, F5-TTS, ElevenLabs CDP)
│   ├── vieneu_engine.py      # Local VieNeu-TTS v3 Turbo neural engine (48 kHz)
│   ├── f5_engine.py          # Local F5-TTS zero-shot voice cloning engine
│   ├── voice_profiles.example.json # Runtime stock fallback profile map for VieNeu-TTS
│   ├── thumbnail.js          # Google Flow image-mode 16:9 thumbnail generator & 1080p scaler
│   ├── subtitles.js          # Subtitle generator (Dual-Zone ASS & Kinetic Shorts ASS)
│   ├── compositor.js         # FFmpeg Concat Filter, static-cut ffconcat, silent-cinema & mixing
│   ├── shorts.js             # Vertical 9:16 Shorts highlight extractor (cinematic blur canvas)
│   ├── podcast_clipper.js    # Parameter-driven 9:16 clip & HyperFrames motion compositor
│   ├── podcast_hyperframes/  # HyperFrames page template & generic overlay components
│   ├── archive.js            # External drive archival & workspace cleanup
│   ├── doctor.js             # System diagnostics, quota preflight & Zero-Leak audit
│   ├── jev.js                # TypeSafe Jev System One AI wrapper
│   ├── pipeline_loop.js      # Sequential batch production runner
│   ├── youtube.js            # YouTube Studio upload wrapper
│   ├── youtube_uploader.js   # CDP script for YouTube Studio (fail-closed channel lock)
│   ├── facebook.js           # Facebook Reels upload wrapper
│   ├── facebook_uploader.js  # CDP script for Meta Business Suite (Facebook Reels)
│   └── tiktok_uploader.js    # CDP script for TikTok Studio upload & scheduling
├── examples/                 # Placeholder-only public templates (tracked)
│   ├── pronunciation_dict.example.json
│   ├── voice_profiles.example.json
│   └── storyboards/
│       ├── universal_template.json
│       ├── template_short_9x16.json
│       └── podcast_short_template.json
├── skills/                   # Channel-agnostic prompt & scriptwriting playbooks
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

### 3.2. Storyboard, Prompt Hygiene & Director's Board Review Gate
1. **Prompt Cleanliness Guardrails (Video Mode):**
   Prompts sent to Google Flow video models should end with:
   `AUDIO: SFX ONLY. STRICTLY NO VOICE. NO SPEECH. NO DIALOGUE. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.`
   When `@Character` chips are attached, omit physical appearance descriptions (Zero Physical Descriptors Rule) and direct only action, expression, camera, lighting, and SFX.
2. **Subtitle Modes:**
   - `"hardsub": false` for clean footage.
   - `"hardsub": true` with `bouncy_neon` (micro-chunked Shorts ASS) or `dual_zone_cinema` (Tier A bottom dialogue + Tier B top HUD).
3. **Mandatory Director's Visual Review Board (`engine/board.js`):**
   - Run `./videogen board <storyboard.json>` whenever creating or revising a storyboard before batch rendering.
   - Generates `.lavish/board_<name>.html` and mirrors to `.lavish/director_board.html` (viewable in `lavish-axi` or standalone browser via `file://...`).
   - Uses a warm dark studio palette (`#1c1917` / `#292524` / `#44403c` / `#f59e0b`), XSS-safe `SHOTS_MAP` bound via `data-shot-id`, viewport-centered lightbox (`←`/`→`, `C`, `Esc`), strategy badges (`HOOK`, `LITERAL`, `METAPHOR`, `TITLE_CARD`, `SPLIT_SCREEN`, `POSE_CHURN`), and Hot-DOM in-place polling (`new Image()` probes every 2.5s; `location.reload()` is strictly banned).
   - Verify WPS density, negative prompt hygiene, `@Character` chip assignments, and test targeted single-shot iterations (`./videogen render <sb> <shot_id> --force`) prior to full batch runs.

### 3.3. Multi-Engine TTS Technical Protocols
Configured via `voice.provider` (`vieneu`, `f5-tts`, `elevenlabs`), each reading its own configuration source:
1. **Local VieNeu-TTS (`vieneu` — `engine/vieneu_engine.py`):**
   - 48 kHz local neural synthesis. Recommended tuning: `temperature: 0.4`–`0.5` for crisp articulation, `apply_watermark: false` to avoid sibilant artifacts.
   - Profile resolution priority (only `vieneu` reads `assets/voice_profiles.json`): `assets/voice_profiles.json` → `engine/voice_profiles.json` → `engine/voice_profiles.example.json` (keep `engine/voice_profiles.example.json` valid JSON with runtime-safe stock fallback defaults; keep placeholder-only templates in `examples/voice_profiles.example.json`).
2. **Local F5-TTS (`f5-tts` — `engine/f5_engine.py`):**
   - Zero-shot voice cloning from private reference audio configured via storyboard `voice.ref_audio` / `voice.ref_text` / `voice.speed` (via `engine/tts.js`) or `F5_REF_AUDIO` / `F5_REF_TEXT` / `F5_SPEED` env vars when invoking `engine/f5_engine.py` directly (does not read `assets/voice_profiles.json`).
   - Supports configurable `speed`, trailing dead-silence trimming with 2-tier padding (`80ms` intra-clause, `220ms` sentence-end, `5ms`/`10ms` micro-fades), optional `assets/pronunciation_dict.json`, and broadcast EQ chain (70 Hz HPF, 250 Hz +1.2 dB, 3.5 kHz +1.5 dB, 10 kHz +2.0 dB).
   - `ffprobe` measures exact generated clip durations to synchronize static-cut timelines.
3. **Cloud Browser CDP (`elevenlabs` — `engine/tts.js`):**
   - Reads inline per-speaker voice/slider maps from `storyboard.voice_profiles` (does not read `assets/voice_profiles.json`).
   - Preflights quotas via `quota-axi` (non-blocking fallback when unconfigured).
   - **Anti-Voice-Doubling Guard:** Captures `previousHistoryId` before synthesis and waits for a new matching history item; `engine/compositor.js` enforces an MD5 uniqueness assertion across all voice files and aborts on duplicate hashes.

### 3.4. Visual Production Technical Protocols (`engine/flow.js`, `engine/explainer.js`, `engine/thumbnail.js`)
1. **Video Mode (`Omni 1.1 Flash` / `Veo 3.1`):**
   - Supports `16:9` (`crop_16_9`) and `9:16` (`crop_9_16`), optional `flow_mode: "ingredients"` with exact ingredient matching (`matchExactIngredientOption`), and Flow `/character` asset creation (`./videogen character`).
   - Cloud 1080p Super-Resolution is monitored via TypeSafe Jev (`browser-jev classify`), falling back to 720p direct CDN on cloud queue errors (~70ms).
   - Existing clips validated by `ffprobe` are skipped unless `--force` is passed.
2. **Image Mode (`Nano Banana Pro` — 0 Credits):**
   - `ensureFlowSettings` locks Google Flow into Image mode, target aspect ratio, and `Nano Banana Pro` before batch submission (fail-closed on empty DOM).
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

### 3.6. Multi-Platform CDP Uploaders (`youtube_uploader.js`, `facebook_uploader.js`, `tiktok_uploader.js`)
- **Fail-Closed Channel Lock & Visibility Defaults:** `engine/youtube_uploader.js` navigates explicitly to `https://studio.youtube.com/channel/${targetCid}` and aborts if `curUrl` does not match `targetCid`. Direct `./videogen upload`, `engine/youtube.js`, and `engine/youtube_uploader.js` default visibility to `unlisted` unless `youtube.visibility` or `--schedule` is set, whereas `./videogen run` and `./videogen loop` (`engine/pipeline_loop.js`) default to `private`.
- **Positive Confirmation:** Uploaders must verify positive completion signals (`finalUrl` + `videoId` on YouTube; `confirmed: true` on Facebook) before reporting success; `engine/pipeline_loop.js` propagates upload failures into batch results (`success: false`).
- **Navigation & Dialog Hygiene:** Listen for `Page.javascriptDialogOpening` to accept `beforeunload` prompts, auto-bypass `ytcp-prechecks-warning-dialog` (`#secondary-action-button`) after clicking `#done-button`, and capture diagnostic screenshots via `captureDiagnosticScreenshot` on unexpected UI states.

---

## 4. Security, Git Discipline & Automated Zero-Leak Guard
1. **Command Injection & Path Safety:**
   - Never use shell-interpolated `execSync()` in `engine/*.js`; always use `execFileSync()` / `spawnSync()` with explicit argument arrays.
   - Always sanitize identifiers via `config.sanitizeIdentifier()` and enforce containment via `config.isPathContained()`.
   - Verify trusted origins before downloading or attaching CDP tabs (`cdp.getClientForPage`, `flow.downloadLatestDirect`).
2. **Automated Pre-Commit & Doctor Zero-Leak Guards:**
   - `.githooks/pre-commit` and `engine/doctor.js` scan all tracked/staged files for YouTube Channel IDs (`UC...`), `.env`, `storyboards/*.json`, rendered media, and custom private tokens from local `.env` (`ZERO_LEAK_BLOCKLIST`, `YOUTUBE_CHANNELS_JSON`).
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

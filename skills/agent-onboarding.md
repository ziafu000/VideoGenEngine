---
name: agent-onboarding
description: |
  First-run onboarding playbook for coding agents operating VideoGenEngine. Load once on initial user setup: covers JSON discovery, a 1-turn hardware- and language-aware stack interview, opt-in per-engine TTS install lookup, Golden Loop commands, and the canonical Common Errors -> Exact Fix table.
---

# VideoGenEngine — First-Run Agent Onboarding

Load once when onboarding a user or setting up a new channel. For live provider status and models, always read `./videogen providers --json` instead of guessing.

### Creative & Anime Director Skill Index (Load On Demand)
- **Showrunner & Continuity:** [`skills/film-director.md`](film-director.md) — beat sheet, location escalation, 5s `--720p` test, `N -> N+1` continuity audit.
- **Action & Anime Fights:** [`skills/action-anime-director.md`](action-anime-director.md) — simultaneous choreography, 4-beat impact, anime camera rigs, SFX taxonomy.
- **Refsheets & Identity Lock:** [`skills/visual-assets-refsheet.md`](visual-assets-refsheet.md) — `#808080` plates & `./videogen refsheet` (`2–9` images -> `16:9`/`9:16` grid + `prompt_binding_snippet`).
- **Video Prompting & Starter Template:** [`skills/omni-video-prompts.md`](omni-video-prompts.md) & [`examples/storyboards/template_anime_fight_16x9.json`](../examples/storyboards/template_anime_fight_16x9.json).

## Guardrails
- Never auto-install multi-GB Python/Torch TTS dependencies without explicit user consent.
- Never require WSL2 or launch Chrome CDP unless the user opts into CDP (`google-flow`, `elevenlabs`, or live CDP upload).
- Default to `--stage-only` (`output/ready_to_publish/<channel>/<id>/`) and keep real channel presets in gitignored `assets/channels/` (from `examples/channel_preset.example.json`).

---

## Step 1: Discover (Zero Side Effects)
```bash
./videogen doctor --json
./videogen providers --json
```
*(Windows Native: `node videogen ...`)*

Read `doctor.hardware.tier` (`gpu_high`, `gpu_mid`, `gpu_low`, `apple_silicon`, `cpu_only`), `doctor.ok`, and `providers.domains`.

---

## Step 2: 1-Turn Stack Interview

Ask **one** message proposing hardware- and language-aware `(Recommended)` defaults:

| Domain | Condition | `(Recommended)` | Alternatives |
| :--- | :--- | :--- | :--- |
| **Visual** | Headless API key set or cloud API wanted | **`gemini`** *(headless API, zero Chrome)* | `gateway`, `open-media`, `offline`, optional `google-flow` CDP |
| **Visual** | Zero API keys configured yet | **`open-media`** *($0 keyless PD/CC0/CC-BY stock: NASA / Wikimedia / Archive)* or **`offline`** *(smoke test)* | `gemini`, `gateway`, optional `google-flow` CDP |
| **Voice/TTS** | Vietnamese (`vi`) | **`vieneu`** *(local 48 kHz CUDA `requirements/vieneu.txt` or torch-free CPU ONNX `requirements/vieneu-onnx.txt`)* | `omnivoice`, `auto`, `none`, optional `elevenlabs` CDP |
| **Voice/TTS** | English (`en`) + CUDA (`gpu_low`/`gpu_mid`/`gpu_high`) | **`chatterbox`** *(MIT Chatterbox-Turbo, ~1.5–2.2 GB VRAM, paralinguistic tags; opt-in `requirements/chatterbox.txt`)* | `kokoro`, `qwen3-tts`, `omnivoice`, `f5-tts`, `auto`, `none` |
| **Voice/TTS** | Multilingual / 600+ langs or Voice Design (`multi`) | **`omnivoice`** *(Apache-2.0 `k2-fsa/OmniVoice`, 600+ langs zero-shot + Voice Design)* or **`qwen3-tts`** *(Voice Design / CustomVoice)* | `kokoro`, `chatterbox`, `vieneu`, `auto`, `none` |
| **Voice/TTS** | `cpu_only` or 0-VRAM English fallback | **`kokoro`** *(Apache-2.0 Kokoro-82M, 0 VRAM CPU; `requirements/kokoro.txt`)*, **`vieneu`** *(CPU ONNX)*, or **`none`** *(0 Python deps)* | `auto`, optional `elevenlabs` CDP |
| **Publish** | Default for all users | **`--stage-only`** *(local bundle)* | Multi-platform CDP (`youtube`, `facebook`, `tiktok` via isolated `CDP_PUBLISH_*`) |

**1-Turn Prompt:**
> Detected `<platform>`, `<hardware.tier>`, `ffmpeg` ready. Reply "defaults" or pick:
> 1. **Visual:** `<Recommended>` (`gemini` / `gateway` / `open-media` / `offline` / optional `google-flow` CDP)
> 2. **Language & TTS:** `<lang>` + `<Recommended>` (opt-in local TTS or `none`)
> 3. **Aspect & Publish:** `<9:16 | 16:9>`, **`--stage-only`** *(Recommended)* or live CDP (`youtube,facebook,tiktok`)
> 4. **Channel Preset (optional):** `assets/channels/<name>.json`

---

## Opt-In Python TTS Install Lookup (Only With User Consent)
*All 6 local Python TTS adapters below are runnable today (plus `provider: "auto"`, optional `elevenlabs` CDP, and built-in `"none"` silent-cinema). Install ONLY the engine the user selects:*

| Engine | Install Command | `.env` Python Override (falls back to `VIDEOGEN_TTS_PYTHON`) |
| :--- | :--- | :--- |
| `chatterbox` | `pip install -r requirements/chatterbox.txt` | `CHATTERBOX_PYTHON` (+ optional `CHATTERBOX_REF_AUDIO`, `CHATTERBOX_DEVICE`) |
| `vieneu` | `pip install -r requirements/vieneu.txt` *(CUDA)* or `pip install -r requirements/vieneu-onnx.txt` *(CPU ONNX)* | `VIENEU_PYTHON` (+ optional `VIENEU_BACKEND=auto\|cuda\|onnx`) |
| `omnivoice` | `pip install -r requirements/omnivoice.txt` | `OMNIVOICE_PYTHON` (+ optional `OMNIVOICE_MODEL`, `OMNIVOICE_REF_AUDIO`) |
| `qwen3-tts` | `pip install -r requirements/qwen3-tts.txt` | `QWEN3_TTS_PYTHON` (+ optional `QWEN3_TTS_MODEL`, `QWEN3_TTS_SPEAKER`) |
| `kokoro` | `pip install -r requirements/kokoro.txt` *(0-VRAM CPU; Linux: `espeak-ng`)* | `KOKORO_PYTHON` (+ optional `KOKORO_VOICE`, `KOKORO_DEVICE=cpu`) |
| `f5-tts` | `pip install -r requirements/f5-tts.txt` | `F5_PYTHON` (+ `F5_REF_AUDIO`, `F5_REF_TEXT`) |

---

## Step 3: Smoke Test -> Scaffold -> Preflight -> Produce
```bash
# Optional offline smoke test (zero keys, zero Chrome):
mkdir -p renders/hello_world_offline
ffmpeg -y -f lavfi -i color=c=#1E3A5F:s=1280x720:d=1 -frames:v 1 renders/hello_world_offline/shot_01.png
ffmpeg -y -f lavfi -i color=c=#8C4A1C:s=1280x720:d=1 -frames:v 1 renders/hello_world_offline/shot_02.png
./videogen validate examples/storyboards/hello_world_offline.json --json && ./videogen assemble examples/storyboards/hello_world_offline.json

# Scaffold (.env created ONLY if absent + canonical v2 storyboard):
./videogen init --slug ep01 --lang en --visual gemini --tts none --aspect 9:16 --platforms youtube,facebook,tiktok [--channel-preset assets/channels/<name>.json] --json

# Edit storyboards/ep01.json (canonical shots[]: id, duration_sec, prompt, optional voice.{speaker,text,voice_delay_sec}), then preflight:
./videogen validate storyboards/ep01.json --json
./videogen plan storyboards/ep01.json --stage-only [--max-paid-calls <N>] --json

# Produce local staging bundle & run deterministic FFmpeg QC gate:
./videogen run storyboards/ep01.json --stage-only [--max-paid-calls <N>]
./videogen qc output/ep01_master_1080p.mp4 --storyboard storyboards/ep01.json --json

# Optional live CDP publish (runs pre-upload QC automatically unless --skip-qc):
./videogen upload storyboards/ep01.json [--channel <alias>] [--schedule "DD/MM/YYYY HH:mm"] [--skip-qc]
./videogen facebook storyboards/ep01.json [--draft | --schedule "DD/MM/YYYY HH:mm"] [--skip-qc]
./videogen tiktok storyboards/ep01.json [--schedule "DD/MM/YYYY HH:mm"] [--skip-qc]
```

---

## Common Errors -> Exact Fix
| Error / Signal | Exact Fix |
| :--- | :--- |
| `UNRESOLVED_PLACEHOLDER` | Replace `${...}` at the reported JSON Pointer `path` with a concrete value. |
| `MISSING_ASSET_FILE` | Place missing `bgm_path`/`ref_audio`/ingredient on disk, or set `audio_mix.bgm_volume: 0` and omit `bgm_path`. |
| `WPS_DENSITY_OVERFLOW` | Trim `/shots/<i>/voice/text` to suggested word count or raise `/shots/<i>/duration_sec`. |
| `MISSING_PROMPT_GUARDRAIL` | Append `CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. AUDIO: SFX ONLY.` to `/shots/<i>/prompt`. |
| `UNCONFIGURED_CHANNEL_ALIAS` | Map alias in `.env` `YOUTUBE_CHANNELS_JSON`, or pass `--stage-only`. |
| `missing_env` (`GEMINI_API_KEY` / `VIDEOGEN_GATEWAY_URL`) | Set key/URL in `.env`, or pass `--provider offline` on `plan`/`run` (or `--visual offline` on `init`). |
| `missing_dep` / `TTS_MISSING_DEP` | With user consent: run reported `install_cmd` (`pip install -r requirements/<engine>.txt`) + set `env_var` (`VIDEOGEN_TTS_PYTHON`); CPU fallback: `--tts kokoro` (0-VRAM CPU), `--tts vieneu` (`backend: "onnx"`), or `--tts none` (`"tts": false`). |
| `FILE_EXISTS` on `init` | Pick a new `--slug` or pass `--force`. |
| `QC_FAILED` (black / frozen / silent / invalid container) | Inspect with `./videogen qc <video.mp4> --storyboard <sb> --json`, fix broken shot/audio and re-run `./videogen assemble`, or pass `--skip-qc` to override intentionally. |
| `MAX_PAID_CALLS_EXCEEDED` / `budget_exceeded` | Raise `--max-paid-calls <N>` (or `VIDEOGEN_MAX_PAID_CALLS`), reuse cached renders, or switch to `--provider open-media` / `--provider offline`. |
| `OPEN_MEDIA_NO_LICENSED_MATCH` | Refine the shot prompt keywords, set `model: "auto"` (NASA/Wikimedia/Archive), or pin a verified PD/CC0/CC-BY asset via `shots[].open_media_id` (`nasa:<id>`, `wikimedia:File:<name>`, `archive:<identifier>`). |
| `cdp_offline` / CDP isolation error | Prefer headless `gemini`/`gateway` + `--stage-only`; for CDP, separate `CDP_RENDER_*` and `CDP_PUBLISH_*` ports/profiles. |

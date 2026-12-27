---
name: omni-video-prompts
description: |
  Video prompt engineering guide for Google Omni 1.2 Flash (backward-compatible with Omni 1.1 Flash and Veo 3.1) across headless Gemini API, HTTP gateways, and optional Google Flow CDP. Covers multi-beat Timeline Prompting, positive-only physical direction, SFX-only audio separation, Safety Filter hygiene, and Zero Physical Descriptors for @Character ingredient chips.
---

# Google Omni 1.2 Video Prompting & Storyboard Standards

Write **one self-contained, production-ready prompt per shot** for Google Omni 1.2 Flash via the official headless Gemini API (`gemini/gemini-omni-1.2-flash`), OpenAI-compatible HTTP gateways (`gateway`), or optional Google Flow CDP (`google-flow`), backward-compatible with Omni 1.1 Flash and Veo 3.1. Always preflight your storyboard with `./videogen validate <storyboard.json> --json`.

---

## 1. Core Principles (Why Prompts Succeed or Drift)

- **Show, Don't Tell:** Describe only what the camera lens physically sees — subject motion, surface materials, light sources, focal length, and spatial composition.
- **No AI Slop:** Omit empty buzzwords (`cinematic`, `epic`, `stunning`, `hyperrealistic`, `masterpiece`). Achieve visual fidelity through concrete lighting (`warm rim light`, `volumetric morning mist`), physical materials (`brushed aluminum`, `weathered limestone`), and camera optics (`35mm lens`, `f/1.8`, `shallow depth of field`).
- **Positive-Only Framing:** Diffusion/transformer models activate tokens even inside negations ("no cars", "no people"). Describe what *is* in the frame (`an empty oak floor reflecting morning light between bare white plaster walls`) rather than listing absent objects.
- **Prevent Image Compensation:** For minimalist or everyday scenes, explicitly specify backdrop, surface texture, color temperature, and negative space so the model does not invent clutter.
- **Clean Token Structure:** Follow a consistent visual order:
  `[Framing & Camera] + [Primary Subject & Kinetics] + [Environment & Surfaces] + [Lighting, Optics & Palette]`

---

## 2. Multi-Beat Timeline Prompting (Shorts & Widescreen)

Holding one static camera angle longer than 2.5–3.0s slows retention. Omni 1.2 Flash interprets inline timecode markers to perform crisp cuts inside a single 6s–10s clip:

- **Exploratory / Narrative Beats (16:9 or calm 9:16):** **3–5 micro-scenes** (2.0s–3.0s each).
- **High-Tempo Action / Shorts Hooks (9:16):** **4–6 micro-scenes** (1.5s–2.0s each) alternating shot scale and camera energy.

```text
[Framing & overall visual style]
[0.0s - 2.0s]: [Shot 1: Low-angle wide establishing shot + initial kinetics]
[2.0s - 4.0s]: [Cut keyword: Rapid cut to] [Shot 2: Medium tracking shot + action]
[4.0s - 6.0s]: [Cut keyword: Hard cut to] [Shot 3: Tight close-up + focal detail]
[6.0s - 8.0s]: [Cut keyword: Whip pan to] [Shot 4: Orbital tilt + environmental shift]
[8.0s - 10.0s]: [Cut keyword: Snap zoom in on] [Shot 5: Closing visual beat]
AUDIO: SFX ONLY — [3–4 synchronized diegetic sound effects]. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.
```

### Reliable Camera Cut Keywords
- `Rapid cut to:` / `Hard cut to:` — crisp angle or scale switch.
- `Whip pan to:` — fast lateral camera swing with directional motion blur.
- `Snap zoom in on:` / `Fast push-in to:` — rapid focal punch onto a key detail.
- `Match cut to:` — continuity cut linking matching geometry or motion direction.
- `Smash cut to:` — sharp contrast between stillness and high-energy movement.

---

## 3. Audio Separation & Independent TTS Architecture

1. **Visual Provider = Pure Diegetic SFX Only (Mandatory):**
   Never put spoken dialogue or voiceover quotes inside a video generation prompt. End every video prompt with:
   `AUDIO: SFX ONLY — [concrete ambient/physical sounds]. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.`
   This eliminates voice clashes, prevents hallucinated burned-in subtitles, and keeps rendered clips clean for compositing.
2. **TTS Layer = Single Source of Spoken Audio:**
   Place all spoken lines under `shots[].voice` (`speaker`, `text`, `voice_delay_sec`) and configure `voice.provider` (`auto`, `chatterbox`, `vieneu`, `omnivoice`, `qwen3-tts`, `kokoro`, `f5-tts`, `elevenlabs`, or `none`). During `./videogen assemble`, FFmpeg mixes TTS narration over diegetic SFX and aligns `libass` ASS/SRT subtitles with `voice_delay_sec`.

---

## 4. Valid `schema_v2.json` Storyboard Example

This canonical v2 storyboard validates cleanly via `./videogen validate <file> --allow-placeholders --json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/ziafu000/VideoGenEngine/main/examples/storyboards/schema_v2.json",
  "version": "2.0",
  "project_name": "vault_mystery_short",
  "title": "The Mountain Vault Blueprint",
  "geometry": {
    "aspect_ratio": "9:16",
    "resolution": "1080p",
    "fps": 30
  },
  "timeline": {
    "shots_count": 2,
    "duration_per_shot_sec": 8,
    "total_duration_sec": 16
  },
  "visuals": {
    "provider": "gemini",
    "model": "gemini-omni-1.2-flash",
    "image_model": "gemini-nano-banana-3",
    "pacing": "motion_video",
    "style": "documentary_live_action"
  },
  "voice": {
    "provider": "auto",
    "language": "en",
    "target_density_wps": 2.5
  },
  "subtitles": {
    "enabled": true,
    "hardsub": true,
    "style": "bouncy_neon"
  },
  "audio_mix": {
    "voice_volume": 1.0,
    "sfx_volume": 0.25,
    "bgm_volume": 0
  },
  "distribution": {
    "mode": "stage_only",
    "targets": ["youtube", "tiktok"]
  },
  "shots": [
    {
      "id": "shot_01",
      "duration_sec": 8,
      "hook_type": "visual_hook",
      "prompt": "Vertical 9:16 documentary live-action sequence: [0.0s - 2.5s]: Low-angle close-up of heavy steel vault locking bolts rotating into place under cool overhead fluorescent light. [2.5s - 5.5s]: Rapid cut to high-angle medium shot of an unmarked white cargo truck rolling through open chain-link gates under crisp midday sun. [5.5s - 8.0s]: Whip pan to a concrete loading dock as gloved hands lift weathered canvas crates from the truck bed, 35mm lens, shallow depth of field. AUDIO: SFX ONLY — heavy steel latch clank, idling diesel truck engine, rattling chain-link gate, dull thud on concrete. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.",
      "voice": {
        "speaker": "narrator",
        "text": "For over a century, everyone thought the original blueprint was sealed inside a mountain vault.",
        "voice_delay_sec": 0.2
      }
    },
    {
      "id": "shot_02",
      "duration_sec": 8,
      "hook_type": "core_argument",
      "prompt": "Vertical 9:16 documentary live-action sequence: [0.0s - 3.0s]: Overhead tracking shot across a brushed-steel archive table lined with rolled drafting tubes under soft directional daylight. [3.0s - 6.0s]: Hard cut to close-up of linen paper unrolling to reveal crisp indigo architectural ink lines with subtle floating dust motes. [6.0s - 8.0s]: Slow push-in on a brass compass resting at the corner of the drawing. AUDIO: SFX ONLY — soft paper unroll, crisp rustle of heavy drafting linen, gentle metallic clink of brass on steel. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.",
      "voice": {
        "speaker": "narrator",
        "text": "In reality, the missing archive sat in plain sight on a public drafting table.",
        "voice_delay_sec": 0.2
      }
    }
  ]
}
```

---

## 5. Safety Filter Hygiene (Policy-Safe Visual Substitutions)

Avoid graphic violence or medical gore wording that triggers automatic video-model refusals. Use stylized physical or atmospheric visual equivalents:

| High-Risk Wording | Policy-Safe Visual Equivalent |
| :--- | :--- |
| `blood`, `bleeding`, `dripping blood` | `glowing energy sparks`, `crimson dust`, `shattered crystal embers` |
| `wounded`, `dying`, `corpse` | `exhausted stance`, `kneeling in fatigue`, `motionless silhouette in mist` |
| `stabbing`, `slashing throat`, `impaling` | `deflecting a luminous thrust`, `impact shockwave`, `clashing crystalline blades` |
| `kill`, `murder` | `defeat`, `vanquish`, `fallen rival` |
| `screaming in agony` | `sharp gasp of shock`, `tense narrowed eyes`, `urgent braced posture` |

---

## 6. Zero Physical Descriptors Rule (`@Character` Ingredient Chips)

When attaching saved character assets via `@Character` chips (`flow_mode: "ingredients"`), the model inherits fixed identity (face, hair color/style, outfit) directly from the chip:

1. **Do NOT repeat fixed appearance in the text prompt** (avoid hair color, facial structure, or static costume details) — conflicting text descriptors cause identity drift.
2. **Avoid proper names that trigger celebrity filters** — refer to characters by role (`the protagonist`, `the traveler`, `the engineer`, `she`, `he`).
3. **Spend 100% of prompt tokens on five dynamic elements:** Action & kinetics, facial expression, camera movement, lighting/atmosphere, and diegetic SFX.

**Avoid:**
> `Medium shot of the traveler with long braided hair and a dark wool trench coat with brass clasps turning on a stone terrace...`

**Prefer:**
> `[0.0s - 3.0s]: Medium shot of the traveler standing on a weathered stone observatory terrace under drifting storm clouds. [3.0s - 6.5s]: Smooth tracking push-in as she turns in three-quarter profile, raising a brass lantern into the wind with a calm, focused expression. [6.5s - 10.0s]: Tight close-up as distant lightning illuminates the horizon, 35mm lens, shallow depth of field, drifting mist. AUDIO: SFX ONLY — low wind gusts, faint lantern chain creak, distant thunder rumble. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.`

---

## 7. Multi-Reference Sheets, Single-First-Frame & Manga Panel Reading Order

For narrative series and action-anime productions, combine this prompt format with the companion director playbooks:
- **Multi-Reference Contact Sheets (`./videogen refsheet`):** Compose 2–9 clean `#808080` character, location, and prop plates into one text-free `1920x1080` (`16:9`) or `1080x1920` (`9:16`) sheet via `./videogen refsheet <imgs...> --labels '...' --aspect 16:9 --json` and paste the emitted `prompt_binding_snippet` into `shots[].prompt` (see [`skills/visual-assets-refsheet.md`](visual-assets-refsheet.md)).
- **Single-First-Frame Prompting (`shots[].first_frame` / `ingredients[]`):** When animating from a single first-frame plate or multi-reference sheet on Gemini Omni, Veo, Kling, Seedance, Gateway, or Google Flow, open `[0.0s - ...]` directly in motion without re-describing static identity details, and keep the guardrail `"Use the attached reference sheet strictly for character, prop, and location identity; do NOT render any grid, panel borders, or split-screen layout."`
- **Multi-Panel Manga / Comic Reading-Order Prompts:** When generating multi-panel still layouts (`visuals.pacing: "static_cuts"` or image-mode storyboard keys in `schema_v2.json`), declare exact panel count, strict reading direction (`top-left -> top-right -> bottom-left -> bottom-right` or explicit right-to-left manga order), clean black/white gutters, and `STRICTLY NO SPEECH BUBBLES. NO ON-SCREEN TEXT.` so sequential visual beats stay legible.
- **Directing & Fight Choreography:** Use [`skills/film-director.md`](film-director.md) for beat breakdowns, 5s `--720p` pre-flight tests, and `N -> N+1` continuity audits, and [`skills/action-anime-director.md`](action-anime-director.md) (plus `examples/storyboards/template_anime_fight_16x9.json`) for simultaneous action/reaction, 4-beat impact weight, active camera rigs, and sound-led SFX taxonomy.

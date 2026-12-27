---
name: film-director
description: |
  Multi-shot showrunner and directing workflow for VideoGenEngine storyboards. Covers beat breakdown, multi-location spatial escalation, 5-second low-resolution pre-flight testing before full batch rendering, and shot-to-shot cut-continuity auditing (position, movement vector, prop state, and environmental damage carryover).
---

# Film Director — Multi-Shot Showrunner Workflow

Use this playbook before authoring or revising multi-shot `schema_v2.json` storyboards. Pair with [`skills/action-anime-director.md`](action-anime-director.md) for combat choreography and [`skills/visual-assets-refsheet.md`](visual-assets-refsheet.md) for character/location identity locking.

---

## 1. The 4-Stage Showrunner Loop

1. **Beat Breakdown (1 Job Per Shot):**
   Assign every shot a single dramatic function before writing camera language:
   - `Establish` — spatial geography, light temperature, and initial distance between subjects.
   - `Escalate` — raise stakes via tighter framing, faster tempo, or environmental shift.
   - `Turn` — surprise tactic, reveal, or momentum reversal.
   - `Climax` — highest kinetic or emotional peak of the sequence.
   - `Aftermath` — physical consequence, settling debris, and posture shift.
2. **Multi-Location Spatial Escalation:**
   Never trap an entire sequence in one static room or flat background. Progress across **2–3 linked spatial zones** so every act transition refreshes architecture, silhouette, and lighting:
   - *Zone A (Approach):* Open or elevated space showing full silhouettes (e.g., rain-slick bridge span).
   - *Zone B (Compression):* Tight bottleneck forcing close-quarters framing (e.g., narrow archway or shattered railing).
   - *Zone C (Payoff Arena):* Distinct elevation or light shift for the climax (e.g., flooded courtyard beneath warm paper lanterns).
3. **5-Second Low-Res Test Before Full Render:**
   Before committing paid API calls or full 1080p batch renders, validate the storyboard and render **one representative 5s–6s hero shot** at fast/low-res settings to lock motion tempo, palette, and reference-sheet identity:
   ```bash
   ./videogen validate storyboards/<slug>.json --json
   ./videogen plan storyboards/<slug>.json --stage-only --json
   ./videogen render storyboards/<slug>.json shot_01 --720p --max-paid-calls 1
   ```
   Inspect the test clip with `./videogen verify renders/<slug>/shot_01.mp4` before unlocking the full sequence.
4. **Full Render, Assembly & Deterministic QC:**
   Once Shot 1 locks look and motion, run the full sequence locally and gate with FFmpeg QC:
   ```bash
   ./videogen run storyboards/<slug>.json --stage-only --max-paid-calls <N>
   ./videogen qc output/<slug>_master_1080p.mp4 --storyboard storyboards/<slug>.json --json
   ```

---

## 2. Shot-to-Shot Cut Continuity Audit (`Shot N End -> Shot N+1 Start`)

Before rendering, audit every adjacent cut (`shot_01 -> shot_02`, `shot_02 -> shot_03`, etc.). Write the **exact exit state** of Shot N into the **opening 0.0s beat** of Shot N+1:

| Continuity Axis | What to Check (`Shot N` End -> `Shot N+1` Start) | Common Drift & Fix |
| :--- | :--- | :--- |
| **Screen Position & 180° Axis** | Subject on screen-left at the end of Shot N starts on screen-left in Shot N+1 (unless an explicit orbital camera move crosses the line). | *Drift:* Fighters swap sides silently between cuts. *Fix:* Anchor `screen-left` / `screen-right` explicitly in the `[0.0s - ...]` beat of Shot N+1. |
| **Movement Vector** | Direction and speed of travel carry smoothly across the cut (exiting right enters from left moving right; upward leap falls downward). | *Drift:* Character leaps up in Shot N, then stands flat on the ground in Shot N+1. *Fix:* Open Shot N+1 mid-air or at landing impact. |
| **Prop & Weapon State** | Drawn weapons remain drawn; empty hands stay empty; active glows or ignited blades persist without resetting. | *Drift:* Sheathed sword teleports back into scabbard. *Fix:* Restate active prop hand (`blade gripped low in right hand`) at `0.0s`. |
| **Wardrobe & Damage Carryover** | Torn sleeves, wet hair, scorched armor, cracked stone gauntlets, and dust persist across all subsequent shots. | *Drift:* Damaged cloak heals magically on the next cut. *Fix:* Append a compact 3–5 word carryover delta (e.g., `torn left cloak hem, cracked right gauntlet`) to every later shot. |
| **Environment & Light State** | Broken railings, shattered lantern glass, kicked-up mist, and shifted lighting stay broken and lit consistently. | *Drift:* Smashed pillar reappears intact. *Fix:* Reference the fresh debris in the environment clause of Shot N+1. |

---

## 3. Directing Timecodes & Pacing in `schema_v2.json`

- **Beat Cadence:** Keep each internal beat between `1.5s` and `2.5s` inside a `6s`–`8s` shot (`[0.0s - 2.0s]`, `[2.0s - 4.0s]`, `[4.0s - 6.0s]`).
- **Cut Motivation:** Link shots on kinetic peaks (a blade deflection, a foot plant, a sudden head turn) rather than dead pauses.
- **Guardrail Enforcement:** End every motion-video shot prompt with `AUDIO: SFX ONLY — <concrete foley>. NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.` so `./videogen validate --json` passes with 0 warnings and post-production audio stays clean.

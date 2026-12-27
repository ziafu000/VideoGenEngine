---
name: action-anime-director
description: |
  Clean-room 2D/3D action-anime fight directing playbook for VideoGenEngine. Covers simultaneous action/reaction choreography, 3-beat flurry structure with per-fighter color trails, 4-beat impact weight without white-flash obscuration, Rule of Three tactical payoff, active anime camera rigs, tiered impact frames, mid-action style shifts, and sound-led SFX taxonomy.
---

# Action-Anime Director — Choreography, Camera Rigs & Impact Craft

Load this skill when directing high-tempo 2D/3D anime combat or kinetic action shots in `schema_v2.json`. Keep every prompt concrete, physical, and free of third-party franchise names.

---

## 1. Simultaneous Action & Reaction (Never Turn-Based)

Turn-based staging ("Fighter A swings, pauses, Fighter B blocks, pauses, Fighter B counters") kills momentum. Couple offense and defense **inside the exact same time window**:
- **Avoid:** `Fighter A slashes downward. Then Fighter B raises a gauntlet and punches back.`
- **Prefer:** `As Fighter A's crescent blade whips diagonally down from screen-left, Fighter B simultaneously steps inside the arc, angling an obsidian forearm to deflect the steel skyward while driving a low shoulder check into Fighter A's ribs.`

---

## 2. 3-Beat Flurry Structure & Per-Fighter Color Trails

Organize fast close-quarters exchanges into a legible **3-beat flurry** inside 2–3 seconds:
1. **Probe / Feint:** High-speed opening strike forcing a visual commitment.
2. **Forced Deflection:** Hard parry or sidestep that redirects force and opens an angle.
3. **Angle-Break Strike:** Immediate follow-through exploiting the displaced guard.

**Per-Fighter Color Trails:** Assign each combatant one distinct, constant motion-smear hue across the whole duel (e.g., **electric cyan** arcs for Fighter A vs. **molten amber** arcs for Fighter B). Contrasting trails keep overlapping limb/weapon velocity instantly readable at 24 fps.

---

## 3. 4-Beat Impact Weight (Never Hide Contact With a White Flash)

Blinding full-screen white flashes erase impact readability. Show every heavy blow through **4 visible physical stages**:
1. **Crisp Contact:** Show the exact collision frame — steel meeting stone, fist compressing fabric, boot planting on chest — in sharp silhouette.
2. **Body Yield:** Torso folds, shoulder snaps back, knees buckle, or boots skid across wet masonry.
3. **Secondary Motion:** Hair whips across the face, cloak hems and belts snap half a beat behind the body recoil.
4. **Environment Break:** Radial dust ring, cracked flagstones, splintered timber railing, or blasted rainwater sheet reacting to the force.

---

## 4. Rule of Three Tactical Payoff

Give short duels narrative intelligence through a 3-step tactical arc:
- **Beat 1 (Establish):** Introduce a signature move or terrain element (e.g., leaping off a hanging lantern beam); the opponent reads and counters it cleanly.
- **Beat 2 (Pressure):** Repeat the setup faster; the opponent braces aggressively for the exact same angle.
- **Beat 3 (Subvert & Payoff):** Feint into the expected path, then break the pattern (sever the chain, drop beneath the guard, or rebound off the wall) to land the decisive blow.

---

## 5. Active Anime Camera Rigs

| Camera Rig | Physical Lens Behavior | Best Used For |
| :--- | :--- | :--- |
| **Arm-Pullback Rig** | Lens rides directly behind the striking shoulder/wrist, whipping forward along the blow's arc straight into impact. | Launching punches, thrusting blades, visceral lunge weight. |
| **Fall-First Rig** | Camera drops *ahead* of a falling or diving fighter while tilted steeply upward, framing architecture rushing past. | Rooftop drops, aerial counters, vertical zone transitions. |
| **Wide-to-Flurry Dive** | Opens wide to establish arena spacing, then plunges rapidly into a tight handheld close-up as guards collide. | Opening combat engagements and sudden tempo spikes. |
| **Bullet-Time Orbit** | Smooth 90°–180° lateral arc around a suspended mid-air clash while rain droplets and sparks drift in ultra-slow motion. | Mid-air parries, Rule-of-Three reversals, climactic lockups. |

---

## 6. Tiered Impact Frames & Mid-Action Style Shifts

Scale stylization strictly to blow intensity so finishers feel earned:
- **Light Jab / Graze:** `0` impact frames — clean smear frames and cloth snap only.
- **Heavy Parry / Guard Break:** `1–2` brief high-contrast monochrome flash frames highlighting directional speed-lines around the contact point.
- **Decisive Finisher:** `2–4` stark black-and-white sumi-ink / inverted-silhouette impact frames radiating shockwave geometry, snapping immediately back into full color for body recoil and environmental shatter.

**Mid-Action Art-Style Transitions:** At peak velocity or impact release, shift briefly from polished cel-shaded anime into raw charcoal/ink brush linework with jagged motion smears, then snap back to crisp rim-lit color as the fighters land.

---

## 7. Sound-Led Action SFX Taxonomy & Audio Hygiene

Write diegetic foley matched to exact strike outcomes:

| Strike Outcome | Concrete SFX Vocabulary |
| :--- | :--- |
| **Miss / Whiff** | Sharp air rush, hollow wind shear, whipping sleeve snap |
| **Graze** | Taut fabric rip, scraping steel edge, dry hiss across armor |
| **Block / Parry** | Sharp metallic crack, resonant steel ring, heavy stone-on-stone skid |
| **Clean Hit** | Heavy low-end thud, compressed air-burst boom, cracking masonry and scattering gravel |

**Clean Audio Separation:** Whenever ending a prompt with `AUDIO: SFX ONLY.`, **strip every conflicting music cue** (no "orchestral swell", "taiko drums", "synth drop", or "dramatic score"). Pair with `NO MUSIC. CLEAN FOOTAGE ONLY. STRICTLY NO ON-SCREEN TEXT. NO SUBTITLES. NO CAPTIONS.` so diegetic impact SFX stays crisp for FFmpeg mixing.

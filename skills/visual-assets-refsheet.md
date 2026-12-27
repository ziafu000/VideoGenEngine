---
name: visual-assets-refsheet
description: |
  Visual asset preparation and Multi-Reference Contact Sheet workflow for VideoGenEngine. Covers neutral #808080 character identity sheets, empty location plates, prop specs, composing 2-9 assets via `./videogen refsheet`, descriptive visual-identity profiling without third-party IP names, and cross-shot wardrobe/prop carryover verification.
---

# Visual Assets & Multi-Reference Sheet Workflow (`./videogen refsheet`)

Lock character, prop, and environment identity **before** generating motion shots. Video models stay far more consistent when given a clean, text-free multi-reference contact sheet paired with explicit spatial slot bindings.

---

## 1. Preparing Clean Source Asset Plates

Generate or supply individual high-contrast source images before building a contact sheet:

| Asset Type | Background & Framing | Strict Cleanliness Rules |
| :--- | :--- | :--- |
| **Character Identity Sheet** | Solid flat neutral gray `#808080` studio backdrop; full-body front + three-quarter stance under even diffuse lighting. | Strictly **zero** text labels, names, arrows, watermarks, or stat overlays on the image. |
| **Empty Location Plate** | Wide architectural or terrain plate showing floor surfaces, structural lines, weather, and primary light direction. | **Zero people** in frame; describe open empty surfaces positively (`empty rain-slick basalt stones`) so no stray figures spawn. |
| **Prop & Gear Spec** | Neutral `#808080` backdrop showing exact silhouette, scale cues, material finish, and active/damaged state (e.g., sheathed vs. drawn). | Clean isolated silhouette with crisp material specular highlights and zero UI text. |

---

## 2. Descriptive Visual-Identity Profiling (Zero Third-Party IP Names)

Never use copyrighted anime, film, or game franchise/character names as style or appearance shortcuts. Define every original character from **5 concrete visual anchors**:
1. **Silhouette & Proportions:** Stance, build, distinctive outline (e.g., cropped storm cloak over slender athletic frame vs. broad armored shoulders).
2. **Garment Layering:** Exact outer/mid/base pieces, wraps, straps, and footwear.
3. **2–3 Hue Palette:** Dominant base hue, structural secondary hue, and one high-visibility kinetic accent hue (matching their combat trail color).
4. **Surface Materials:** Matte waxed canvas, brushed dark steel, chipped volcanic stone, translucent oiled paper.
5. **Signature Prop:** One unmistakable silhouette object carried consistently across shots.

---

## 3. Composing Multi-Reference Contact Sheets (`./videogen refsheet`)

Combine **2 to 9** prepared images into one text-free `1920x1080` (`16:9`) or `1080x1920` (`9:16`) contact sheet using native FFmpeg (`scale`/`pad`/`xstack` onto `#808080` neutral gray, 0 npm dependencies):

```bash
./videogen refsheet \
  assets/refs/kurohane.png \
  assets/refs/tetsuro.png \
  assets/refs/rain_bridge.png \
  assets/refs/lantern_courtyard.png \
  --labels 'Kurohane,Tetsuro,Rain Bridge,Lantern Courtyard' \
  --aspect 16:9 \
  --out renders/refsheets/rooftop_duel_sheet.png \
  --json
```

Or pass comma-separated paths via `--images a.png,b.png,c.png,d.png`.

### Deterministic Grid Layouts
- **`16:9` (`1920x1080`):** `2 -> 1x2`, `3 -> 1x3`, `4 -> 2x2`, `5–6 -> 2x3`, `7–9 -> 3x3`
- **`9:16` (`1080x1920`):** `2 -> 2x1`, `3 -> 3x1`, `4 -> 2x2`, `5–6 -> 3x2`, `7–9 -> 3x3`

### Binding the Contact Sheet in Prompts
Read `slots[]` (`position_label`, `label`) and `prompt_binding_snippet` from `--json` output, attach the composed PNG as `first_frame` or `ingredients[]`, and paste the binding snippet at the head of each shot prompt:

```text
Reference sheet layout (16:9, 2x2 grid): top-left = Kurohane; top-right = Tetsuro; bottom-left = Rain Bridge; bottom-right = Lantern Courtyard. Use the attached reference sheet strictly for character, prop, and location identity; do NOT render any grid, panel borders, or split-screen layout.
```

> **Why no text on the PNG?** Video models frequently copy printed typography directly into generated frames. Keeping the contact sheet purely visual on `#808080` gray and binding slot positions in text prevents text leakage completely.

---

## 4. Cross-Shot Wardrobe & Prop Carryover Checklist

- Keep the **same contact sheet and slot ordering** across every shot in a scene so identity anchors never drift.
- Do **not** re-describe unchanging hair/face/costume baselines when the sheet or `@Character` chips are attached — spend tokens on motion, camera rig, lighting, and SFX.
- Carry **state deltas** forward explicitly across cuts (`torn left storm-cloak hem`, `spiderweb crack across right obsidian gauntlet`, `water-darkened bandages`) so physical consequences accumulate cleanly from Shot 1 to the finale.

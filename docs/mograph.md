# mograph — rendered motion graphics

CapCut is where the edit lives. Footage, cuts, layouts, camera moves, ramps, seams, logo pops
and the endcard stay **native** so the editor can drag every one of them. What CapCut does
badly — kinetic Arabic typography, counters, drawn callouts, the CTA card — and what `qa`
cannot see when it is native, is authored as a small HTML/JS template and rendered to a
clip. The clip is placed above the picture as a `--generated` medium, with a sidecar that can
re-render it.

```bash
capcutctl mograph list
capcutctl mograph preview --template keyword-super --params '{"text":"أسرع بعشر مرات"}' --out sheet.png
capcutctl mograph add --project NAME --template keyword-super --params '{"text":"أسرع"}' --say "أسرع" --dry-run
capcutctl mograph add --project NAME --template keyword-super --params '{"text":"أسرع"}' --say "أسرع"
capcutctl mograph rerender --project NAME --id keyword-super-4900 --params '{"text":"أسرع بكثير"}'
```

In a full edit, graphics are declared in `edit.json` and `capcutctl build` renders, anchors
and places them all (see the `capcut-editing` skill).

## What it guarantees

| Property | How |
|---|---|
| **Deterministic** | A template's picture at `t` is a pure function of `(params, t)`. The runtime freezes `Date.now`, `performance.now`, `requestAnimationFrame`, CSS animations/transitions and `will-change` (layer caching re-used stale rasters), and seeds `Math.random`. Tested: two runs are byte-identical, and frame N rendered alone equals frame N in sequence. |
| **Tight** | The renderer crops to the union of what every element paints across every frame (its box widened by text-shadow, box-shadow and filter blur/drop-shadow, `MG.reach`), plus the template's pad. Never a full-frame overlay; the crop's outer edge is transparent (tested). |
| **Exactly placed** | Templates draw on a real 1080×1920 canvas, so the crop box is the canvas position. `mograph.place` turns it into CapCut clip scale and half-canvas transform (y up). |
| **On-brand** | Colours, type, easing and frame timings come from `presets/profile.json` tokens. Templates contain no literal colours or font names (a test enforces it). |
| **Arabic-correct** | IBM Plex Sans Arabic (600/700, OFL, bundled in `mograph/fonts/`) loads before layout; a template whose text fell back to another face refuses (`MOGRAPH_FONT_FALLBACK`). Text animates by **word**, never by letter, so joined forms stay joined. |
| **Safe** | Default placements stay inside the profile's text bands, which end above the captions (y 634 in a split, y 1402 on a full face). `number-pop` and a `hook-title` of two lines are too high for a split: they cover the captions there. A box in the platform UI zones refuses (`MOGRAPH_SAFE_ZONE`) unless `--allow-unsafe`, before a frame is encoded, with the box, each overlap in px and a `params.center` to try. A draft whose canvas is not the profile's refuses (`MOGRAPH_CANVAS`). |
| **Paired sound** | Each template names its cue (`pop`, `impact`, `enter`, `select`…, mapped through `presets/sfx.json` accents). `mograph.place` writes it on `mograph-sfx`; where CapCut never downloaded it, a neutral sound from `assets/sfx` plays, and the report says so (`standIn`). |
| **Owned & idempotent** | Output is tagged `mograph:<id>` / `mograph:sfx:<id>`; placing the same id replaces it with the same ids. `build` prunes graphics its plan no longer names. |
| **Never overwrites what plays** | A render is `mograph/<id>-<fingerprint>.mov` (or `.png`), written to `.partial` and renamed, so a re-render with new params never touches the file the draft uses until its transaction lands. The fingerprint covers the template, the runtime, the params, the profile and the bytes of any local file a param names (a logo). `mograph/.render/<id>.json` records each finished render at once, so a build refused on a later graphic reuses the earlier ones. |
| **Keeps your levels** | `rerender` and a rebuild carry the replaced clip's and cue's volume and audio fade onto the new ones, so a pop turned down in CapCut stays down. An explicit `clipVolume` / `sfxVolume` on the op (or `--no-sfx` for a scene) still wins. `rerender` also keeps the graphic where it sits now (after a ripple or a hand move; it reports `moved`), and the placement's `sfx: null` / `--no-sfx` and `allowUnsafe`. |

## Formats

| Format | Use | CapCut |
|---|---|---|
| `prores` (default for `motion: 'rich'`) | ProRes 4444, **premultiplied** alpha, bt709 — CapCut composites ProRes alpha as premultiplied; a straight file painted a callout's glow tail solid yellow (a real edit, 2026-10-11). `gate` fails `alpha-premultiplied` on any leaking overlay; `capcutctl alpha FILE` fixes one in place | Imported as a video clip. `importVerified: false` until the checklist below passes. |
| `png-still` (default for `motion: 'pop'`/`'slide'`) | The template's hold frame as a transparent PNG | A native photo clip with an eased pop (harvested FreeCurveInOut handles), fully editable. |
| `webm` | VP9 alpha, for looking at a render in a browser | **Never placed** — `mograph.place` refuses it. |

## Mac acceptance checklist (G) — run once per CapCut build

The alpha import cannot be verified outside CapCut. Until this passes on the target build,
every ProRes graphic is `importVerified: false` and `gate` reports `mograph-import` as a WARN
that the hand-off must name.

1. On a disposable copy: `capcutctl mograph add --project TEST --template keyword-super --params '{"text":"Test"}' --at 1`, plus a `number-pop` and a `callout-box` over footage.
2. Open in CapCut. The graphic plays, is **transparent** over the footage, sits where
   `mograph preview` showed it, and can be moved/scaled in the UI.
3. **Edges:** zoom to 400% on a text edge over a white and a black frame. No dark or light
   fringe (a fringe means premultiplied/straight alpha is being misread).
4. **Colour:** render `cta-card` (brand fill) and sample the chip in a CapCut export
   frame: within ΔE < 2 of the profile's `tokens.color.brand`. A shift means a colour-matrix mismatch.
5. **Export:** a native export (explicit request only) keeps the graphic and its alpha.
6. Record the CapCut version and result in `docs/oracle.md`, then set
   `IMPORT_VERIFIED = true` in `src/mograph.mjs` (per build if they differ).

If step 3 or 4 fails, switch the affected templates to `png-still` where their motion allows,
and file the finding before changing the encoder.

## Writing a template

A template is `mograph/templates/<id>.html`: it loads `../runtime.js` and calls `MG.define`.
Read `mograph/runtime.js` for the full contract; the essentials:

```js
MG.define({
  name: 'my-template', sfx: 'pop', motion: 'rich', pad: 24,
  build(root, params, tokens, mg) { /* create DOM once, in canvas pixels */ return state; },
  duration(params, tokens, mg) { return seconds; },
  still(params, tokens, mg) { return holdSeconds; },     // png-still frame / preview
  seek(t, state, mg) { /* set every animated property for time t — pure */ },
});
```

Rules (from the profile's motion grammar):

- Colours via `mg.color('brand')`, sizes via `tokens.type`, easing via `mg.ease.enter/exit/pop`,
  timings in frames via `tokens.frames` and `mg.F(n)`. No literals.
- Entrances ease (`enter`), exits are faster (`exit`); pops overshoot at most 6%.
  Linear only for counters and progress.
- Arabic by word (`mg.words`), direction-aware entrances. Latin digits (`mg.digits`).
- Nothing spins or loops forever, no rotation, one font family, no text that repeats the
  whole spoken sentence.
- Default placement inside `mg.input.zones.textBands[params.layout]`.
- Add the template to `test/mograph-templates.test.mjs` (render, determinism, safe zone,
  Arabic, literal lint) and look at its `mograph preview` sheet before shipping it.

## Scenes

Templates sit *over* the picture. A **scene** *is* the picture for one to three seconds: a
full-frame 1080×1920 insert or transition with its own camera, motion blur, film grain and
synthesised sound. It covers the opener, the hook slam, the breather between sections, the reveal and the
name card. Scenes live in `mograph/scenes/<id>.js` on the canvas runtime
`mograph/scenes/runtime.js`, and share the templates' contract: the picture at `t` is a pure
function of `(params, t)`.

```bash
capcutctl mograph scenes
capcutctl mograph scene-preview --scene word-slam --params '{"text":"صُنع بالكود","then":"بأمر واحد"}' --out sheet.png
capcutctl mograph scene-render  --scene word-slam --params '{"text":"صُنع بالكود"}' --out slam.mp4 --format mp4
capcutctl mograph add --project NAME --scene particle-word --params '{"text":"Opus 5.5"}' --say "أوبس" --dry-run
```

In `edit.json`, scenes sit beside graphics and start **on** their word (a scene is a cut, not a
super that leads the word):

```json
{ "version": 1,
  "scenes": [
    { "scene": "word-slam", "say": "بالكود", "params": { "text": "صُنع بالكود", "then": "بأمر واحد", "to": "footage" } },
    { "scene": "dot-signature", "at": 41.5, "params": { "name": "سهيل", "role": "صانع محتوى" } }
  ] }
```

| Property | How |
|---|---|
| **One look** | Scenes name colour *roles* (`ink`, `paper`, `brand`, `accent`, `hot`, `text`, `muted`) from `tokens.scene.palette`, the profile face through `K.font`, the tempo from `tokens.scene.bpm`. Change a role in the profile and every scene follows. A test rejects literal colours and fonts. |
| **On the beat** | A scene lasts a whole number of half beats (`SCENE_BEATS` otherwise); hits, cuts and cues are placed on the beat grid, so two scenes chained end to end stay in time. |
| **Chains** | Each scene declares `handoff: { in, out }`: `ignition` ends on a full frame of `hot`, and `word-slam` with `bg: "hot"` starts on one. `shape-grid` ends on a 9×16 dot grid that `particle-word` with `from: "dots"` picks up dot for dot. `out: "footage"` means the scene ends transparent. |
| **Real motion blur** | Each frame averages `tokens.scene.blur.samples` sub-frames across a 180° shutter. The accumulation is done premultiplied, so edges moving over transparency blur correctly. |
| **Readable text is safe** | Text drawn with `K.text` / `K.mark` records its box. `scene-render` samples every half beat and refuses (`SCENE_SAFE_ZONE`) when readable text lands in a platform-UI zone. Decorative full-bleed type (the poster, echo outlines) is exempt by design. Text seen only during a camera dive is not readable and is not marked. |
| **Arabic** | Words animate as units (`K.words`, reading order and visual x separated), are drawn with `direction: rtl` so punctuation lands on the reading end, and particle text is sampled from the shaped glyphs. |
| **Sound** | `cues(params, K)` returns `[{ at, kind, … }]`, which `mograph/scenes/sound.mjs` synthesises. There are no sample files, so a cue can never be missing. The clip carries its sound (PCM in the ProRes) and is placed at clip volume 1, so the gate does not ask for a separate cue. |
| **Parallel** | Frames are independent, so `scene-render` splits them across browsers (`--workers`, default up to 4). A 2.5 s scene takes about 45 s on 4 cores at 8 samples. |

`importVerified` is `false` for scenes as for every ProRes graphic until the checklist above passes.

### Adding a scene without growing a pile of slop

Read [`mograph/scenes/README.md`](../mograph/scenes/README.md) before writing one. In short:
start from the catalog, extend a scene's params before adding a scene, fork the closest scene
rather than a blank file, and promote only what clears the bar: documented header, roles only,
half-beat length, declared hand-off, a cue on every hit, readable text through `K.text`, an entry
in `test/mograph-scenes.test.mjs`, and a preview sheet somebody looked at.

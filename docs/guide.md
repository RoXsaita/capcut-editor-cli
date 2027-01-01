# capcutctl guide

How `capcutctl` works, workflow by workflow. This is the reference that used to live in the
README; the README now leads with results and links here. Every command, with an example and
every option, is in [commands.md](commands.md), generated from [cli-contract.json](cli-contract.json).

## From a signed-off cut to a ready-to-post project

After the talking head is cut and signed off, the rest of the edit is one plan and one command.
The agent writes only the judgement — which words get a graphic, which brands, the CTA, the music
brief — and `build` does the mechanics in a fixed order, with the style profile filling every gap:

```json
{
  "version": 1,
  "shots": "shots.json",
  "graphics": [
    { "template": "hook-title",    "say": "بنيت موقع",  "params": { "text": "موقع كامل بدقيقة" } },
    { "template": "number-pop",    "say": "تسعين",      "params": { "value": 90, "suffix": "%", "label": "أسرع" } }
  ],
  "endcard": { "text": "Follow" },
  "sound": { "music": { "prompt": "tense minimal synth pulse that opens up at the reveal" } }
}
```

```sh
capcutctl build --project "My Edit" --edit edit.json --dry-run
capcutctl build --project "My Edit" --edit edit.json      # exit 1 if the gate fails
capcutctl gate  --project "My Edit"                       # the ready-to-post check on its own
```

Graphics are anchored to **source words**, so a recut rebuilds exactly; an unchanged plan on an
unchanged cut is a no-op (a build-placed clip you deleted in CapCut stays deleted: build names it,
and `--force` re-places it). A deliberate pause at a seam is declared as `"pauses": [12.3]`
(timeline seconds): the build's seam-silence gate allows it, and declaring one does not rebuild.
Build records them in `.capcutctl/build.json`, and the final gate in `export` allows them too
(plus any `--pause`). The standalone `capcutctl gate` does not read edit.json; give it the same
pause as `--pause 12.3`.
Levels you set by hand survive a rebuild: a replaced graphic, pop,
endcard or seam cue keeps the volume and fade its predecessor had (seam and signature cues when
they land within 0.25 s of where they were). The loudness step holds the mix at or under the
profile's true-peak ceiling (`sound.peak`, −1 dBTP): when overlapping SFX or music push it over,
it lowers the layers around the voice first, then the whole mix if needed, and reports each change
under `stages.peakLimit`. It never raises a level, so the music volume you chose is a ceiling. It
measures before the duck (the measurement cannot render volume keyframes); the duck only lowers
the bed. The gate checks the hook, proof on screen, dead stretches, crowding,
repeats, platform-UI safe zones, graphics without a sound and seam variety, with thresholds from
the style profile: the shipped, brand-neutral [`presets/profile.json`](../presets/profile.json) with
your own `~/.config/capcutctl/profile.json` merged over it (see [Your profile](#your-profile)).

Gate levels: **FAIL** blocks (exit 1), **WARN** must be named in the hand-off, and **NOTE** neither
blocks nor warns. NOTEs come from `gate --xray DIR` when the X-ray scanned a low-fps proxy: a check
that needs finer timing than the scan's frame step (a one-frame flash or glitch, a repeated frame, a
frame-exact seam) cannot be trusted at about 6 fps, and a proxy's size and frame rate are not the
delivery format, so those findings read "proxy-only, verify on the full-rate export" instead of
failing. A scan at 24 fps or more keeps all of them at FAIL. Audio checks (peak, clipping, loudness)
still judge the proxy's own audio.

**Which clips show the talking head?** Captions, proof and still stretches are judged against them. The
label of a clip (`desc`) settles it. Without one the gate takes a hint from the file name, and else the
take that runs longest; `face-label` warns and names the clips when that can be wrong. Name every clip of
the talking head `face …` and the others `scene: …`:

```json
{ "version": 1, "operations": [
  { "op": "segment.patch", "selector": { "id": "SEGMENT-ID" }, "set": { "desc": "face line 1" } }
] }
```

```sh
capcutctl scenes --project "My Edit"                      # every clip with its id, label and file
capcutctl apply  --project "My Edit" --spec labels.json
```

## A film from voice lines

Some films have no single take to cut. They have one sound file for each voice line, and pictures
that were rendered for them. For such a film the plan has `lines`, and `build` makes the whole film
from that one file, in an empty project (`capcutctl new --project "My Film" --blank`):

```json
{
  "version": 1,
  "lines": [
    { "id": "hook",  "file": "voice/hook.wav",  "gap": 0.4 },
    { "id": "proof", "file": "voice/proof.wav", "gap": 0.35 },
    { "id": "how",   "file": "voice/how.wav" }
  ],
  "picture": [
    { "file": "media/question.mp4", "from": 0 },
    { "file": "face/take-1.mp4", "from": "hook+0.8", "src": 3.2, "push": 0.015, "punch": [["hook+1.5", 1.08]] },
    { "file": "media/chart.mp4", "from": "proof" },
    { "file": "face/take-1.mp4", "from": "how", "src": 7.5, "push": 0.015 },
    { "file": "media/end.mp4", "from": "tail", "name": "ender: follow", "shake": false },
    { "file": "media/title.mov", "from": "hook+0.8", "to": "proof", "track": "Titles" }
  ],
  "shakes": [["hook+1.5", 24], ["proof+20f", 12]],
  "sounds": [
    { "at": "hook+0.8", "file": "sfx/pop.wav", "peak": -18 },
    { "at": "hook+1.5", "file": "sfx/hit.wav", "peak": -12 },
    { "at": "proof+20f", "file": "sfx/pop.wav", "peak": -18 }
  ],
  "music": { "file": "music/bed.wav", "gain": -3 },
  "captions": { "language": "en", "cues": [
    { "id": 1, "text": "One", "start": "hook", "end": "hook+0.4" },
    { "id": 2, "text": "the chart", "start": "proof+3f", "end": "proof+0.8" }
  ] },
  "tail": 2
}
```

```sh
capcutctl build --project "My Film" --edit edit.json --dry-run   # prints the film as a short table
capcutctl build --project "My Film" --edit edit.json
```

**Times count from a voice line.** `"proof"` is the moment at which that line starts, `"proof+0.8"` is
0.8 seconds later and `"proof+20f"` is 20 frames later. `"tail"` is the end of the last line and its gap,
`"end"` is the end of the film, and a plain number is a second of the film. When a line gets longer,
everything after it moves. Every picture starts and ends on a whole frame.

| Key | What it says |
| --- | --- |
| `lines` | `id`, `file`, `gap` (silence after the line), `gain` (louder or quieter, in dB), `lead` (the words start this far into the file; the line then counts from its words), `at` (a fixed start, not after the line before) |
| `picture` | `file` (a video or a still picture: PNG, JPG), `from`, `to`, `src` (the second of the file at which it starts), `name`, `track`. Without `track` a clip lies on the main track, and there `to` can be left out: the clip runs to the next one. Other tracks lie above, in the order in which they first appear |
| camera of a picture | `scale`, `pos` (its middle, in pixels of the canvas), `push` (growth in one second: 0.02 is 2 %), `punch` (at this time it jumps to this scale). A face grows toward its eyes, any other picture toward its middle. `keys` replaces them all: `[time, scale, x, y]`, straight from one to the next |
| `shakes` | `[time, pixels]`: a hit that shakes every picture for 13 frames, but not one with `"shake": false` |
| `sounds` | `at`, `file`, `peak` (how loud its loudest channel gets, in dB). The loudest moment of the sound lands on `at`. Sounds that overlap go on separate tracks |
| `music` | `file`, `gain`. It starts with the film and ends with it |
| `captions` | `cues`: a list or a file, as for `captions --cues`, but `start` and `end` can count from a line. `language`: without it the language of the file counts, and without that the captions are Arabic |
| `tail` | how long the film runs after the last line |

`profile`, `style`, `pauses` and `notes` work as in the other plan. The gate reads names: `face` in the
name marks the talking head, and so does the word `face`, `twin`, `room` or `a-roll` in the file name or its
folder. A chart in a folder `room/` counts as a face too, also with another `name`: put it elsewhere.
`ender: …` on the last clip marks the ending.

- **A picture has no sound in the film.** `build` sets its volume to 0. What you want to hear stands in
  `lines`, `sounds` or `music`.
- **Every sound plays from whole frame to whole frame.** CapCut stretches a sound that does not fit. So `build` puts a
  copy of it into the project, with silence before and behind it. Your own files stay as they are.
- **A picture keeps its own shape.** A landscape picture on the main track leaves black bars, and neither
  `build` nor the gate says so. Look at the frames (`capcutctl qa`). `"scale": 3.17` lets a 1920x1080
  picture fill a 1080x1920 canvas.
- **All faults come in one message, and then nothing is written**: a missing file, a gap in the main
  track, two clips in one place, a file that is too short, a line that does not exist, a caption of three
  words, a typing error in a key. A clip may be up to one frame longer than its file.
- **The same plan twice changes nothing.** After a change, `build` takes out the clips that it placed and
  places them again, in one write. What you changed by hand on such a clip is lost then: a WARN names the
  clip and what you changed (place, length, volume, size, text, keys, effects), also with `--dry-run`. It does
  not see a clip that you switched off, mirrored, cropped or stretched one way, another caption font, a
  muted track, or a key that you moved in time. Put the change into the plan. A clip that you added stays, and the line "not from the plan" shows it. `build`
  stops and names it when it lies in the place of a clip of the plan, or when it is a piece that was cut off
  a sound of the plan and would play twice.
- **Another opening is a copy of the plan** with other rows for the first line: its voice, pictures, sounds
  and captions. All other times count from their own lines, so they stay as they are. Build it in a
  project of its own.
- **The levels of the plan are final.** No step measures or lowers them later. Music that must go down
  under the voice needs that in its own file.
- **An overlay with alpha** (ProRes 4444) gets the kind of alpha that CapCut needs. Only the copy in the
  project changes, not your file.

## Motion graphics

Kinetic type, counters, callouts and the CTA card are deterministic HTML/JS templates rendered in
headless Chromium to a tight ProRes 4444 alpha clip (or a PNG hold frame animated with native eased
keys) and placed above the picture on the exact pixels they were designed for, with their sound.
Footage, cuts, layouts and camera moves stay native and editable.

```sh
capcutctl mograph list
capcutctl mograph preview --template number-pop --params '{"value":90,"suffix":"%"}' --out sheet.png
capcutctl mograph add --project "My Edit" --template keyword-super --params '{"text":"أسرع"}' --say "أسرع"
```

Between shots, **scenes** take the whole frame for a beat or three: an opener, a hook that slams,
glitches and dives into the next shot, a particle reveal, a style-frame stinger, and a name card.
Each has real motion blur, film grain and synthesised sound locked to a 120 BPM grid. They chain
end to end and take their colours from the same profile ([docs/mograph.md#scenes](mograph.md#scenes)).

```sh
capcutctl mograph scenes
capcutctl mograph scene-render --scene particle-word --params '{"text":"Opus 5.5"}' --out reveal.mp4 --format mp4
```

See [docs/mograph.md](mograph.md), including the one-time CapCut import checklist.

A reusable three-second follow ending: the edit's own last frame collapses into an avatar,
then a dial, badge and follow/check button animate with deterministic sound. With
`ending.auto` in your profile, `build` appends it to every video; on its own:

```bash
capcutctl ending --project "My Edit" --dry-run
capcutctl ending --frame last-frame.png --out ending-preview.mp4
```

Copy, face position and background picture come from your private profile's `ending` section (or
`edit.json` `ending` per video); colors and fonts come from its tokens. Reruns replace the command's own
ending. Your image and identity are never bundled in the repository. See
[the ending setup](ending.md).
The older native `motion` recipes remain available but experimental; see
[docs/native-motion.md](native-motion.md).

## Word captions

```sh
capcutctl captions --project "My Edit"
```

One caption for each spoken word, as normal text clips that you can edit in CapCut. A speech model on
this computer listens to the edit; CapCut's paid captions are not used. The text then goes once to a small
language model, through your own `codex` or `claude` command, for typing errors. With
`CAPCUTCTL_CAPTION_TEXT_CHAIN=off` in front of the command it stays on this computer. See
[word captions](native-captions.md) for a script, your own words, and how to correct one.

## A first safe edit

List the scenes and inspect the project before changing it:

```bash
capcutctl scenes --project "My Edit"
capcutctl doctor --project "My Edit"
capcutctl snapshot --project "My Edit" --label before-layout
```

Preview a transactional edit without writing anything:

```bash
capcutctl layout split-screen \
  --project "My Edit" --at 12.5 --track 2 --dry-run
```

Close CapCut, then run the same command without `--dry-run`:

```bash
capcutctl close
capcutctl layout split-screen \
  --project "My Edit" --at 12.5 --track 2
```

Every committed transaction snapshots the project, validates the result, synchronizes
the mirrors, and rolls back if the post-write doctor fails.

## Long edits with CapCut open: stage and swap

A multi-step edit is dozens of writes. Instead of keeping CapCut closed for all of them, stage
the draft once, edit the staged copy with CapCut open, and close CapCut only for the swap:

```bash
capcutctl stage start  --project "My Edit"   # copy outside CapCut's drafts folder (+ repair, below)
capcutctl build        --project "My Edit" --edit edit.json   # every command now edits the stage
capcutctl gate         --project "My Edit"
capcutctl stage status --project "My Edit"   # what the swap will write; anything CapCut saved meanwhile
capcutctl close
capcutctl stage commit --project "My Edit"   # the one step that needs CapCut closed
```

While a stage is active, every command that takes `--project` resolves to the staged copy
(`$CAPCUTCTL_STAGE_DIR`, default `~/.capcutctl/stage`), so writes need no `--force-running`.
`stage commit` keeps the usual guard (CapCut must be closed), then swaps the changed files in
atomically, with a `before-stage-commit` snapshot and rollback. If CapCut saved the live draft
after `stage start`, the commit refuses with `STAGE_CONFLICT` and names the files: nothing is
written and the CapCut edits are kept. `stage discard` drops the copy. `export` refuses while a
stage is active, because CapCut would export the draft without the staged edits.

## After a CapCut save: `doctor --fix`

Saving in CapCut duplicates material ids, strips capcutctl's own keys (`capcutctl_origin`, the
mograph identity of seam-wipe / slab-super / follow-ending clips, provenance) and can leave a
B-roll clip reading past the end of its source. Every committed transaction records those keys
in `.capcutctl/meta-ledger.json`; `doctor --fix` (and `stage start`, automatically) restores them
from it (falling back to the history snapshots and `media-map.json` for older projects), merges
the duplicate ids and shortens the overrunning B-roll at its own speed:

```bash
capcutctl doctor --project "My Edit" --fix --dry-run
capcutctl doctor --project "My Edit" --fix
```

It only fills keys that are missing on materials and segments that still exist: it never moves,
re-levels or re-creates anything you edited or deleted in CapCut, never stamps provenance on a
material you relinked to another file, and never shortens the talking-head track (that would open
a gap; it is reported instead).

## Hook variants for trial reels

```bash
capcutctl variant --project "My Edit" --hooks hooks.json --hook b --dry-run
capcutctl variant --project "My Edit" --hooks hooks.json --hook b      # → "My Edit hook-b", gated
capcutctl variant --project "My Edit" --src 41.2-44.9 --opening 3.8
```

`hooks.json` is `[{"id": "b", "in": 41.2, "out": 44.9}, …]` (or `{"hooks": […]}`; `src_in`/`src_out`
also work): source seconds in the talking-head take. The signed-off project is duplicated under a
unique name and its opening — the face up to the first cut, or `--opening S` — becomes that window.
The body shifts by the difference, so every shot, graphic, caption and cue stays on its word; the
opening's graphics and pops are re-timed into the new opening; a frame or bed that runs from the
top is stretched to the new seam; a scene across the seam (seam-wipe) moves with it. The old
hook's captions are replaced by the hook's own words, in the same style, from `--words` (default:
the transcript `cut` cached). No volume is changed. The gate runs at the end; exit 1 on FAIL.

## Common workflows

| Goal | Command |
|---|---|
| Check whether this Mac is ready, and what failed in the last 7 days | `capcutctl preflight` |
| List local CapCut projects | `capcutctl projects` |
| Inspect structure and timeline | `capcutctl inspect --project NAME` |
| Validate a project | `capcutctl doctor --project NAME` |
| Repair what a CapCut save stripped or duplicated | `capcutctl doctor --project NAME --fix` |
| Edit with CapCut open; close it only for the swap | `capcutctl stage start --project NAME` … `stage commit` |
| Same edit, another hook, for a trial reel | `capcutctl variant --project NAME --hooks hooks.json --hook b` |
| Create an empty project | `capcutctl new --project NAME --blank --dry-run` |
| Analyze talking-head footage | `capcutctl cut VIDEO --lang en` |
| Apply a reviewed A-roll cut | `capcutctl cut VIDEO --review decisions.json --project NAME --dry-run` |
| Add full-frame source media | `capcutctl add --project NAME --media FILE --at 5 --dur 3 --track broll --dry-run` |
| Apply a native layout | `capcutctl layout split-screen --project NAME --at 5 --track 2 --dry-run` |
| Audit layout choices | `capcutctl layout audit --project NAME` |
| Check exact frames | `capcutctl qa --project NAME --at-cuts --sheet --out qa/` |
| Find on-screen text | `capcutctl find "phrase" --media FILE --shows [--boxes] [--region canvas]` |
| Ramp B-roll wait, land the result at 1× | `capcutctl ramp --project NAME --segment ID --speed 20 --dry-run` |
| Punch-in on a named on-screen element | `capcutctl punch --project NAME --segment ID --on Publish --dry-run` |
| Match spoken sentences to screen moments (shot list; `--apply` writes) | `capcutctl match --project NAME --screen FILE` then `match --apply` |
| Blind-verify placed B-roll (before/action/after strip) | `capcutctl verify-shots --project NAME [--shots shots.json]` |
| Punch-in on stressed words (full-face, 1.08×, energy10) | `capcutctl zoom --project NAME --stress --plan` |
| Match speech/SFX loudness via clip volume (−14 LUFS), mix held at or under −1 dBTP | `capcutctl loudness --project NAME --dry-run` |
| Measure edited audio and the combined mix | `capcutctl loudness --project NAME --measure` |
| Review selected music emphasis points | `capcutctl music --project NAME --file music.mp3 --hits 2.4,8.1 --plan --json` |
| Preview an editable shared color layer | `capcutctl grade --project NAME --layer Finish --set 'contrast=0.1,saturation=0.05' --plan` |
| Eased scale push-in (`FreeCurveInOut`; position stays Line) | `capcutctl keyframe --project NAME --segments ID --at S --ease --dry-run` |
| Add a native intro/outro animation | `capcutctl animate --project NAME --segments ID --intro fade-in --outro fade-out --dry-run` |
| Export through CapCut on macOS (explicit request) | `capcutctl export --project NAME --out final.mp4 --grid grid.png` |
| Inspect an existing export without opening CapCut | `capcutctl export-grid --media final.mp4 --out grid.png --times 0,8,15` |
| Check the rendered file before posting (black, stray frames, dead air, LUFS, peak, length) | `capcutctl check-export --media final.mp4 --project NAME` |
| Measure a reference reel's pacing in the gate's terms | `capcutctl reference --media reel.mp4 --project NAME --profile-out ref-profile.json` |
| Prove a scoped revision stayed in scope | `capcutctl diff --project NAME --snapshot NAME --allow SEGMENT-ID,track:broll` |
| Record what was rejected and why; read it back each round | `capcutctl notes --project NAME --reject "orange captions" --why "fights the frame"` then `notes --brief` |
| Render a lightweight proxy | `capcutctl preview --project NAME --out preview.mp4` |
| Measure or apply colour matching | `capcutctl grade --project NAME --measure` |
| Sharpen + clarity on the face | `capcutctl grade --project NAME --face-detail --apply --dry-run` |
| View or restore snapshots | `capcutctl history --project NAME` |
| Build the finished edit from a plan, or a whole film from voice lines | `capcutctl build --project NAME --edit edit.json --dry-run` |
| Is it ready to post? | `capcutctl gate --project NAME` |
| Render or place a motion graphic | `capcutctl mograph add --project NAME --template keyword-super --params '{"text":"…"}' --say "…"` |
| Append the reusable follow animation | `capcutctl ending --project NAME --dry-run` |
| Show the effective style profile | `capcutctl profile` |
| Start your own profile, outside the repo | `capcutctl profile init` |
| Show the full command surface | `capcutctl help` |

The checked-in [CLI contract](cli-contract.json) is generated from
`capcutctl contract`; `test/cli-contract.test.mjs` fails when it is stale. The companion
[`capcut-skills`](https://github.com/RoXsaita/capcut-skills) repository validates every
`capcutctl` invocation in its agent instructions against that contract (`scripts/validate.py`).
It keeps no copy of it, and the pull requests of this repository run the same check.

## Editing model

CapCut keeps a root draft and an active timeline as separate authoritative documents.
`capcutctl` resolves both and applies the same semantic operation independently rather
than copying one over the other.

For each committed transaction it:

1. refuses to write while CapCut is running unless explicitly overridden (a staged copy,
   which CapCut cannot see, is the exception; its `stage commit` keeps the guard);
2. loads the root draft and active timeline;
3. applies the requested operation to both documents;
4. validates media, IDs, references, timing, transforms, masks, and overlaps;
5. creates a snapshot under the project's `.capcutctl/history/` directory;
6. stages and parses every changed file before atomically replacing it;
7. synchronizes `draft_info.json`, `draft_info.json.bak`, and `template-2.tmp`;
8. restores the snapshot if the post-write validation fails.

Transactional edit commands share the same `--dry-run` guarantee: resolve and validate
the edit, report what would change, and write nothing. The exact list is available at:

```bash
capcutctl contract | jq -r '.dryRun.commands[]'
```

## Editable-media contract

The tool rejects two common ways of accidentally making a project less editable:

- media that was cropped into its final layout before import;
- media imported from a temporary or agent scratch directory.

Use full-frame source recordings and express crops, placement, and zoom as native CapCut
properties. If preprocessing is deliberate, record the durable source with
`--derived-from`; use `--generated` for assets that genuinely have no editable original.

```bash
capcutctl add --project NAME --media graphic.mp4 --at 5 --dur 2 --track broll \
  --generated --dry-run

capcutctl add --project NAME --media cropped.mp4 --at 5 --dur 2 --track broll \
  --derived-from ~/Movies/source.mp4 --dry-run
```

## A-roll and visual QA

`cut` separates editorial selection from timing mechanics. The analysis pass transcribes
the source, indexes speech and acoustic boundaries, and writes a reviewable handoff. A
reviewed pass can then keep, reorder, trim, or safely recover selected beats.

```bash
capcutctl cut "Face Takes.mp4" --lang en
capcutctl cut "Face Takes.mp4" \
  --keep 0,2-6 --order 0,2,3,4,5,6 \
  --project "A-roll Review" --dry-run
```

`doctor`, `qa`, and `preview` answer different questions:

- `doctor` checks project structure;
- `qa` renders bounded native-resolution frame evidence;
- `preview` produces a watchable, lower-resolution proxy.

They are intentionally separate so a quick preview is not mistaken for pixel-level QA.

## Presets and machine-local resources

The built-in layout artwork ships in `assets/`. CapCut effect and sound IDs do not: CapCut
creates them when a user downloads those resources on a particular Mac. A missing click, pop or
impact of a graphic or a logo plays as our own sound (`assets/sfx`). Any other missing sound is
reported and left out, so the project stays valid.

Third-party logos are not included. `capcutctl brands` reports which configured brands
have a usable local image.

### Your profile

Your brand, styles and preferences live **outside the repository**, in your user dir
(`~/.config/capcutctl/`, or `$XDG_CONFIG_HOME/capcutctl`, or `$CAPCUTCTL_PRESET_DIR`):

```bash
capcutctl profile init     # writes ~/.config/capcutctl/profile.json from presets/profile.template.json
capcutctl profile where    # the layers, in merge order: bundled → yours → --profile FILE
capcutctl profile          # the merged result every command uses
```

Your `profile.json` deep-merges over the shipped one, so it holds only what you change: your
colours by role (`brand`, `accent`), your font, `brand` (who you are and the rules every video
keeps), and `styles` (how the brand flexes per video type; `edit.json` picks one with
`"style"`). `sfx.json`, `brands.json` and `layouts.json` in the same folder replace the shipped
ones. Version that folder in your own dotfiles if you like; pulling a new CLI never touches it.

Overlay artwork has its own override:

```bash
export CAPCUTCTL_ASSET_DIR=~/my-capcut-assets
```

On first use, an agent should ask whether to use the bundled example style, harvest the
user's existing edits, or start from a blank project. It should not silently apply another
editor's branding or style.

## Optional transcription

Transcription is deliberately not installed by default because the packages and model
weights are large.

Apple silicon fast path:

```bash
uv tool install mlx-whisper
```

Portable fallback:

```bash
.venv/bin/python -m pip install -e '.[whisper]'
```

## Learning from other agent editors

A September 2026 survey of open-source agent video editors (browser-use/video-use, VEED
open-edit, krusemedia video-editor-agent, Diffusion Studio, agentic-video-editor and others)
is in [docs/specs/agent-editor-survey-2026-09.md](specs/agent-editor-survey-2026-09.md).
Four of their best ideas are now commands here: QA on the rendered file (`check-export`),
a reference reel measured into the profile's density numbers (`reference`), a scoped-edit
proof (`diff --allow`), and a creative log that outlives a session (`notes`).

## What failed in the last days

The tool writes one line to `~/.capcutctl/log.jsonl` for each command that ends badly, and for each
good export: the time, the command, the error code, the message, the exit code and the seconds. No
project name, path, number or text of yours is in it. A short hash stands for the project, and a word
of a message stays only when the tool's own source says it. The name of an option stays as you typed it.
The log stays at about 1 MB.

`capcutctl preflight` shows the last 7 days, with the repeated failures first, and what needs action
now: the lock of a dead export, a staged copy that nobody has touched for 3 days, less than 10 GB of
free disk space, a crash. For a scheduled job, use `capcutctl preflight --brief`. It prints nothing
and exits 0 when nothing needs action. Else it prints at most 5 lines and exits 1. It says a crash
one time, and the rest each time until it is done.

Two things it cannot see. `cut`, `qa`, `find`, `xray` and `preview` start a Python program that prints
its own errors, so an error in there counts as an answer "no". And a log that cannot be read looks like
a log without failures.

## Native export bridge (macOS)

`export` uses CapCut's real renderer through native accessibility controls; it is not headless.
One call does the whole job, so there is nothing to open, wait for or retry around it:

1. **Before CapCut opens** it checks the media, the media panel, the disk and the edit's end. Then it
   waits up to `--wait` seconds (900) for another export, a locked screen, a screen recording and a
   CapCut that somebody works in. Each wait is named once on stderr. Right before CapCut opens it
   reads the project again. It refuses a project while a build changes it, and a copy of a project
   outside CapCut's drafts folder: CapCut would export the one that it shows under that name.
2. **In CapCut** no step waits a fixed time. It does a thing, looks for the result, and does it
   again only when nothing happened: find the card with the exact title, open it, open the Export
   window, set MP4, switch the cloud copy off, start. CapCut stays behind your apps, and clicks and
   keys go to CapCut alone, so you can go on working. Only when CapCut ignores them it comes to the
   front, for about 10 seconds and after a notice on the screen (`quiet: false` in the result).
3. **After the render** it ends the CapCut it opened, decodes every frame, runs your blocking
   rulebook checks, and only then gives the file the name you asked for.
4. **Then**, unless you say `--no-gate`, the X-ray measures the film while your other rulebook checks
   read it, and the gate puts all the answers together. `timings` in the result says where the time
   went, in milliseconds.

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Exported and checked | nothing |
| 1 | Exported, but the gate fails | fix what it lists; the file stays |
| 2 | Stopped: `CODE: what happened` | follow the message; `screen` in the details is what CapCut showed |
| 2 | `EXPORT_DAMAGED`: the film cannot be played to its end | export again |
| 2 | `EXPORT_CHECK_FAILED`: a rulebook check could not run | repair the check, then export again |
| 3 | Not now: `EXPORT_BUSY`, `EXPORT_BUILD_RUNNING`, `EXPORT_SESSION_LOCKED`, `EXPORT_SCREEN_RECORDED`, `EXPORT_CAPCUT_IN_USE`, `EXPORT_POINT_OCCLUDED`, `EXPORT_FOCUS_LOST` | run the same export later |
| 6 | `EXPORT_BLOCKED`: a rulebook check refused the film | fix the edit; exporting it again gives the same answer |
| 6 | `EXPORT_NOT_OFFERED`, `EXPORT_WINDOW_IN_WAY`: CapCut shows a window of its own that only a person can answer | open the project in CapCut, answer that window, close CapCut |

The film gets its name when it has been played to its end and the checks that can refuse it have
answered. Until then it is called `capcutctl-unchecked-….mp4`: never post a file with that name. After an error it stays in CapCut's export folder, and the message says where. The next export
removes the ones that are older than a day.

An export never ends a CapCut that you opened. A CapCut that you are in when the export ends stays open
(`capcutClosed: false` in the result), and the next export waits until you close it. `capcutctl close`
closes both. Ctrl-C closes the CapCut that the export opened, and removes its unfinished film. The time
that the Mac sleeps does not count in any limit.

A rulebook check with `blocks: true` answers with its exit code: 0 = the film is good, 1 = refused,
2 or 3 = it could not check.

**A second opinion from Gemini** is off until you switch it on: `--gemini` for one export, or
`"final": {"gemini": true}` in your own profile for each one. Gemini then watches a film that passes
the gate. For that, a small copy of the film goes to the Gemini web app, through `claude` and your own
Chrome. `--no-review` leaves it out once. A project never switches it on: the profile that a build
recorded in it only says how to judge the film.

Swift (`xcode-select --install`) and macOS Accessibility permission for the app that runs the
command are required. Existing output needs `--overwrite`.

`export-grid` uses ffmpeg and the declared Python runtime to create labelled frames from
an existing video. Grids verify picture; review relevant normal-speed sections for sound
and motion. A new export requires an explicit user request.

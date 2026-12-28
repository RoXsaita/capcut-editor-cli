# capcutctl

**An agent makes the edit. You open it in CapCut.**

`capcutctl` is a command line tool for the Mac. Your coding agent uses it to cut the raw take,
place the screen recordings, add graphics and captions, and check the result. What you get is a
normal CapCut project, not a flat video.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="site/media/demo-still.webp">
  <img src="site/media/demo.webp" width="1200" alt="Left: a strip of a 45.4 second raw take, with the parts that were cut crossed out. Lines lead the six good parts down to a 20.7 second edit with screen recordings, graphics, caption words and sounds on their own tracks. A red line runs through both. Right: the finished vertical video, where a drawn host speaks under a terminal.">
</picture>

**The host is drawn. The edit is real:** 94 clips on 9 tracks, made with `capcutctl` while CapCut stayed
closed. The moving picture comes from `capcutctl preview`, not from CapCut. The preview does not draw
CapCut's own text, so the captions stand on the left in large type. On
[the page](https://roxsaita.github.io/capcut-editor-cli/) you can stop the same edit and step through it.

Free and open source (MIT). macOS only. Unofficial: not made by CapCut or ByteDance.

Go to the [start](#start), to [what it does not do](#what-it-does-not-do), to the [commands](#commands) or to the
[guide](docs/guide.md).

## What the agent did

Four commands wrote the edit in the picture: `cut`, `build`, `sfx` and `captions`. You see all four here, with
their real output from 25 December 2026. Long parts are left out.

**It read the take and kept the good lines.** `cut` writes down what is said and where each line starts. It
keeps every line; the agent decides which ones stay. The same command then cuts the take and starts the
project. At each join it looks for a cut word, for dead air, and for words that are said twice.

```console
$ capcutctl cut raw-take.mp4 --lang en | grep KEEP | cut -c1-4,40-105
  0   An agent edited this. No, again. An
  1   An agent edited this video, and it never opened CapCut.
  2   It read my raw take, and did um. It
  3   It read my raw take, and kept the good lines.
  4   Then one command built the edit, with the screen above me.
  5   If something is missing, the gate says no. If
  6   If something is missing, the gate says no, and names the fix.
  7   You do not get a flat video, you get a CapCut project.
  8   Every clip and every caption is still there, for you to change.
$ capcutctl cut raw-take.mp4 --keep 1,3,4,6,7,8 --project demo | grep -E '^kept|^seam'
kept 6 beats -> 20.67s (source 45.4s)
seam lint: CLEAN
```

**It wrote a plan, and one command built it.** A graphic can be tied to spoken words instead of a
time. Cut the take again, build again, and the graphic is on its words again.

```console
$ grep 'good lines' edit.json
    { "id": "kept", "template": "keyword-super", "say": "kept the good lines",
$ capcutctl build --project demo --edit edit.json | grep -E '^ +(graph|endc)' | fold -sw 92
  graphics  0.20 hook (slab-super), 1.96 closed (callout-box), 5.07 kept (keyword-super),
12.31 fix (callout-box), 15.59 layers (slab-super)
  endcard   19.84 "Open source"
```

**The gate said no, and named the fix.** `gate` looks for the faults that make a short look unfinished: an
opening where nothing moves, dead air, a caption on the face, text under the buttons of the app. A FAIL ends
with exit code&nbsp;1.

```console
$ capcutctl gate --project demo | grep FAIL | fold -sw 92
gate: FAIL · 2 FAILs · 1 warning · 4 notes · "demo" · 20.67s · profile demo
  FAIL graphic-sfx              graphics without a sound: callout-box@1.96s,
keyword-super@5.07s, callout-box@12.31s, slab-super@15.59s, endcard@19.84s. Put one there:
capcutctl sfx --project demo --file SOUND.wav --cues 1.96,5.07,12.31,15.59,19.84
  FAIL captions                 no captions: capcutctl captions --project demo
```

**It ran both commands, and the gate let it pass.** The agent filled in the sound and the language. One warning
is left. A warning does not stop the agent, but the agent has to tell you.

```console
$ capcutctl sfx --project demo --file pop.wav --cues 1.96,5.07,12.31,15.59,19.84
$ capcutctl captions --project demo --lang en
$ capcutctl gate --project demo | grep -E '^gate|^  warn'
gate: WARN · 1 warning · 4 notes · "demo" · 20.67s · profile demo
  warn music                    no music bed
```

After an export, `check-export` looks at the finished file: black or stray frames, a frozen picture, dead
air, loudness.

## Start

You need a Mac, CapCut Desktop opened once, and [Homebrew](https://brew.sh).

```bash
brew install node python@3.11 ffmpeg uv
git clone https://github.com/RoXsaita/capcut-editor-cli.git
cd capcut-editor-cli
npm link                                 # puts capcutctl on your PATH
python3.11 -m venv .venv
.venv/bin/python -m pip install -e .     # NumPy and Pillow
uv tool install mlx-whisper              # turns speech into text (Apple silicon)
```

The first `cut` downloads its speech model once (1.6 GB). These commands change nothing in your projects:

```bash
capcutctl preflight                      # looks at your Mac and names each fix
capcutctl projects                       # lists your projects
capcutctl timeline --project "My Edit"   # put the name of one of them here
capcutctl gate --project "My Edit"
```

Then give it to your agent. Any coding agent with a terminal can use it:

```text
Edit a vertical short with capcutctl.
Read capcut-editing/SKILL.md in https://github.com/RoXsaita/capcut-skills first.
My take is ~/Movies/face.mp4, in English: use --lang en for cut and captions.
My screen recording is ~/Movies/screen.mov.
Work in a new project. Show me the cut before you build.
Stop when the gate fails, and tell me every warning.
```

Graphics and captions need one more install each. [SETUP.md](SETUP.md) has both, and what to
use on an Intel Mac.

### For agents

- [`docs/cli-contract.json`](docs/cli-contract.json) describes every command and option. `capcutctl contract` prints the same.
- [capcut-skills](https://github.com/RoXsaita/capcut-skills) has the procedure. Start with `capcut-editing/SKILL.md`.
- `capcutctl NAME --help` explains one command. Most errors start with a code in capitals, such as
  `CAPCUT_RUNNING`, and say what to do. The [exit code](docs/commands.md#exit-codes) says if you must change
  something, wait, or only read the rows of a check.
- `captions` takes the language that `cut` heard. In a project without a `cut`, name it: `--lang en`.

## What it does not do

- **It does not run on Windows or Linux.** You need a Mac and CapCut Desktop.
- **It has no blessing from CapCut.** The project format is not documented. A CapCut update can break
  the tool, so work on a copy until you trust it with your version.
- **It does not render without CapCut.** `export` opens CapCut behind the app that you work in, exports there
  and closes it again. Your Mac must stay unlocked, and the system settings must allow it once.
- **It does not promise a good video.** The checks find faults that are known. None of them knows if a
  video is good. Watch it once with sound before you post.
- **It does not keep the caption text on your Mac.** `captions` gives it to your signed-in `claude` or `codex`
  tool, which looks for typing errors. `CAPCUTCTL_CAPTION_TEXT_CHAIN=off` stops that. The film itself stays,
  unless you ask Gemini for a second opinion with `--gemini`: then a small copy goes there through `claude` and
  your own Chrome.
- **It does not bring CapCut's sounds, effects or fonts.** CapCut downloads those on your own Mac. What
  is missing is left out and named, or you use your own files. Only for a click, a pop and an impact,
  `capcutctl` has sounds of its own.
- **It is young.** This is v0.1.1. Commands and their output can still change.

## How it treats your project

### Editing model

CapCut keeps two live copies of a project. `capcutctl` makes the same change in both. Before each write
it saves a snapshot, and after it, it checks the result. If the check fails, it puts the old files back.
Commands that write refuse while CapCut is open; `stage` gives the agent a copy, so you can keep CapCut
open during a long job. `--dry-run` shows what would change, and the project stays as it is. All eight steps
are in the [guide](docs/guide.md#editing-model).

### Presets and machine-local resources

The artwork for the layouts is in `assets/`. The sounds and effects of CapCut are not: CapCut downloads them
on your Mac. Logos are not included. Your colours, fonts and rules live in your own profile
(`capcutctl profile init`), outside this repository. Details are in the
[guide](docs/guide.md#presets-and-machine-local-resources).

## Commands

<details>
<summary>Every command, by stage</summary>

<!-- COMMANDS:BEGIN generated by scripts/render-docs.mjs from docs/cli-contract.json; do not edit by hand -->

79 commands (CLI 0.1.1, contract v2). **T** marks a transactional edit: snapshot, validate, roll back on failure, and `--dry-run`.

| Stage | Commands |
|---|---|
| [Start and inspect](docs/commands.md#start-and-inspect) | `close`, `contract`, `inspect`, `new` **T**, `preflight`, `profile`, `projects`, `scenes`, `status`, `timeline`, `version`, `help` |
| [Talking head (A-roll)](docs/commands.md#talking-head-a-roll) | `cut`, `ripple` **T** |
| [Screen recordings (B-roll)](docs/commands.md#screen-recordings-b-roll) | `add` **T**, `fade` **T**, `find`, `localize` **T**, `match` **T**, `remove` **T**, `replace-media` **T**, `shift` **T**, `split` **T**, `trim` **T**, `verify-shots`, `volume` **T** |
| [Layouts and picture](docs/commands.md#layouts-and-picture) | `blur-broll` **T**, `grade` **T**, `layout` **T**, `reframe` **T** |
| [One-pass build](docs/commands.md#one-pass-build) | `build` **T**, `variant` **T** |
| [Camera and pace](docs/commands.md#camera-and-pace) | `cursor` **T**, `keyframe` **T**, `pace` **T**, `punch` **T**, `ramp` **T**, `screen-motion` **T**, `zoom` **T** |
| [Graphics and text](docs/commands.md#graphics-and-text) | `animate` **T**, `brands`, `captions` **T**, `endcard` **T**, `ending` **T**, `logo` **T**, `mograph` **T**, `motion` **T**, `sfx` **T**, `wrap` **T** |
| [Seams, music and mix](docs/commands.md#seams-music-and-mix) | `denoise` **T**, `finish` **T**, `loudness` **T**, `music` **T**, `polish` **T** |
| [Check and review](docs/commands.md#check-and-review) | `alpha`, `check-export`, `diff`, `doctor`, `evals`, `gate`, `preview`, `qa`, `reference`, `review`, `review-video`, `xray` |
| [Snapshots and repair](docs/commands.md#snapshots-and-repair) | `apply` **T**, `history`, `init-spec`, `notes`, `restore` **T**, `rm` **T**, `snapshot`, `stage` **T**, `sync` **T** |
| [Export](docs/commands.md#export) | `export`, `export-grid` |
| [Development](docs/commands.md#development) | `harvest`, `oracle` |

Every command with its purpose, an example and every option: [docs/commands.md](docs/commands.md).

<!-- COMMANDS:END -->

</details>

`capcutctl help` lists every command, one line each. After you change a command, write the contract and these
docs again: `capcutctl contract > docs/cli-contract.json && node scripts/render-docs.mjs`.

## More

- [Guide](docs/guide.md): each workflow, from the cut to the export.
- [SETUP.md](SETUP.md): a new Mac from zero, with the skills, and what will not work on yours.
- [Motion graphics](docs/mograph.md), [captions](docs/native-captions.md), [the ending](docs/ending.md),
  [screen motion](docs/screen-motion.md).
- [CONTRIBUTING.md](CONTRIBUTING.md): how to test and send a change. Bugs go to the
  [issue list](https://github.com/RoXsaita/capcut-editor-cli/issues), the release steps are in
  [docs/PRE-PUBLISH.md](docs/PRE-PUBLISH.md).

## License

MIT, see [LICENSE](LICENSE) and [NOTICE](NOTICE). The headline font on the page is Changa, under the
[SIL Open Font License](tools/caption_engine/fonts/OFL-Changa.txt).

This project is unofficial. It is not affiliated with, endorsed by, or sponsored by ByteDance, CapCut or
Lemon Inc. CapCut, its effects, fonts, sounds and project format belong to their owners. Your use of it with
CapCut stays subject to CapCut's terms and to the laws that apply to you.

Made by [@suheilai](https://suheilai.com), also on [Instagram](https://www.instagram.com/suheilai).

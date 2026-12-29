# Setting up the CapCut toolkit on a new Mac

Two repositories make the toolkit. Start here; each repo's own README goes deeper.

| Repo | Gives you |
|---|---|
| `capcut-editor-cli` (this one) | `capcutctl` — reads and writes CapCut's `draft_info.json` transactionally |
| `capcut-skills` | the agent skills that teach editing and motion graphics with `capcutctl` |

Requirements: **macOS**, **Node.js 20+**, **Python 3.11+**, **ffmpeg**
(`brew install ffmpeg`), **Xcode command line tools** (`xcode-select --install`; the CLI
builds its small Swift helpers itself, on first use), and **CapCut** installed and
launched at least once.

After the installation, run `capcutctl preflight` before anything else. It checks Node, Python,
ffmpeg, the artwork, the free disk space and CapCut's projects folder, and it names a fix for each
thing that is missing. It also shows the exact Python interpreter that `cut`, `qa` and `find` use,
and what failed in the last 7 days.

A row with "(optional)" does not make it say "NOT ready". But some commands need that part: `cut` needs
speech to text, `captions` needs it too, and `mograph` and `build` need a browser for the graphics.

---

## 1. Clone both

These repositories are public; authentication is only needed for pushing changes.

```bash
mkdir -p ~/src && cd ~/src
git clone https://github.com/RoXsaita/capcut-editor-cli.git
git clone https://github.com/RoXsaita/capcut-skills.git
```

(Swap in `git@github.com:RoXsaita/….git` if you use SSH.)

The directory names matter only to the skill symlinks below and to the check of the skills, which looks
for one clone beside the other. Put them wherever you like, as long as you use the same paths consistently. The rest of this file uses
`~/src/capcut-editor-cli` as the CLI path.

## 2. `capcutctl`

No npm runtime dependencies. Node 20+, Python 3.11+ and ffmpeg are the requirements.

```bash
brew install node ffmpeg      # Node 20+ plus ffmpeg/ffprobe
brew install python@3.11 uv   # Python 3.11 is the floor; uv installs speech to text
cd ~/src/capcut-editor-cli
npm link                      # puts capcutctl on your PATH
python3.11 -m venv .venv
.venv/bin/python -m pip install -e .  # declared NumPy and Pillow versions
uv tool install mlx-whisper   # speech to text for `cut`, on Apple silicon
capcutctl preflight           # looks at your Mac and names each fix
```

Homebrew's plain `ffmpeg` no longer has the caption filter (libass). Everything works with it, except that a
`preview` of a film with captions stops and says so. For those, `brew install ffmpeg-full` and put
`"$(brew --prefix ffmpeg-full)/bin"` first on your `PATH`.

For a scheduled job there is `capcutctl preflight --brief`. It prints nothing when nothing needs
action, else at most 5 lines, and then it exits 1.

### Motion graphics browser (mograph)

`mograph` and `build` render HTML/JS graphics in headless Chromium. Install Playwright once;
everything else works without it, and `preflight` reports it as a non-blocking check.

```bash
npm install -g playwright && npx playwright install chromium
# or, to use an installed Chrome instead of Playwright's download:
export CAPCUTCTL_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

Run the one-time import checklist in [docs/mograph.md](docs/mograph.md) on your CapCut build.

### The Python runtime

`cut`, `qa`, `find`, `preview` and `review` are thin Node front ends over the scripts
in `tools/`. Those scripts are **not** stdlib-only and **not** version-agnostic —
`tools/aroll.py` uses `itertools.pairwise` (3.10+) and `tools/frame_qa.py` imports
NumPy and Pillow — so `capcutctl` does not spawn whatever `python3` happens to be
first on your PATH. Stock macOS still ships 3.9.6, which cannot run them.

`pyproject.toml` is the contract: `requires-python = ">=3.11"`, with NumPy and Pillow
as declared dependencies. The interpreter is chosen in this order, most explicit first:

| | |
|---|---|
| `$CAPCUTCTL_PYTHON` | You said so. If it is unusable that is an error — never a quiet fallback to something else. |
| `<repo>/.venv` | A project-managed environment, if you made one. |
| `$VIRTUAL_ENV` | An environment you have already activated. |
| `python3.14` … `python3.11` on PATH | A named interpreter that is new enough. |
| `python3`, `python` on PATH | Ambient, and only if it clears 3.11. |

Among the last two (the guesses, not the choices) an interpreter that can already
import NumPy and Pillow wins over a newer one that cannot — otherwise
`pip install -e .` under the `python3` you actually use would lose to a bare
`python3.13` that merely sorts first.

To refresh the dependencies in the project environment later:

```bash
.venv/bin/python -m pip install --upgrade -e .
capcutctl preflight            # now reports ".venv" as the source
```

A missing or too-old Python is a named error (`PYTHON_NOT_FOUND`, `PYTHON_TOO_OLD`,
`PYTHON_MISSING_DEPENDENCY`) carrying the install command — not an import traceback.

Transcription for `cut` is **not** part of `pip install -e .`, because both options pull
large wheels and download model weights on first use (1.6 GB for the default model):

```bash
uv tool install mlx-whisper          # the fast path on Apple silicon, and the default --model
.venv/bin/python -m pip install -e '.[whisper]'   # portable fallback; use --model small (or another plain name)
```

`capcutctl` finds the program where `uv` puts it (`~/.local/bin`), also when that folder is not on
your PATH. With only the fallback, for example on an Intel Mac, use `cut --model small`.

Caption generation (`captions` without `--cues`) needs one speech-recognition module, and
it must be importable by the interpreter `capcutctl` resolves (the one `preflight` names),
not just installed somewhere:

```bash
.venv/bin/python -m pip install mlx-whisper   # or faster-whisper off Apple silicon
```

A `uv tool install mlx-whisper` alone puts the module in its own tool environment, so it
serves `cut` but not `captions`. Without an ASR module `captions` refuses up front with
`PYTHON_MISSING_DEPENDENCY`, and `preflight` shows a non-blocking **Caption generation**
row; `captions --cues FILE` places prepared cues and needs none of it.

`captions` takes the language that `cut` heard. In a project without a `cut`, name it: `captions --lang en`.

`preflight` also reports the profile's room plate (`brand.background.plate`) and, when set,
its background pipeline as non-blocking rows. An unset plate only means the room is left as
shot; preflight never installs anything for the pipeline.

`preflight` exits 1 if the install cannot work, and names the fix for each problem.
The overlay artwork the built-in layouts need is bundled in `assets/`, so
`layout split-screen` / `circle` / `screen` work immediately. The SFX palette is the
one thing that cannot be shipped — see the README section *Presets and machine-local resources*.

If you would rather not use `npm link` (it writes to your global npm prefix):

```bash
mkdir -p ~/.local/lib/node_modules ~/.local/bin
ln -s ~/src/capcut-editor-cli ~/.local/lib/node_modules/capcut-editor-cli
ln -s ../lib/node_modules/capcut-editor-cli/bin/capcutctl.mjs ~/.local/bin/capcutctl
# ensure ~/.local/bin is on your PATH
```

Verify:

```bash
capcutctl projects        # lists your CapCut drafts
capcutctl layout list     # the locked layouts (split-screen, circle, full-face, background, screen)
npm test                  # no network, no CapCut required
```

`npm test` needs ffmpeg on PATH: the `cut.recut` suite builds genuine media to
validate against, and skips itself with a stated reason when ffmpeg is absent. No
test downloads a transcription model.

A write to a project refuses while CapCut is open. `capcutctl stage start --project NAME`
makes a copy that you can edit meanwhile (or `capcutctl close` first). Every write makes a
snapshot unless `--no-backup` is supplied, and validates before it commits.
`doctor` exits nonzero when it finds errors. See **Editing model** in the README.

## 3. The agent skills

Follow the companion repository's
[skill installation steps](https://github.com/RoXsaita/capcut-skills/blob/main/CONTRIBUTING.md#install).
They link the three skill directories (`capcut-editing`, `capcut-cli`, `capcut-motion`) and preserve existing installations for review.

Read `capcut-editing/SKILL.md` first — it is the hub and links to the other two.

**Agents: before the first write, ask which style to use** (bundled house style,
harvest their CapCut library, or start blank). See README → *Presets and machine-local resources*.

## 4. What will not work on your machine

Nothing in these repos hardcodes another person's home directory: every preset path
is written `~/…` and expanded at load. But some of those paths point at things that
are local *by nature*.

* **CapCut effect and music cache ids.** `presets/layouts.json`, `sfx.json` and
  `signature.json` reference
  `~/Library/Containers/com.lemon.lvoverseas/…/Cache/effect/<id>/<hash>`. CapCut
  writes those directories when *you* download an effect or a track, so they will not
  exist until you do. Download the same effects in CapCut, then re-capture the ids:

  ```bash
  capcutctl harvest        # walks your drafts root and writes presets/harvest.json
  ```

  `presets/harvest.json` is deliberately not in the repo — it names every project on
  the machine that produced it. Nothing in the shipped code reads it; it is a
  reference capture for you.

  An edit does not need this. Where the sound of a graphic or a logo (or a
  `sfx --sound click`, `pop` or `impact`) is not on your Mac, one of three neutral sounds
  plays that ship in `assets/sfx`. Any other sound or transition that is missing is
  **left out and named** in the command's output, never written as a dead reference.
  `capcutctl preflight` reports the ratio.

  To use a sound of your own, name the file: `capcutctl sfx --project NAME --file SOUND.wav --cues TIMES`.
  For a palette of your own, copy `presets/sfx.json` to your user dir (`~/.config/capcutctl/`, or
  wherever `CAPCUTCTL_PRESET_DIR` points) and change the copy. Keep every part of it: your file
  replaces the bundled one, the two are not merged.

* **Your profile.** `capcutctl profile init` writes `~/.config/capcutctl/profile.json`:
  your colours, font, brand rules and per-video-type styles. It merges over the shipped,
  brand-neutral `presets/profile.json` and never enters the repo.

* **Logo and media folders.** `presets/brands.json` points at `~/Downloads/Logos` and
  `~/Downloads/Media/Images/2026`. Those are third-party marks and are not
  redistributable. `capcutctl brands` lists which have a usable PNG and which do not;
  only `logo` / `wrap` need them. Repoint each brand's `logo` at your own files, or
  put your own `brands.json` in your user dir. A `Logos/` folder inside the
  clone is gitignored if you want to keep a local copy there.

* **Overlay artwork is bundled, not local.** The indigo bar and white ring the
  layouts need ship in `assets/`, so `layout split-screen` / `circle` / `screen`
  work on a fresh clone. `CAPCUTCTL_ASSET_DIR` overrides them with your own: a folder with
  pictures of the same names. The bar has the colour of this kit's author. This gives it
  another one, and keeps the rest of the picture transparent:

  ```bash
  export CAPCUTCTL_ASSET_DIR=~/my-capcut-assets; mkdir -p "$CAPCUTCTL_ASSET_DIR"
  BAR="suheilai-rect-indigo-1080x1920 (2).png"
  ffmpeg -i "assets/$BAR" -vf "format=rgba,lutrgb=r=255:g=176:b=32" "$CAPCUTCTL_ASSET_DIR/$BAR"
  ```

* **Older helper scripts are retired.** Use `capcutctl cut`, `find`, `qa`, and
  `preview`. All project edits go through the CLI.

Every one of these is visible before you hit it: `capcutctl preflight` reports the
whole environment up front, `capcutctl doctor` reports a missing media path as an
**error**, and a transaction that would write one is aborted before anything reaches
disk. Report unexpected tracebacks with the command and redacted error output.

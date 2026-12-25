# Contributing

Thanks for wanting to work on `capcutctl`. This is a local, macOS + CapCut tool.
Most of the interesting bugs are "CapCut opened the project and silently dropped
the thing we wrote." Tests catch the structural ones; pixels still need a Mac.

## Ground rules

- One job per pull request.
- Never force-push `main` (maintainers: history rewrite is the exception, and already done).
- Do not commit `.env`, `presets/harvest.json`, videos, QA frames, or anyone's
  CapCut drafts.
- Do not invent CapCut effect / mask / keyframe JSON. Harvest a real structure
  (`capcutctl harvest`) and clone it.
- A command or option that is new, renamed or taken away, and the text about it in
  [capcut-skills](https://github.com/RoXsaita/capcut-skills), land as a pair:
  1. Give the two branches the same name, and push both before you open the pull requests: the checks of
     each one then read the other branch too. If one came later, run the red check again.
  2. Merge this half first and the skills right after it. Between the two merges every other pull request
     in both repositories is red ("no SKILL.md names it", "is not a command"). Do not correct that in your
     own branch: wait for the second half, or take the first one back.
  3. Delete both branches.

  A branch in a fork is not seen. Open both pull requests and link them; a maintainer pushes the pair to
  branches here.

## Setup

```bash
git clone https://github.com/RoXsaita/capcut-editor-cli.git
cd capcut-editor-cli
python3.11 -m venv .venv
.venv/bin/python -m pip install -e .
npm test
npm run check
```

Node 20+. No runtime npm dependencies. Tests build synthetic drafts in a temp
dir and **do not** touch your CapCut library.

Install ffmpeg/ffprobe for the media regressions (`brew install ffmpeg` on macOS).
Install Ruff, Vulture, and ShellCheck, and clone the skills beside this folder
(`git clone https://github.com/RoXsaita/capcut-skills.git ../capcut-skills`; `CAPCUT_SKILLS` names another
place, for example the other half of a pair), before running the strict gate.

```bash
.venv/bin/python tools/aroll.py --selftest
./scripts/check.sh --strict
```

`cut` supports the `mlx_whisper` fast path on Apple silicon or `openai-whisper`
with a plain `--model` name; see [SETUP.md](SETUP.md). Generated music needs
`GEMINI_API_KEY` in `.env` (see `.env.example`). Neither runs in CI.

## What CI runs

Every PR, on Ubuntu, Node 20 and 24. `scripts/check.sh` mirrors the CI gates (`--strict` requires all of them):

- `npm run check` and `npm test` (no skips allowed; `npm test` runs the suite through
  `test/run.mjs` under a temp HOME, an allowlisted environment and
  `CAPCUTCTL_ASSUME_RUNNING=1`, so a write without `forceRunning` fails everywhere). On a
  Mac, `check.sh` runs the suite a second time as on CI (`npm test -- --as-linux`): the platform
  is Linux, and two looks at the clock are never in the same millisecond. So a test that asks Node
  for the platform and then skips or fails, or that takes two times for one moment, is found
  there, not after the push. A test that calls a Mac program still passes
- a supported Python resolves (the `pyproject.toml` floor), `tools/` compiles
- the A-roll, frame QA, Claude timeline redaction and X-ray self-tests, and the watcher
  privacy tests
- the agent skills name every command, and use no command or option that is gone
- Ruff, Vulture, ShellCheck
- the Vision OCR helper is a macOS-only stage and is a no-op on the Ubuntu runner

That is the merge gate. The Codex review on PRs is advisory. See
[`.github/AUTOMATION.md`](.github/AUTOMATION.md).

## Changing presets

`presets/*.json` ship with `~/…` paths, never `/Users/<name>/…`. `loadPreset`
expands the tilde. CapCut effect/music cache IDs are machine-local; a new Mac
must download the same effects and re-harvest. If you add a path, keep the `~/`
form and a test that does not require the file to exist on the runner.

No draft titles either: a CapCut project name, a video title or a session title is
someone's private work, so fixtures and docs use made-up names. The repository is
public, and `test/tree-privacy.test.mjs` fails on a real home path, a personal
address, a Claude session link or a share-tracking parameter; put personal terms
you want it to catch in the gitignored `scripts/.privacy-denylist`.

`presets/harvest.json` is a dump of *your* drafts root. It is gitignored on
purpose. Never add it back.

## Style of change

Prefer a small, named command (`layout`, `add`, `polish`) over a new spec op
that only you will write. Every write goes through `applySpec`: snapshot, both
documents, mirrors, doctor, rollback. If your change bypasses that, it is a bug.

## License

By contributing you agree that your work is licensed under the MIT License
in `LICENSE`, and that you have the right to submit it.

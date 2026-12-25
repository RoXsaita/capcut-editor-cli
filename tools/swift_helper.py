"""The small Swift programs that read text and faces in a picture (Apple Vision), built on first use.

src/native.mjs builds the same files for the Node side (it says why they are named and built like this):
STATE/bin/NAME-<12 letters of the source's sha256>. Building takes about a second.
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from path_batch import run_on_paths

TOOLS = Path(__file__).resolve().parent
OCR = "vision/ocr.swift"


def helper_path(source):
    """The program for `source`, a file under tools/. SystemExit says what is missing."""
    source = TOOLS / source
    state = Path(os.environ.get("CAPCUTCTL_STATE_DIR") or Path.home() / ".capcutctl")
    program = state / "bin" / f"{source.stem}-{hashlib.sha256(source.read_bytes()).hexdigest()[:12]}"
    if program.exists():
        return str(program)
    program.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="build-", dir=program.parent) as folder:
        fresh = Path(folder) / program.name
        try:
            built = subprocess.run(["swiftc", "-O", str(source), "-o", str(fresh)], capture_output=True, text=True)
            said = built.stderr if built.returncode else None
        except FileNotFoundError:
            said = "xcode-select"
        if said is not None:
            raise SystemExit("this needs macOS and its command line tools. On a Mac, run: xcode-select --install"
                             if sys.platform != "darwin" or "xcode-select" in said or "xcrun" in said
                             else f"{source.stem} did not compile: {' '.join(said.strip().splitlines()[-3:])}")
        fresh.replace(program)
    return str(program)


def read_text(pictures, languages="en-US,ar"):
    """The lines of text in each picture, in order: [{text, confidence, x, y, w, h}], 0 to 1 from the top left."""
    if not pictures:
        return []
    done = run_on_paths([helper_path(OCR), "--batch", "--languages", languages], pictures)
    answers = [json.loads(line) for line in done.stdout.split("\n")[:-1]]
    failed = next((f"{picture}: {rows['error']}" for picture, rows in zip(pictures, answers, strict=False)
                   if isinstance(rows, dict)), None)
    if failed or done.returncode or len(answers) != len(pictures):
        raise SystemExit(f"could not read the text of {failed or done.stderr.strip()[-300:] or 'every picture'}")
    return answers

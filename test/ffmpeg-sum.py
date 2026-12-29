"""ffmpeg 8.1 refuses an expression more than 100 levels deep. No tool may build one, whatever ffmpeg runs here."""
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import frame_qa  # noqa: E402
import xray  # noqa: E402
from ffmpeg_sum import plus  # noqa: E402

LIMIT = 100


def levels(expression):
    """How deep ffmpeg's tree gets: one level for a bracket, one for each further term in the same bracket."""
    deepest, terms, before = 1, [1], "("
    for sign in expression:
        if sign == "(":
            terms.append(1)
        elif sign == ")":
            terms.pop()
        elif sign == ",":
            terms[-1] = 1
        elif sign in "+-" and before not in "(,+-*/":
            terms[-1] += 1
        deepest, before = max(deepest, sum(terms)), sign
    return deepest


def chosen(command):
    """The expression of the `select` in an ffmpeg command."""
    return re.match(r"select='([^']*)'", command[command.index("-vf") + 1])[1]


class LongSumTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def film(self, seconds):
        path = self.root / "film.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s=64x64:r=30:d={seconds}",
                        "-pix_fmt", "yuv420p", str(path)], check=True)
        return str(path)

    def test_a_long_sum_stays_shallow_and_keeps_every_term(self):
        terms = [f"eq(n\\,{n})" for n in range(3000)]
        self.assertGreater(levels("+".join(terms)), LIMIT)       # what the tools wrote before: the meter sees it
        self.assertLess(levels(plus(terms)), 30)
        self.assertEqual([int(n) for n in re.findall(r"\d+", plus(terms))], list(range(3000)))
        self.assertEqual([plus([]), plus(["a"]), plus(["a", "b", "c"])], ["", "a", "(a+(b+c))"])

    def test_the_xray_takes_many_frames_out_of_a_film(self):
        film, commands, run = self.film(12), [], subprocess.run
        ledger = xray.build_ledger(film)
        frames = [n for n in range(ledger["frames"]) if n % 2 == 0]
        self.assertGreater(len(frames), LIMIT)

        def record(command, **options):
            commands.append(command)
            return run(command, **options)

        with patch.object(xray.subprocess, "run", record):
            for whole in (False, True):
                got = xray.extract(film, ledger, frames, self.root / f"out-{whole}", force_decode=whole)
                self.assertEqual([n for n, _ in got], frames)
        self.assertEqual(len(commands), 2)                      # neither the seek nor the full decode had to fall back
        for command in commands:
            self.assertLess(levels(chosen(command)), LIMIT)

    def test_a_preview_reads_many_pictures_of_one_recording(self):
        film, commands, start = self.film(6), [], frame_qa._start_process

        def record(command, **options):
            commands.append(command)
            return start(command, **options)

        times = frame_qa.frame_times(film)[0]
        self.assertGreater(len(times), LIMIT)
        with patch.object(frame_qa, "_start_process", record):
            self.assertEqual(sorted(frame_qa._decode_stretch(film, times, (64, 64), False)), times)
        for command in commands:
            self.assertLess(levels(chosen(command)), LIMIT)

    def test_a_long_duck_is_shallow_and_gives_the_same_volume(self):
        keys = [(n * 200_000, 0.2 if n // 2 % 2 else 0.9) for n in range(400)]
        expression = frame_qa._volume_expr(keys, 0)
        self.assertLess(levels(expression), LIMIT)
        value = re.fullmatch(r"volume='(.*)':eval=frame", expression)[1]
        known = {"clip": lambda x, low, high: min(max(x, low), high), "gte": lambda a, b: float(a >= b)}
        for t in (0, 0.25, 3.3, 41.07, 79.7, 90):
            want = np.interp(t, [us / 1e6 for us, _ in keys], [gain for _, gain in keys])
            self.assertAlmostEqual(eval(value, {"__builtins__": {}}, {**known, "t": t}), want, places=6)


if __name__ == "__main__":
    unittest.main()

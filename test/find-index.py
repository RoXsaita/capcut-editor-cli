#!/usr/bin/env python3
"""Focused regressions for source-bound OCR and Whisper cache lookup."""
import contextlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import find  # noqa: E402
import path_batch  # noqa: E402
import swift_helper  # noqa: E402
import xray_text  # noqa: E402


def write_ocr(cache, media, frames, duration):
    media = find.canonical_media(media)
    record = find._ocr_record(media, find.source_token(media), duration, frames)
    path = find.ocr_cache_path(media, record["source_token"], cache)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record))
    return path


def load_ocr(media):
    """The text per second of an index, through the loader that `find` uses."""
    return {second: find._frame_text(entry) for second, entry in find.load_ocr_record(media)[0].items()}


class PathBatchTests(unittest.TestCase):
    def test_a_long_list_reaches_the_helper_as_a_file_and_never_as_a_pipe(self):
        # Two full pipes (the list going in, the answers coming out) held each other for ever.
        helper = ("import os, stat, sys\n"
                  "print(stat.S_ISREG(os.fstat(0).st_mode))\n"
                  "for line in sys.stdin:\n"
                  "    print(line.strip(), 'x' * 300, flush=True)\n")
        paths = [f"/tmp/frames/{i:05d}.png" for i in range(2000)]
        done = path_batch.run_on_paths([sys.executable, "-c", helper], paths, helpers=1, timeout=60)
        said = done.stdout.splitlines()
        self.assertEqual(said[0], "True")
        self.assertEqual([line.split(" ")[0] for line in said[1:]], paths)

    def test_several_helpers_share_the_list_and_the_answers_keep_its_order(self):
        helper = "import os, sys\nfor line in sys.stdin:\n    print(line.strip() + '\\u2028', os.getpid(), flush=True)\n"

        def run(paths, code=helper):
            return path_batch.run_on_paths([sys.executable, "-c", code], paths, helpers=4, timeout=60)

        for size, helpers in ((3, 1), (15, 1), (16, 1 + 2), (33, 1 + 4), (100, 1 + 4)):
            paths = [f"/tmp/{i}.png" for i in range(size)]
            lines = run(paths).stdout.split("\n")[:-1]
            self.assertEqual([line.split("\u2028")[0] for line in lines], paths)
            self.assertEqual(len({line.split(" ")[1] for line in lines}), helpers, size)
        paths = [f"/tmp/{i}.png" for i in range(40)]
        broken = run(paths, "import sys\nif '/tmp/3.png' in sys.stdin.read(): sys.exit('cannot read it')\n")
        self.assertEqual((broken.returncode, broken.stderr.strip()), (1, "cannot read it"), "one that failed is not hidden")
        short = run(paths, "import sys\nfor line in list(sys.stdin)[1:]: print(line.strip())\n")
        self.assertEqual(len(short.stdout.split("\n")[:-1]), 35, "missing answers stay missing")

    def test_the_first_picture_goes_alone(self):
        # On its first run macOS prepares a program that reads text, and six at once each did that work.
        with tempfile.TemporaryDirectory() as folder:
            helper = ("import os, sys, time\n"
                      "ready, paths = sys.argv[1], sys.stdin.read().split()\n"
                      "if paths == ['0']: time.sleep(0.3); open(ready, 'w').close()\n"
                      "elif not os.path.exists(ready): sys.exit('too early')\n"
                      "print(*paths, sep='\\n')\n")
            paths = [str(i) for i in range(40)]
            done = path_batch.run_on_paths([sys.executable, "-c", helper, f"{folder}/ready"], paths, helpers=4, timeout=60)
            self.assertEqual((done.stderr, done.stdout.split()), ("", paths))

    def test_both_text_readers_use_it(self):
        def answers(module, stdout, code=0):
            return patch.object(module, "run_on_paths", return_value=subprocess.CompletedProcess([], code, stdout, "it broke"))

        with patch.object(swift_helper, "helper_path"):
            with answers(swift_helper, "[]\n[]\n") as run:
                self.assertEqual(len(find._ocr_frames(["a.png", "b.png"])), 2)
            self.assertEqual(run.call_args.args[1], ["a.png", "b.png"])
            # A picture that nobody could read is named; it is never a picture without text.
            for stdout, code, said in (('[]\n{"error": "cannot read it"}\n', 0, "b.png: cannot read it"),
                                       ("[]\n", 0, "it broke"), ("", 1, "it broke")):
                with answers(swift_helper, stdout, code), self.assertRaisesRegex(SystemExit, said):
                    find._ocr_frames(["a.png", "b.png"])
        with answers(xray_text, '{"path": "a.png"}\n') as run:
            self.assertEqual(xray_text.run_vision("helper", ["a.png"]), {"a.png": {"path": "a.png"}})
        self.assertEqual(run.call_args.args[1], ["a.png"])


class FindIndexTests(unittest.TestCase):
    def test_invalid_search_inputs_are_rejected_before_loading_media(self):
        for options in ([" "], ["q", "--settle", "nan"], ["q", "--settle", "-1"],
                        ["q", "--shows", "--says"]):
            with self.subTest(options=options), patch.object(sys, "argv", ["find.py", "--media", "missing", *options]), \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
                find.main()
            self.assertEqual(raised.exception.code, 2)

    def test_fractional_settling_requires_the_complete_requested_window(self):
        output = io.StringIO()
        with patch.object(sys, "argv", ["find.py", "q", "--media", "unused", "--settle", "1.5"]), \
                patch.object(find, "load_ocr_record", return_value=({0: "q", 1: "other"}, {})), \
                contextlib.redirect_stdout(output):
            find.main()
        self.assertEqual(output.getvalue().splitlines()[1:], ["       0s ->      0s   held    1s  (shorter than --settle 1.5s)"],
                         "a run too short to count as stable was counted, and its time was not told")

    def test_same_basename_sources_use_their_own_ocr_indexes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = root / "one" / "screen.mp4"
            second = root / "two" / "screen.mp4"
            first.parent.mkdir()
            second.parent.mkdir()
            first.write_bytes(b"first source")
            second.write_bytes(b"second source")
            cache = root / "cache"
            first_cache = write_ocr(cache, first, {0: "alpha", 1: "alpha"}, 2.0)
            second_cache = write_ocr(cache, second, {0: "beta", 1: "beta"}, 2.0)

            self.assertNotEqual(first_cache, second_cache)
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0):
                self.assertEqual(load_ocr(first), {0: "alpha", 1: "alpha"})
                self.assertEqual(load_ocr(second), {0: "beta", 1: "beta"})

    def test_missing_stale_incomplete_and_legacy_indexes_are_actionable(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / "cache"
            cache.mkdir()
            missing = root / "missing.mp4"
            missing.write_bytes(b"missing")
            with patch.object(find, "CACHE", str(cache)), self.assertRaisesRegex(SystemExit, "--shows$"):
                load_ocr(missing)

            stale = root / "stale.mp4"
            stale.write_bytes(b"before")
            write_ocr(cache, stale, {0: "old", 1: "old"}, 2.0)
            stale.write_bytes(b"after")
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0), \
                    self.assertRaisesRegex(SystemExit, "stale.*--shows$"):
                load_ocr(stale)

            incomplete = root / "incomplete.mp4"
            incomplete.write_bytes(b"incomplete")
            write_ocr(cache, incomplete, {0: "partial", 1: "partial"}, 4.0)
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=4.0), \
                    self.assertRaisesRegex(SystemExit, "incomplete OCR coverage.*--shows$"):
                load_ocr(incomplete)

            legacy = root / "legacy.mp4"
            legacy.write_bytes(b"legacy")
            (cache / "legacy.ocr.json").write_text(json.dumps({"0": "unverified"}))
            with patch.object(find, "CACHE", str(cache)), \
                    self.assertRaisesRegex(SystemExit, "untrusted legacy.*--shows$"):
                load_ocr(legacy)

    def test_same_basename_whisper_caches_are_selected_by_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = root / "one" / "screen.mp4"
            second = root / "two" / "screen.mp4"
            first.parent.mkdir()
            second.parent.mkdir()
            first.write_bytes(b"first")
            second.write_bytes(b"second")
            cache = root / "cache"
            cache.mkdir()
            for media, text in ((first, "alpha"), (second, "beta")):
                (cache / f"screen.whisper-{text}.json").write_text(json.dumps({
                    "_token": find.source_token(media),
                    "segments": [{"start": 0, "end": 1, "text": text,
                                  "words": [{"start": 0, "end": 1, "word": text}]}],
                }))

            with patch.object(find, "CACHE", str(cache)):
                self.assertEqual(find.load_transcript(first)["segments"][0]["text"], "alpha")
                self.assertEqual(find.load_transcript(second)["segments"][0]["text"], "beta")

    def test_a_project_copy_hits_every_index_and_a_touched_original_re_indexes(self):
        box = {"text": "Publish", "conf": 0.9, "x": 0.2, "y": 0.4, "w": 0.18, "h": 0.04}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "take" / "screen-20261017.mp4"
            media.parent.mkdir()
            media.write_bytes(b"original take bytes")
            cache = root / "cache"
            cache.mkdir()
            write_ocr(cache, media, {0: {"text": "hit Publish", "boxes": [box]},
                                     1: {"text": "idle", "boxes": []}}, 2.0)
            (cache / f"{media.stem}.whisper-model.{find.source_key(find.source_token(media))}.json").write_text(
                json.dumps({"_token": find.source_token(media),
                            "segments": [{"start": 0, "end": 1, "text": "alpha", "words": []}]}))

            copy = root / "proj" / f"Downloads__{media.stem}.mp4"
            copy.parent.mkdir()
            shutil.copy2(media, copy)
            stat = media.stat()
            os.utime(media, ns=(stat.st_atime_ns, stat.st_mtime_ns + 7_000_000_000))
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0):
                self.assertEqual(find.load_transcript(copy)["segments"][0]["text"], "alpha")
                self.assertEqual(load_ocr(copy), {0: "hit publish", 1: "idle"})
                self.assertEqual(find.ocr_boxes(copy, 0.4), [box])
                # A new mtime on the same inode may be a same-size rewrite outside the sampled
                # hash windows, so the original's indexes are stale until the next index run.
                with self.assertRaisesRegex(SystemExit, "stale"):
                    load_ocr(media)
                with self.assertRaisesRegex(SystemExit, "no verified transcript"):
                    find.load_transcript(media)

                # The same path rewritten with different bytes of the same size re-indexes.
                media.write_bytes(b"replaced take bytes")
                os.utime(media, ns=(stat.st_atime_ns, stat.st_mtime_ns))
                with self.assertRaisesRegex(SystemExit, "stale"):
                    load_ocr(media)
                with self.assertRaisesRegex(SystemExit, "no verified transcript"):
                    find.load_transcript(media)

    def test_cache_keys_are_the_content_not_the_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "screen.mp4"
            media.write_bytes(b"bytes")
            copy = root / "proj" / "Downloads__screen.mp4"
            copy.parent.mkdir()
            shutil.copy2(media, copy)
            self.assertEqual(find.ocr_cache_path(media).name.split(".ocr-")[1],
                             find.ocr_cache_path(copy).name.split(".ocr-")[1])
            self.assertEqual(find._base_stem("Downloads__screen"), "screen")
            self.assertEqual(find._base_stem("F7ED__screen__1a2b3c4d_2"), "screen")

    def test_the_first_search_reads_the_recording_and_the_next_uses_what_it_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            media, cache = Path(tmp).resolve() / 'my "$(id)" screen.mp4', Path(tmp) / "cache"
            media.write_bytes(b"a recording")

            def read(source, _cache_dir):
                return json.loads(write_ocr(cache, source, {0: {"text": "hit publish", "boxes": []}}, 1.0).read_text())

            with patch.object(find, "CACHE", str(cache)), patch.object(find, "_probe_duration", return_value=1.0):
                with self.assertRaisesRegex(SystemExit, re.escape(f"find \"WORDS\" --media '{media}' --shows") + "$"):
                    find.ocr_boxes(media, 0)       # a command that writes does not start to read a long recording
                for _ in range(2):
                    said = io.StringIO()
                    with patch.object(find, "build_ocr_index", side_effect=read) as build, \
                            patch.object(sys, "argv", ["find.py", "publish", "--media", str(media), "--shows", "--settle", "0"]), \
                            contextlib.redirect_stdout(said), contextlib.redirect_stderr(io.StringIO()):
                        find.main()
                    self.assertIn("1 run(s) on screen", said.getvalue())
                self.assertEqual(build.call_count, 0, "the second search reads nothing")

    def test_refresh_builds_and_reloads_a_tiny_real_media_index(self):
        if sys.platform != "darwin" or not all(map(shutil.which, ("ffmpeg", "ffprobe", "swiftc"))):
            self.skipTest("macOS, ffmpeg, ffprobe and swiftc are required")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "tiny.mp4"
            # The font is named by its file: to find one, ffmpeg reads every font of the Mac (30 s in a new home folder).
            result = subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi",
                "-i", "color=c=white:s=640x360:r=30:d=2.1",
                "-vf", "drawtext=text=HELLO:fontfile=/System/Library/Fonts/Helvetica.ttc:fontcolor=black:fontsize=80:x=(w-text_w)/2:y=(h-text_h)/2",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", str(media),
            ], capture_output=True, text=True)
            if result.returncode != 0:
                self.skipTest(f"ffmpeg cannot create the tiny OCR fixture: {result.stderr[-400:]}")
            cache = root / "cache"
            output = io.StringIO()
            with patch.object(find, "CACHE", str(cache)):
                with patch.object(sys, "argv", [
                    "find.py", "hello", "--media", str(media), "--shows", "--refresh",
                ]), contextlib.redirect_stdout(output):
                    find.main()
                record = json.loads(next(cache.glob("*.ocr-*.json")).read_text())
                loaded = load_ocr(media)

            self.assertEqual(record["media"], find.canonical_media(media))
            self.assertEqual(record["source_token"], find.source_token(media))
            self.assertEqual(record["coverage"]["samples"], len(record["frames"]))
            self.assertEqual(record["coverage"]["samples"], len(loaded))
            self.assertEqual(len(loaded), 3, "the partial final second must be indexed")
            self.assertTrue(all(isinstance(text, str) for text in loaded.values()))
            self.assertTrue(all(
                isinstance(frame, dict) and isinstance(frame.get("boxes"), list)
                for frame in record["frames"].values()),
                "each sample must keep per-word boxes beside the joined text")
            self.assertIn("run(s) on screen", output.getvalue())
            self.assertNotIn("boxes ", output.getvalue(),
                             "default --shows output must not print box geometry")

    def test_ocr_boxes_round_trip_and_legacy_string_indexes_are_refused(self):
        box = {"text": "Publish", "conf": 0.91, "x": 0.2, "y": 0.41, "w": 0.18, "h": 0.04}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "screen.mp4"
            media.write_bytes(b"source")
            cache = root / "cache"
            write_ocr(cache, media, {
                0: {"text": "hit Publish", "boxes": [box]},
                1: {"text": "idle", "boxes": []},
            }, 2.0)

            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0):
                self.assertEqual(load_ocr(media), {0: "hit publish", 1: "idle"})
                self.assertEqual(find.ocr_boxes(media, 0), [box])
                self.assertEqual(find.ocr_boxes(media, 0.7), [box])
                self.assertEqual(find.ocr_boxes(media, 1), [])

            default = io.StringIO()
            boxed = io.StringIO()
            argv = ["find.py", "publish", "--media", str(media), "--shows", "--settle", "1"]
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0):
                with patch.object(sys, "argv", argv), contextlib.redirect_stdout(default):
                    find.main()
                with patch.object(sys, "argv", [*argv, "--boxes"]), \
                        contextlib.redirect_stdout(boxed):
                    find.main()

            shown = default.getvalue()
            geometry = boxed.getvalue()
            self.assertIn("run(s) on screen", shown)
            self.assertNotIn("boxes ", shown)
            self.assertTrue(geometry.startswith(shown),
                            "--boxes must add geometry under the same --shows lines")
            self.assertIn("boxes ", geometry)
            dumped = json.loads(geometry.split("boxes ", 1)[1].splitlines()[0])
            self.assertEqual(dumped, [box])

            legacy = root / "legacy.mp4"
            legacy.write_bytes(b"legacy-v2")
            token = find.source_token(legacy)
            path = find.ocr_cache_path(legacy, token, cache)
            path.write_text(json.dumps({
                "version": 2,
                "media": find.canonical_media(legacy),
                "source_token": token,
                "source_duration": 2.0,
                "sample_interval": 1.0,
                "coverage": {"start": 0, "end": 2, "samples": 2},
                "frames": {"0": "old text", "1": "old text"},
            }))
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0), \
                    self.assertRaisesRegex(SystemExit, "untrusted legacy.*--shows$"):
                load_ocr(legacy)


def _mask(cells):
    value = 0
    for row, col in cells:
        value |= 1 << (row * 8 + col)
    return value


def _box(text, x, y, w=0.18, h=0.04):
    return {"text": text, "conf": 0.9, "x": x, "y": y, "w": w, "h": h}


class RegionTagTests(unittest.TestCase):
    def test_toolbar_is_a_static_top_or_bottom_strip(self):
        boxes = [_box("File", 0.02, 0.01), _box("Edit", 0.20, 0.01), _box("View", 0.38, 0.01)]
        canvas_mask = _mask((r, c) for r in range(3, 7) for c in range(2, 7))
        tagged = find.tag_regions(boxes, mask=canvas_mask)
        self.assertEqual({box["region"] for box in tagged}, {"toolbar"})

    def test_chat_is_a_side_column_of_uniform_lines_over_a_scrolling_mask(self):
        boxes = [_box("hello", 0.04, 0.20), _box("there", 0.04, 0.30),
                 _box("gold", 0.04, 0.40), _box("wave", 0.04, 0.50)]
        column = _mask((r, 0) for r in range(8)) | _mask((r, 1) for r in range(8))
        tagged = find.tag_regions(boxes, mask=column)
        self.assertEqual({box["region"] for box in tagged}, {"chat"})

    def test_canvas_is_a_2d_change_blob(self):
        boxes = [_box("gold", 0.42, 0.40, w=0.22, h=0.08), _box("wave", 0.42, 0.52, w=0.22, h=0.08)]
        blob = _mask((r, c) for r in range(3, 6) for c in range(3, 7))
        tagged = find.tag_regions(boxes, mask=blob)
        self.assertEqual({box["region"] for box in tagged}, {"canvas"})

    def test_frontmost_chat_app_strengthens_a_short_side_column(self):
        boxes = [_box("gold wave", 0.06, 0.25), _box("ok", 0.06, 0.36)]
        column = _mask((r, 0) for r in range(8))
        tagged = find.tag_regions(boxes, mask=column, focus_app="ChatGPT")
        self.assertEqual({box["region"] for box in tagged}, {"chat"})

    def test_ocr_boxes_filters_by_region_and_default_shows_is_unchanged(self):
        chat = {**_box("gold wave", 0.05, 0.30), "region": "chat"}
        canvas = {**_box("gold wave", 0.45, 0.40), "region": "canvas"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "screen.mp4"
            media.write_bytes(b"source")
            cache = root / "cache"
            write_ocr(cache, media, {
                0: {"text": "gold wave in chat", "boxes": [chat]},
                1: {"text": "gold wave on canvas", "boxes": [canvas]},
            }, 2.0)
            with patch.object(find, "CACHE", str(cache)), \
                    patch.object(find, "_probe_duration", return_value=2.0):
                self.assertEqual(find.ocr_boxes(media, 0, region="chat"), [chat])
                self.assertEqual(find.ocr_boxes(media, 0, region="canvas"), [])
                self.assertEqual(find.ocr_boxes(media, 1, region="canvas"), [canvas])
                self.assertEqual(len(find.ocr_boxes(media, 0)), 1)

                default = io.StringIO()
                canvas_only = io.StringIO()
                action = io.StringIO()
                argv = ["find.py", "gold wave", "--media", str(media), "--shows", "--settle", "1"]
                with patch.object(sys, "argv", argv), contextlib.redirect_stdout(default):
                    find.main()
                with patch.object(sys, "argv", [*argv, "--region", "canvas"]), \
                        contextlib.redirect_stdout(canvas_only):
                    find.main()
                with patch.object(sys, "argv", [*argv, "--kind", "action"]), \
                        contextlib.redirect_stdout(action):
                    find.main()

            shown = default.getvalue()
            self.assertIn("run(s) on screen", shown)
            self.assertIn("0s", shown)
            self.assertIn("1s", shown)
            self.assertIn("1s", canvas_only.getvalue())
            self.assertNotIn("     0s", canvas_only.getvalue())
            self.assertIn("1s", action.getvalue())
            self.assertNotIn("     0s", action.getvalue())


if __name__ == "__main__":
    unittest.main()

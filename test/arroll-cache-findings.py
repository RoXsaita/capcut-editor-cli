#!/usr/bin/env python3
"""Regression coverage for A-roll cache identity, duplicate safety, and FPS contracts."""
import json
import os
import shutil
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

from aroll import (
    AROLL_INDEX_VERSION,
    _shell_command,
    capcutctl_cmd,
    cmd_cut,
    cmd_index,
    first_word_in,
    group_duplicates,
    index_is_current,
    media_token,
    repair,
    suggested_keep,
    trustworthy_word_start,
    transcribe,
)
from audio_index import AudioIndex, lint


def beat(identifier, text, take, start, end, **extra):
    return {
        "id": identifier,
        "text": text,
        "take": take,
        "src_in": start,
        "src_out": end,
        "dur": end - start,
        "defects": [],
        **extra,
    }


class ArollCacheFindingsTest(unittest.TestCase):
    def test_spoken_credit_is_preserved_and_silent_hallucination_is_removed_acoustically(self):
        with tempfile.TemporaryDirectory() as tmp:
            media = Path(tmp) / "take.mp4"
            media.write_bytes(b"source")
            output = Path(tmp) / "take.aroll.json"
            credit = "ترجمة نانسي قنقر"
            audio = AudioIndex([-70.0] * 100 + [-20.0] * 100 + [-70.0] * 100, .01)
            transcript = {"segments": [
                {"start": .5, "end": 2.1, "text": credit},
                {"start": 2.2, "end": 2.8, "text": credit},
            ]}
            args = Namespace(media=str(media), lang="ar", model="fixture", reindex=False,
                             fps=30.0, out=str(output))
            with patch("aroll.AudioIndex.build_or_load", return_value=audio), \
                    patch("aroll.transcribe", return_value=transcript), patch("aroll.print_handout"):
                self.assertEqual(cmd_index(args), 0)
            beats = json.loads(output.read_text())["beats"]
            self.assertEqual(len(beats), 1)
            self.assertEqual(beats[0]["text"], credit)

    def test_transcript_cache_matches_language_and_model_and_publishes_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            media = Path(tmp) / "take.wav"
            media.write_bytes(b"source")
            calls = []

            def fake_transcribe(_media, **options):
                calls.append(options["language"])
                return {"segments": [], "language": options["language"]}

            whisper = SimpleNamespace(load_model=lambda _model: SimpleNamespace(transcribe=fake_transcribe))
            with patch.dict(sys.modules, {"whisper": whisper}), patch("aroll.shutil.which", return_value=None):
                self.assertEqual(transcribe(str(media), "ar", "tiny", tmp)["language"], "ar")
                self.assertEqual(transcribe(str(media), "ar", "tiny", tmp)["language"], "ar")
                self.assertEqual(transcribe(str(media), "en", "tiny", tmp)["language"], "en")
            self.assertEqual(calls, ["ar", "en"])
            self.assertEqual(list(Path(tmp).glob(".audio-index-*")), [])

    def test_the_speech_program_is_found_without_the_path_and_its_absence_is_one_sentence(self):
        with tempfile.TemporaryDirectory() as tmp:
            media = Path(tmp) / "take.mp4"
            media.write_bytes(b"source")
            home = {"HOME": tmp, "PATH": "/usr/bin:/bin"}
            with patch.dict(os.environ, home), patch.dict(sys.modules, {"whisper": None}):
                with self.assertRaisesRegex(SystemExit, "^cut needs a speech model on this computer.*uv tool install mlx-whisper.*--model small"):
                    transcribe(str(media), "ar", "org/model", cache_dir=tmp)
                # `uv tool install` puts it here, and a new Mac has no such folder on its PATH.
                program = Path(tmp) / ".local/bin/mlx_whisper"
                program.parent.mkdir(parents=True)
                program.write_text("""#!/bin/sh
while [ "$1" != --output-dir ]; do shift; done
echo '{"segments": [], "from": "uv"}' > "$2/out.json"
""")
                program.chmod(0o755)
                self.assertEqual(transcribe(str(media), "ar", "org/model", cache_dir=tmp)["from"], "uv")
            with patch.dict(os.environ, {**home, "HOME": str(Path(tmp) / "nobody")}), patch.dict(sys.modules, {"whisper": SimpleNamespace()}):
                with self.assertRaisesRegex(SystemExit, "org/other needs mlx_whisper.*--model small"):
                    transcribe(str(media), "ar", "org/other", cache_dir=tmp)

    def test_a_printed_command_has_no_path_of_the_tool_in_it(self):
        with patch.dict(os.environ, {"CAPCUTCTL_NODE": "/opt/node", "CAPCUTCTL_BIN": "/opt/cli/bin/capcutctl.mjs"}):
            self.assertEqual(_shell_command(capcutctl_cmd("new", "--project", "My Edit")), "capcutctl new --project 'My Edit'")

    def test_same_path_same_size_fast_overwrite_invalidates_aroll_index(self):
        with tempfile.TemporaryDirectory() as tmp:
            media = Path(tmp) / "take.mp4"
            media.write_bytes(b"A" * 8192)
            before_stat = media.stat()
            before = media_token(media)
            index = Path(tmp) / "take.aroll.json"
            index.write_text(json.dumps({
                "version": AROLL_INDEX_VERSION,
                "media": str(media),
                "source_token": before,
            }))
            self.assertTrue(index_is_current(index, media))

            # Preserve inode, size, and nanosecond mtime to model a fast overwrite that
            # defeats metadata-only cache keys.
            media.write_bytes(b"B" * 8192)
            os.utime(media, ns=(before_stat.st_atime_ns, before_stat.st_mtime_ns))
            after = media_token(media)

            self.assertEqual(before["ino"], after["ino"])
            self.assertEqual(before["size"], after["size"])
            self.assertEqual(before["mtime_ns"], after["mtime_ns"])
            self.assertNotEqual(before["content_hash"], after["content_hash"])
            self.assertFalse(index_is_current(index, media))

    def test_copied_media_keeps_its_index_touched_media_does_not_and_same_named_takes_keep_their_transcripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "take.mp4"
            media.write_bytes(b"A" * 8192)
            index = root / "take.aroll.json"
            index.write_text(json.dumps({
                "version": AROLL_INDEX_VERSION, "media": str(media), "source_token": media_token(media),
            }))
            copy = root / "proj" / "Downloads__take.mp4"
            copy.parent.mkdir()
            shutil.copy2(media, copy)
            self.assertTrue(index_is_current(index, copy), "a copy has the same bytes")
            stat = media.stat()
            os.utime(media, ns=(stat.st_atime_ns, stat.st_mtime_ns + 3_000_000_000))
            self.assertFalse(index_is_current(index, media),
                             "a new mtime on the same inode may be a rewrite the sampled hash misses")
            self.assertTrue(index_is_current(index, copy), "the copy is still the same bytes")

            first, second = root / "one" / "face.wav", root / "two" / "face.wav"
            first.parent.mkdir()
            second.parent.mkdir()
            first.write_bytes(b"first take")
            second.write_bytes(b"second take")
            cache = root / "cache"
            cache.mkdir()
            legacy = cache / "face.whisper-tiny.json"
            legacy.write_text(json.dumps({"_token": media_token(first), "_settings": {"language": "ar", "model": "tiny"},
                                          "segments": [], "language": "legacy-first"}))
            calls = []

            def fake_transcribe(path, **options):
                calls.append(path)
                return {"segments": [], "language": Path(path).parent.name}

            whisper = SimpleNamespace(load_model=lambda _model: SimpleNamespace(transcribe=fake_transcribe))
            with patch.dict(sys.modules, {"whisper": whisper}), patch("aroll.shutil.which", return_value=None):
                self.assertEqual(transcribe(str(first), "ar", "tiny", str(cache))["language"], "legacy-first")
                self.assertEqual(transcribe(str(second), "ar", "tiny", str(cache))["language"], "two")
                self.assertEqual(transcribe(str(second), "ar", "tiny", str(cache))["language"], "two")
            self.assertEqual(calls, [str(second)])
            self.assertEqual(json.loads(legacy.read_text())["language"], "legacy-first",
                             "the legacy unkeyed transcript is never overwritten")
            keyed = list(cache.glob("face.whisper-tiny.*.json"))
            self.assertEqual(len(keyed), 2, "the legacy hit is migrated to its keyed name")
            stat = first.stat()
            os.utime(first, ns=(stat.st_atime_ns, stat.st_mtime_ns + 9_000_000_000))
            with patch.dict(sys.modules, {"whisper": whisper}), patch("aroll.shutil.which", return_value=None):
                self.assertEqual(transcribe(str(first), "ar", "tiny", str(cache))["language"], "one")
            self.assertEqual(calls, [str(second), str(first)], "a touched original is transcribed again")
            stamps = [json.loads(path.read_text())["_token"] for path in cache.glob("face.whisper-tiny.*.json")]
            self.assertIn(media_token(first), stamps, "and its keyed file carries the current stamp")
            self.assertEqual(json.loads(legacy.read_text())["language"], "legacy-first",
                             "the legacy unkeyed transcript is still never overwritten")

    def test_a_beat_that_the_next_beat_says_again_in_full_leaves_the_default_list(self):
        beats = [
            beat(0, "اضغطوا على زر النشر", 0, 0.0, 2.0),
            beat(1, "اضغطوا على زر النشر وبعدها انتظروا", 0, 2.1, 5.0),
            beat(2, "اضغطوا على زر النشر وبعدها انتظروا للنتيجة", 0, 5.1, 8.0),
            # Whisper gave the first word of the next sentence to this beat.
            beat(3, "If something is missing, the gate says no. If", 0, 9.0, 12.0),
            beat(4, "If something is missing, the gate says no, and names the fix.", 0, 12.1, 16.0),
        ]

        self.assertEqual(suggested_keep(beats, group_duplicates(beats)), [2, 4])

    def test_beats_that_only_open_alike_stay_and_the_first_is_a_question(self):
        beats = [
            beat(0, "An agent edited this. No, again. An", 0, 0.0, 4.0),
            beat(1, "An agent edited this video, and it never opened CapCut.", 0, 4.1, 8.0),
            beat(2, "You do not need a camera.", 0, 9.0, 11.0),
            beat(3, "You do not need a studio.", 0, 11.1, 13.0),
            beat(4, "And then", 0, 13.1, 14.0),
            beat(5, "And then you post it.", 0, 14.1, 16.0),
        ]

        self.assertEqual(suggested_keep(beats, group_duplicates(beats)), [0, 1, 2, 3, 4, 5])
        self.assertEqual([(b["id"], b["false_start"]["beat"]) for b in beats if b.get("false_start")], [(0, 1), (2, 3)])

    def test_first_word_in_preserves_explicit_trust_even_with_low_confidence(self):
        word = first_word_in({
            "words": [{
                "word": "مرحبا",
                "start": 0.30,
                "end": 0.80,
                "probability": 0.05,
                "word_start_trustworthy": True,
            }],
        }, 0.40, 0.90)

        self.assertEqual(word["word_start_trustworthy"], True)
        self.assertTrue(trustworthy_word_start(
            AudioIndex([-70.0] * 200, 0.01), word, acoustic_onset=0.36,
        ))

    def test_repair_uses_lint_predicate_for_loud_falling_boundary(self):
        db = [-70.0] * 200
        for i in range(60, 85):
            db[i] = -20.0
        idx = AudioIndex(db, 0.01)
        picked = [beat(0, "مرحبا", 0, 0.50, 0.80)]

        self.assertTrue(any("LOUD_BOUNDARY" in finding
                            for finding in lint(idx, [("b0", 0.50, 0.80)])))
        notices = repair(idx, picked)

        self.assertTrue(any("OUT 0.800" in notice and "trough" in notice for notice in notices), notices)
        self.assertFalse(any("LOUD_BOUNDARY" in finding
                             for finding in lint(idx, [("b0", picked[0]["src_in"], picked[0]["src_out"])])))

    def test_flat_loud_boundary_is_explicitly_left_blocking(self):
        idx = AudioIndex([-20.0] * 200, 0.01)
        picked = [beat(0, "مرحبا", 0, 0.50, 0.80)]

        notices = repair(idx, picked)

        self.assertTrue(any("remains blocking" in notice for notice in notices), notices)
        self.assertTrue(any("LOUD_BOUNDARY" in finding
                            for finding in lint(idx, [("b0", 0.50, 0.80)])))

    def test_plan_carries_input_fps_and_quantizes_24_and_2997(self):
        for fps in (24.0, 29.97):
            with self.subTest(fps=fps), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                media = root / "take.mp4"
                media.write_bytes(b"media")
                plan_path = root / "take.plan.json"
                start = 12.0 / fps
                end = 30.0 / fps
                data = {
                    "media": str(media),
                    "fps": fps,
                    "source_duration": 3.0,
                    "beats": [{
                        "id": 0,
                        "text": "مرحبا",
                        "src_in": start,
                        "src_out": end,
                        "dur": end - start,
                        "first_word_trustworthy": False,
                    }],
                    "default_keep": [0],
                }
                index = root / "take.aroll.json"
                index.write_text(json.dumps(data, ensure_ascii=False))
                args = Namespace(
                    index=str(index), keep=None, drop=None, no_repair=True,
                    force=False, project=None, into=None, dry_run=False,
                    plan=str(plan_path), fps=None,
                )
                with patch("aroll.AudioIndex.build_or_load",
                           return_value=AudioIndex([-70.0] * 500, 0.01)):
                    self.assertEqual(cmd_cut(args), 0)

                plan = json.loads(plan_path.read_text())
                self.assertEqual(plan["fps"], fps)
                self.assertEqual(plan["fps_contract"], {
                    "fps": fps, "quantized": True, "authority": "input",
                })
                self.assertEqual(plan["handoff"]["fps"], fps)
                for item in plan["timeline"]:
                    for field in ("tl_in", "tl_out", "src_in", "dur"):
                        self.assertLess(
                            abs(item[field] * fps - round(item[field] * fps)),
                            1e-4,
                            (fps, field, item[field]),
                        )


if __name__ == "__main__":
    unittest.main()

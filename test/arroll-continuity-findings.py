#!/usr/bin/env python3
"""Regression coverage for cross-Whisper-segment A-roll speech."""
import json
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

from aroll import cmd_cut, cmd_index, coalesce_continuous, repair, seam_repeat_findings
from audio_index import AudioIndex, lint


def cut_args(index, plan, keep, order):
    return Namespace(
        index=str(index), keep=keep, drop=None, order=order, trim_beat=None, review=None,
        no_repair=True, force=True, project=None, into=None, dry_run=True, plan=str(plan), fps=None,
    )


class ArollContinuousSpeechTest(unittest.TestCase):
    def test_cross_segment_speech_coalesces_or_refuses_without_changing_silent_cuts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "face.mp4"
            media.write_bytes(b"fixture media")
            index = root / "face.aroll.json"
            db = [-70.0] * 2400
            for sample in range(1460, 2176):
                db[sample] = -20.0
            continuous = AudioIndex(db, 0.01)
            transcript = {"segments": [
                {"start": 14.020, "end": 17.520, "text": "باستخدم هيرمس كل يوم", "words": [
                    {"word": "باستخدم", "start": 14.600, "end": 15.000},
                    {"word": "هيرمس", "start": 15.000, "end": 16.000},
                    {"word": "كل", "start": 17.060, "end": 17.240},
                    {"word": "يوم", "start": 17.240, "end": 17.520},
                ]},
                {"start": 17.520, "end": 21.767, "text": "وبصراحة بحط كلود وكودكس", "words": [
                    {"word": "وبصراحة", "start": 17.520, "end": 18.100},
                    {"word": "بحط", "start": 18.100, "end": 18.500},
                    {"word": "كلود", "start": 18.500, "end": 19.000},
                    {"word": "وكودكس", "start": 19.000, "end": 19.600},
                ]},
            ]}
            args = Namespace(media=str(media), lang="ar", model="fixture", reindex=False,
                             fps=30.0, out=str(index))
            with patch("aroll.AudioIndex.build_or_load", return_value=continuous), \
                    patch("aroll.transcribe", return_value=transcript), \
                    patch("aroll.snap", side_effect=[(14.600, 17.100), (17.167, 21.767)]):
                self.assertEqual(cmd_index(args), 0)

            indexed = json.loads(index.read_text())
            self.assertEqual(indexed["beats"][1]["continuation_of"], 0)
            self.assertEqual(indexed["beats"][1]["foreign_lead"], "كل يوم")

            plan_path = root / "both.plan.json"
            with patch("aroll.AudioIndex.build_or_load", return_value=continuous):
                self.assertEqual(cmd_cut(cut_args(index, plan_path, "0,1", "0,1")), 0)
            plan = json.loads(plan_path.read_text())
            self.assertEqual(plan["kept"], [0, 1])
            self.assertEqual(plan["order"], [0, 1])
            self.assertEqual(len(plan["timeline"]), 1)
            clip = plan["timeline"][0]
            self.assertEqual(clip["beats"], [0, 1])
            self.assertEqual(clip["continuity"][0]["foreign_lead"], "كل يوم")
            self.assertIn("كل يوم", clip["text"])
            self.assertEqual(clip["src_dur"], clip["dur"])
            self.assertEqual(clip["tl_out"] - clip["tl_in"], clip["dur"])
            for field in ("src_in", "src_out", "src_dur", "tl_in", "tl_out", "dur"):
                self.assertAlmostEqual(clip[field] * 30, round(clip[field] * 30), places=4)

            orphan_plan = root / "orphan.plan.json"
            with patch("aroll.AudioIndex.build_or_load", return_value=continuous):
                self.assertEqual(cmd_cut(cut_args(index, orphan_plan, "1", "1")), 2)
            self.assertFalse(orphan_plan.exists())

            clipped_plan = root / "clipped.plan.json"
            with patch("aroll.AudioIndex.build_or_load", return_value=continuous):
                self.assertEqual(cmd_cut(cut_args(index, clipped_plan, "0", "0")), 2)
            self.assertFalse(clipped_plan.exists())

            normal_index = root / "normal.aroll.json"
            normal_index.write_text(json.dumps({
                "media": str(media), "fps": 30.0, "source_duration": 3.0,
                "beats": [
                    {"id": 0, "text": "first", "src_in": 0.0, "src_out": 1.0, "dur": 1.0},
                    {"id": 1, "text": "second", "src_in": 2.0, "src_out": 3.0, "dur": 1.0},
                ], "default_keep": [0, 1],
            }))
            silent = AudioIndex([-20.0] * 100 + [-70.0] * 100 + [-20.0] * 100 + [-70.0] * 100, 0.01)
            normal_plan = root / "normal.plan.json"
            with patch("aroll.AudioIndex.build_or_load", return_value=silent):
                self.assertEqual(cmd_cut(cut_args(normal_index, normal_plan, "0,1", "0,1")), 0)
            self.assertEqual([item["beats"] for item in json.loads(normal_plan.read_text())["timeline"]], [[0], [1]])


class SeamTest(unittest.TestCase):
    """Two sentences, 0.5-2.0 and 2.0-3.5 s: the voice runs on between them, or stops for a moment."""

    def picked(self, *edges, **extra):
        return [{"id": i, "text": f"line {i}", "src_in": a, "src_out": b, **extra.get(f"b{i}", {})} for i, (a, b) in enumerate(edges)]

    def voice(self, *spoken, quiet=-70.0):
        return AudioIndex([-20.0 if any(a <= i / 100 < b for a, b in spoken) else quiet for i in range(600)], 0.01)

    def test_a_cut_between_two_kept_sentences_never_goes_through_the_voice(self):
        beats = lambda clips: [clip["beats"] for clip in clips]          # noqa: E731
        runs_on = self.voice((0.5, 3.5))
        clips = coalesce_continuous(runs_on, self.picked((0.5, 2.0), (2.0, 3.5)))
        self.assertEqual((beats(clips), clips[0]["src_in"], clips[0]["src_out"], clips[0]["text"]), ([[0, 1]], 0.5, 3.5, "line 0 line 1"))
        gap = self.picked((0.5, 1.9), (2.1, 3.5))
        self.assertEqual(beats(coalesce_continuous(runs_on, gap)), [[0, 1]], "0.2 s that nobody dropped")
        self.assertEqual(beats(coalesce_continuous(runs_on, gap, {1: {"inOffset": 0.1}})), [[0], [1]], "trimmed by hand")
        self.assertEqual(beats(coalesce_continuous(runs_on, self.picked((0.5, 1.8), (2.2, 3.5)))), [[0], [1]], "0.4 s: a real cut")
        self.assertEqual(beats(coalesce_continuous(runs_on, list(reversed(self.picked((0.5, 2.0), (2.0, 3.5)))))), [[1], [0]])
        kept = self.picked((0.5, 1.0), (1.0, 1.9), (1.9, 3.5))
        self.assertEqual(beats(coalesce_continuous(runs_on, [kept[0], kept[2]])), [[0], [2]], "the one between them was dropped")
        stops = self.voice((0.5, 1.95), (2.0, 3.5))
        self.assertEqual(beats(coalesce_continuous(stops, self.picked((0.5, 1.9), (2.0, 3.5)))), [[0], [1]], "a pause: an ordinary cut")

    def test_a_pause_before_a_sentence_that_whisper_split_is_an_ordinary_cut(self):
        lead = {"b0": {"continued_by": 1}, "b1": {"continuation_of": 0, "foreign_lead": "end"}}
        trim = {0: {"outOffset": -0.1}}
        for boundaries in (None, trim):
            clips = coalesce_continuous(self.voice((0.5, 1.8), (2.0, 3.5)), self.picked((0.5, 1.95), (1.95, 3.5), **lead), boundaries)
            self.assertEqual([clip["beats"] for clip in clips], [[0], [1]])
        clips = coalesce_continuous(self.voice((0.5, 3.5)), self.picked((0.5, 1.95), (1.95, 3.5), **lead))
        self.assertEqual([clip["beats"] for clip in clips], [[0, 1]])
        with self.assertRaisesRegex(ValueError, "one continuous source span"):
            coalesce_continuous(self.voice((0.5, 3.5)), self.picked((0.5, 1.95), (1.95, 3.5), **lead), trim)

    def test_repair_cuts_the_pause_after_a_last_word(self):
        spoken = self.voice((0.5, 1.5), (2.8, 3.5))
        clips = self.picked((0.5, 2.7), (2.733333, 4.5))
        self.assertEqual(repair(spoken, clips), ["b0 OUT 2.700 -> 1.767 (cuts 0.93s dead air)"])
        self.assertAlmostEqual(clips[1]["src_out"], 4.5, msg="nothing follows the last one")
        by_hand = self.picked((0.5, 2.7), (2.733333, 4.5), b0={"_manual_out": True})
        self.assertEqual(repair(spoken, by_hand), [])
        short = self.picked((0.5, 1.85), (2.733333, 4.5))
        self.assertEqual(repair(spoken, short), [], "0.35 + 0.07 s is a normal pause")

    def test_repair_never_takes_a_quiet_last_word_for_a_pause(self):
        spoken = self.voice((0.5, 1.05), (2.0, 3.5))
        spoken.db[105:170] = [-50.0] * 65
        clips = self.picked((0.5, 1.7), (1.933333, 3.5))
        self.assertEqual((repair(spoken, clips), clips[0]["src_out"]), ([], 1.7))
        self.assertRegex("".join(lint(spoken, [(f"b{c['id']}", c["src_in"], c["src_out"]) for c in clips])), "^b0->b1 SEAM  0.7")
        spoken.db[105:170] = ([-50.0] * 3 + [-57.0] * 2) * 13
        self.assertEqual((repair(spoken, clips), clips[0]["src_out"]), ([], 1.7), "its level goes up and down")
        spoken.db[200:280] = [-70.0] * 80
        self.assertEqual(repair(spoken, self.picked((0.5, 2.7), (2.733333, 3.5))), ["b0 OUT 2.700 -> 1.933 (cuts 0.77s dead air)"], "0.25 s after it")

    def test_repair_goes_past_a_click_in_a_pause(self):
        spoken = self.voice((0.5, 1.5), (2.8, 3.5))
        spoken.db[200:205] = [-48.0] * 5
        spoken.db[240:242] = spoken.db[244:246] = [-50.0] * 2
        self.assertEqual(repair(spoken, self.picked((0.5, 2.7), (2.733333, 4.5))), ["b0 OUT 2.700 -> 1.767 (cuts 0.93s dead air)"])
        spoken.db[200:205] = [-40.0] * 5
        self.assertEqual(repair(spoken, self.picked((0.5, 2.7), (2.733333, 4.5))), ["b0 OUT 2.700 -> 2.300 (cuts 0.40s dead air)"], "loud: it stays")

    def test_a_word_that_only_reaches_the_lead_in_is_not_in_the_beat(self):
        def lead(end):
            with tempfile.TemporaryDirectory() as tmp:
                media, index = Path(tmp) / "face.mp4", Path(tmp) / "face.aroll.json"
                media.write_bytes(b"fixture media")
                words = [{"word": "one", "start": 0.6, "end": 1.2}, {"word": "two", "start": 1.2, "end": end}], [{"word": "three", "start": 2.0, "end": 3.4}]
                transcript = {"segments": [{"start": w[0]["start"], "end": w[-1]["end"], "text": " ".join(x["word"] for x in w), "words": w} for w in words]}
                args = Namespace(media=str(media), lang="en", model="fixture", reindex=False, fps=30.0, out=str(index))
                with patch("aroll.AudioIndex.build_or_load", return_value=self.voice((0.5, 1.8), (2.0, 3.5))), \
                        patch("aroll.transcribe", return_value=transcript), patch("aroll.snap", side_effect=[(0.5, 1.9), (1.933333, 3.5)]):
                    self.assertEqual(cmd_index(args), 0)
                return json.loads(index.read_text())["beats"][1].get("foreign_lead")
        self.assertIsNone(lead(1.98))
        self.assertEqual(lead(2.1), "two")


def word(text, start, end):
    return {"text": text, "start": start, "end": end, "segment": 0}


class SeamRepeatTest(unittest.TestCase):
    def test_a_phrase_on_both_sides_of_a_splice_is_one_finding(self):
        words = [word("we", 0.0, 0.3), word("open", 0.3, 0.6), word("X", 0.6, 0.8), word("Y", 0.8, 1.0),
                 word("X", 5.0, 5.2), word("Y", 5.2, 5.4), word("then", 5.4, 5.7), word("go", 5.7, 6.0)]
        clips = [{"id": 0, "src_in": 0.0, "src_out": 1.0}, {"id": 3, "src_in": 5.0, "src_out": 6.0}]
        findings = seam_repeat_findings(words, clips)
        self.assertEqual(len(findings), 1, findings)
        self.assertIn("b0->b3 SEAM_REPEAT", findings[0])
        self.assertIn("'x y'", findings[0])

    def test_one_shared_word_a_distant_repeat_and_source_neighbours_are_clean(self):
        one = [word("we", 0.0, 0.3), word("open", 0.3, 0.6), word("it", 0.6, 1.0),
               word("it", 5.0, 5.2), word("closes", 5.2, 5.6)]
        clips = [{"id": 0, "src_in": 0.0, "src_out": 1.0}, {"id": 1, "src_in": 5.0, "src_out": 6.0}]
        self.assertEqual(seam_repeat_findings(one, clips), [])

        far = [word("X", 0.0, 0.1), word("Y", 0.1, 0.2)] + [
            word(f"w{i}", 0.2 + i * 0.1, 0.3 + i * 0.1) for i in range(7)] + [
            word("X", 5.0, 5.1), word("Y", 5.1, 5.2)]
        clips = [{"id": 0, "src_in": 0.0, "src_out": 1.0}, {"id": 1, "src_in": 5.0, "src_out": 6.0}]
        self.assertEqual(seam_repeat_findings(far, clips), [], "more than k tokens away")

        # Source neighbours share the boundary words through the pad; a word instance is never
        # its own repeat.
        neighbours = [word("a", 0.0, 0.4), word("b", 0.4, 0.8), word("c", 0.8, 1.0),
                      word("d", 1.05, 1.3), word("e", 1.3, 1.6)]
        clips = [{"id": 0, "src_in": 0.0, "src_out": 1.0}, {"id": 1, "src_in": 1.03, "src_out": 1.6}]
        self.assertEqual(seam_repeat_findings(neighbours, clips), [])
        self.assertEqual(seam_repeat_findings(None, clips), [])

    def test_a_coalesced_span_is_one_clip_and_has_no_seam_to_compare(self):
        words = [word("X", 0.6, 0.8), word("Y", 0.8, 1.0), word("X", 1.1, 1.3), word("Y", 1.3, 1.5)]
        coalesced = [{"id": 0, "beats": [0, 1], "src_in": 0.5, "src_out": 1.6}]
        self.assertEqual(seam_repeat_findings(words, coalesced), [])

    def test_cut_refuses_a_seam_repeat_unless_forced_and_rebuilds_row_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "face.mp4"
            media.write_bytes(b"fixture media")
            index = root / "face.aroll.json"
            index.write_text(json.dumps({
                "media": str(media), "fps": 30.0, "source_duration": 4.0,
                "words": [word("open", 0.1, 0.5), word("the", 0.5, 0.7), word("app", 0.7, 0.95),
                          word("the", 2.05, 2.3), word("app", 2.3, 2.6), word("now", 2.6, 2.95)],
                "beats": [
                    {"id": 0, "text": "stale words", "src_in": 0.0, "src_out": 1.0, "dur": 1.0},
                    {"id": 1, "text": "the app now", "src_in": 2.0, "src_out": 3.0, "dur": 1.0},
                ], "default_keep": [0, 1],
            }))
            silent = AudioIndex([-20.0] * 100 + [-70.0] * 100 + [-20.0] * 100 + [-70.0] * 100, 0.01)
            plan_path = root / "repeat.plan.json"
            args = cut_args(index, plan_path, "0,1", "0,1")
            args.force, args.project = False, "Repeat Project"
            with patch("aroll.AudioIndex.build_or_load", return_value=silent), \
                    patch("aroll.subprocess.run") as run:
                self.assertEqual(cmd_cut(args), 1)
            run.assert_not_called()
            plan = json.loads(plan_path.read_text())
            self.assertTrue(any("SEAM_REPEAT" in f and "'the app'" in f for f in plan["lint"]), plan["lint"])
            self.assertEqual(plan["timeline"][0]["text"], "open the app")


if __name__ == "__main__":
    unittest.main()

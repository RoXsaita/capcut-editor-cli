#!/usr/bin/env python3
"""Focused A-roll regression tests; run directly with Python 3.11+."""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

from aroll import (
    AUDIO_RAMP_FRAMES,
    FRAME,
    _made,
    _print_child,
    add_audio_ramps,
    apply_audio_ramps,
    apply_boundary_adjustments,
    apply_outward_recoveries,
    audio_ramp_operations,
    capcutctl_cmd,
    cmd_cut,
    cta_findings,
    cta_patterns,
    group_duplicates,
    load_review,
    snap,
    parse_order_spec,
    parse_recovery_specs,
    parse_trim_specs,
    resolve_editorial_decisions,
    suggested_keep,
    trustworthy_word_start,
)
from audio_index import AudioIndex, lint, source_token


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


class ArollFindingsTest(unittest.TestCase):
    def test_default_keep_keeps_unique_tutorial_and_late_cta_redo(self):
        beats = [
            beat(0, "شرح طويل لكل خطوات الربط على الموبايل", 0, 0, 8),
            beat(1, "اكتبوا دليل بالتعليقات", 0, 8, 9),
            beat(2, "اكتبوا دليل بالتعليقات", 1, 20, 21),
        ]

        groups = group_duplicates(beats)

        self.assertEqual([group["members"] for group in groups if len(group["members"]) > 1], [[1, 2]])
        self.assertEqual(suggested_keep(beats, groups), [0, 2])

    def test_last_complete_wins_when_late_retry_is_truncated(self):
        beats = [
            beat(0, "افتحوا التطبيق واختاروا هيرمس", 0, 0, 4),
            beat(1, "افتحوا التطبيق", 1, 10, 11),
            beat(2, "اضغطوا على زر الربط", 0, 12, 14),
            beat(3, "اضغطوا على زر الربط", 1, 20, 22, complete=False),
        ]

        groups = group_duplicates(beats)

        self.assertEqual(suggested_keep(beats, groups), [0, 2])
        self.assertEqual(groups[0]["selected"], 0)
        self.assertEqual(groups[1]["selected"], 2)

    def test_existing_very_short_defect_marks_a_late_duplicate_incomplete(self):
        beats = [
            beat(0, "اضغطوا على زر النشر", 0, 0, 2),
            beat(1, "اضغطوا على زر النشر", 1, 10, 10.3, defects=["very short"]),
        ]

        groups = group_duplicates(beats)

        self.assertEqual(suggested_keep(beats, groups), [0])
        self.assertEqual(groups[0]["selected"], 0)

    def test_arabic_orthography_variants_are_one_group_but_unrelated_beats_are_not(self):
        beats = [
            beat(0, "أَحْلَى طريقة للربط", 0, 0, 2),
            beat(1, "احلى طريقة للربط!", 1, 10, 12),
            beat(2, "بعدها افتحوا تليجرام", 1, 13, 15),
        ]

        groups = group_duplicates(beats)

        self.assertEqual([group["members"] for group in groups if len(group["members"]) > 1], [[0, 1]])
        self.assertEqual(suggested_keep(beats, groups), [1, 2])

    def test_trusted_earlier_word_start_protects_unvoiced_arabic_lead(self):
        # The first consonant is intentionally below SOFT (-45 dB), while its vowel is
        # loud. Energy-only snapping would start at .36; the trusted Whisper start is .30.
        db = [-70.0] * 160
        for i in range(30, 36):
            db[i] = -50.0
        for i in range(36, 90):
            db[i] = -20.0
        idx = AudioIndex(db, 0.01)
        word = {"start": 0.30}

        self.assertTrue(trustworthy_word_start(idx, word, acoustic_onset=0.36))
        trusted_in, _ = snap(idx, 0.30, 0.90, word_start=0.30, word_start_trustworthy=True)
        acoustic_in, _ = snap(idx, 0.30, 0.90, word_start=0.30, word_start_trustworthy=False)
        self.assertAlmostEqual(trusted_in, 0.2333333333, places=6)
        self.assertAlmostEqual(acoustic_in, 0.30, places=6)

    def test_cut_handoff_has_two_frame_fades_and_keeps_principal_at_one_x(self):
        timeline = [
            {"beat": 0, "tl_in": 0.0, "tl_out": 2.0, "src_in": 12.0, "dur": 2.0, "text": "tutorial"},
            {"beat": 1, "tl_in": 2.0, "tl_out": 2.5, "src_in": 40.0, "dur": 0.5, "text": "CTA"},
        ]

        ramped = add_audio_ramps(timeline)
        operations = audio_ramp_operations(ramped)
        expected = round(AUDIO_RAMP_FRAMES * FRAME, 6)

        self.assertEqual([scene["speed"] for scene in ramped], [1.0, 1.0])
        for scene in ramped:
            self.assertEqual(scene["audio_fade"]["in_frames"], 2)
            self.assertEqual(scene["audio_fade"]["out_frames"], 2)
            self.assertEqual(scene["audio_fade"]["in"], expected)
            self.assertEqual(scene["audio_fade"]["out"], expected)
        self.assertEqual(len(operations), 2)
        self.assertTrue(all(op["op"] == "clip.fade" for op in operations))
        self.assertTrue(all(op["track"] == "content" for op in operations))
        self.assertTrue(all(op["in"] == expected and op["out"] == expected for op in operations))

    def test_cmd_cut_refuses_to_build_a_trusted_first_word_clip_even_with_force(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            index = root / "clip.aroll.json"
            index.write_text(json.dumps({
                "media": str(root / "media.mp4"),
                "fps": 30.0,
                "source_duration": 2.0,
                "beats": [{
                    "id": 0,
                    "text": "مرحبا",
                    "src_in": 1.0,
                    "src_out": 1.5,
                    "dur": 0.5,
                    "first_word": "مرحبا",
                    "first_word_start": 0.80,
                    "first_word_trustworthy": True,
                }],
                "default_keep": [0],
            }))
            args = Namespace(
                index=str(index), keep=None, drop=None, no_repair=True, force=True,
                project="should-not-be-created", into=None, dry_run=False, plan=None,
            )
            # -50 dB: too quiet to count as speech, but not silence. A first consonant sounds like that.
            with patch.object(__import__("aroll").AudioIndex, "build_or_load", return_value=AudioIndex([-50.0] * 200, 0.01)), \
                    patch("aroll.subprocess.run") as run:
                result = cmd_cut(args)

        self.assertEqual(result, 1)
        run.assert_not_called()

    def plan_two_beats(self, lead_db, *, first_word_start=2.0, src_in=1.933333, words=(), **options):
        """Speech, a pause, then "Every": Whisper puts its start at 2.00, the loud part begins at 2.30.
        `lead_db` is the level between the two. Returns the exit code, what was printed, and the plan."""
        db = [-60.0] * 400
        db[0:100] = [-15.0] * 100
        db[200:230] = [lead_db] * 30
        db[230:350] = [-15.0] * 120
        with tempfile.TemporaryDirectory() as tmp:
            index = Path(tmp) / "face.aroll.json"
            index.write_text(json.dumps({
                "media": str(Path(tmp) / "face.mp4"), "fps": 30.0, "source_duration": 4.0, "words": list(words), "default_keep": [0, 1],
                "beats": [beat(0, "one two", 0, 0.0, 1.0),
                          beat(1, "Every clip", 0, src_in, 3.6, first_word="Every", first_word_start=first_word_start,
                               first_word_trustworthy=True)],
            }))
            args = Namespace(**{**dict(index=str(index), keep=None, drop=None, no_repair=False, force=False, project=None, into=None,
                                       dry_run=True, plan=None), **options})
            said = io.StringIO()
            with patch.object(AudioIndex, "build_or_load", return_value=AudioIndex(db, 0.01)), contextlib.redirect_stdout(said):
                result = cmd_cut(args)
            return result, said.getvalue(), json.loads((Path(tmp) / "face.plan.json").read_text())

    def test_a_word_cannot_begin_in_hard_silence(self):
        # An index from before this rule holds the early start and an IN in front of it: 0.36 s of dead air that no trim could remove.
        result, said, plan = self.plan_two_beats(-60.0)
        self.assertEqual((result, plan["lint"]), (0, []), said)
        self.assertAlmostEqual(plan["timeline"][1]["src_in"], 2.2333333, places=5)

    def test_the_pause_ends_where_a_trusted_quiet_consonant_begins(self):
        result, said, plan = self.plan_two_beats(-50.0)
        self.assertEqual((result, plan["lint"]), (0, []), said)
        self.assertAlmostEqual(plan["timeline"][1]["src_in"], 1.9333333, places=5)
        idx = AudioIndex([-15.0] * 10 + [-50.0] * 50 + [-15.0] * 60, 0.01)
        spans = [("b0", 0.0, 0.1), ("b1", 0.1, 1.0)]
        self.assertTrue(any("SEAM" in finding for finding in lint(idx, spans)))
        self.assertEqual([f for f in lint(idx, spans, first_word_starts=[None, {"start": 0.17, "word": "s"}]) if "SEAM" in f], [])
        late = [f for f in lint(idx, spans, first_word_starts=[None, {"start": 0.5, "word": "s"}]) if "SEAM" in f]
        self.assertIn("move b1 IN to 0.433", late[0])       # not to 0.533, which FIRST_WORD_CLIPPED would refuse

    def test_a_trim_stops_at_a_quiet_first_word_only_when_its_time_is_trusted(self):
        idx = AudioIndex([-60.0] * 150 + [-50.0] * 80 + [-15.0] * 120, 0.01)
        for trusted, edge in ((True, 1.9333333), (False, 2.2333333)):
            picked = [{"id": 1, "src_in": 1.5, "src_out": 3.4, "first_word_start": 2.0, "first_word_trustworthy": trusted}]
            apply_boundary_adjustments(idx, picked, {1: {"inOffset": 0.2}})
            self.assertAlmostEqual(picked[0]["src_in"], edge, places=5)

    def test_the_advice_for_a_pause_is_an_edge_that_cut_accepts(self):
        self.assertIn("move b1 IN to 1.933", self.plan_two_beats(-50.0, src_in=1.5, no_repair=True)[1])
        result, said, plan = self.plan_two_beats(-50.0, src_in=1.5, no_repair=True, trim_beat=["1:in=+0.433"])
        self.assertEqual((result, plan["lint"]), (0, []), said)
        self.assertAlmostEqual(plan["timeline"][1]["src_in"], 1.9333333, places=5)

    def test_a_start_corrected_in_the_index_counts(self):
        words = [{"text": "Every", "start": 2.0, "end": 2.6}, {"text": "clip", "start": 2.6, "end": 3.0}]
        trim = {"trim_beat": ["1:in=+0.2"]}
        result, said, _ = self.plan_two_beats(-50.0, words=words, force=True, **trim)
        self.assertEqual(result, 1)
        self.assertIn("(words[0] of the index)", said)
        self.assertIn('correct "start" of that word in face.aroll.json', said)
        words[0]["start"] = 2.3
        result, said, plan = self.plan_two_beats(-50.0, words=words, **trim)
        self.assertEqual((result, plan["lint"]), (0, []), said)

    def test_a_dry_run_gives_the_verdict_of_the_real_run(self):
        words = [{"text": "Every", "start": 2.3, "end": 2.6}]
        for options, code in (({"dry_run": True}, 1), ({"dry_run": True, "force": True}, 0), ({"dry_run": False}, 0)):
            result, said, plan = self.plan_two_beats(-50.0, words=words, no_repair=True, **options)
            self.assertEqual(result, code, said)
            self.assertTrue(plan["lint"])
            self.assertEqual("refusing to build: open seam findings" in said, code == 1)
        self.assertLess(self.plan_two_beats(-50.0, words=words, no_repair=True)[1].index("--trim-beat"),
                        self.plan_two_beats(-50.0, words=words, no_repair=True)[1].index("--force"))

    def test_a_trim_says_when_it_used_another_place(self):
        said = self.plan_two_beats(-60.0, trim_beat=["1:in=+0.03"])[1]
        self.assertIn("asked for IN 1.967; used 2.233, because the voice begins at 2.30", said)
        self.assertNotIn("asked for", self.plan_two_beats(-60.0, trim_beat=["1:in=+0.3"])[1])

    def test_order_is_an_exact_permutation_and_trim_flags_are_inward_only(self):
        data = {
            "source_token": {"content_hash": "current"},
            "beats": [beat(0, "one", 0, 0, 1), beat(1, "two", 0, 1, 2), beat(2, "three", 0, 2, 3)],
            "default_keep": [0, 1, 2],
        }
        args = Namespace(keep="0,2", drop=None, order="2,0", trim_beat=None, review=None)
        resolved = resolve_editorial_decisions(data, args)
        self.assertEqual(resolved["kept"], [0, 2])
        self.assertEqual(resolved["order"], [2, 0])

        for order in ("2,2", "2,1", "2,9"):
            with self.subTest(order=order):
                args.order = order
                with self.assertRaisesRegex(ValueError, "permutation|duplicate|unknown"):
                    resolve_editorial_decisions(data, args)

        with self.assertRaisesRegex(ValueError, "expands"):
            parse_trim_specs(["1:in=-0.2"])
        with self.assertRaisesRegex(ValueError, "expands"):
            parse_trim_specs(["1:out=0.2"])
        self.assertEqual(parse_recovery_specs(["1:out=0.2", "2:in=0.3"]),
                         {1: {"out": 0.2}, 2: {"in": 0.3}})
        with self.assertRaisesRegex(ValueError, "positive"):
            parse_recovery_specs(["1:out=0"])
        self.assertEqual(parse_order_spec("2,0"), [2, 0])

    def test_review_file_requires_current_source_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            token = {"ino": 1, "size": 2, "mtime_ns": 3, "content_hash": "same"}
            data = {
                "source_token": token,
                "beats": [beat(0, "one", 0, 0, 1), beat(1, "two", 0, 1, 2)],
                "default_keep": [0, 1],
            }
            review = root / "decisions.json"
            review.write_text(json.dumps({
                "version": 1, "sourceToken": token, "keep": [0, 1], "order": [1, 0],
                "boundaries": {"1": {"outOffset": -0.2}},
            }))
            loaded = load_review(review, data)
            self.assertEqual(loaded["order"], [1, 0])
            self.assertEqual(loaded["boundaries"], {1: {"outOffset": -0.2}})
            self.assertEqual(loaded["recoveries"], {})

            stale = json.loads(review.read_text())
            stale["sourceToken"] = {**token, "content_hash": "old"}
            review.write_text(json.dumps(stale))
            with self.assertRaisesRegex(ValueError, "stale"):
                load_review(review, data)

    def test_inward_trim_resolves_to_acoustic_onset_and_trough_with_equal_durations(self):
        db = [-70.0] * 500
        for start, end in ((100, 150), (250, 350)):
            for index in range(start, end):
                db[index] = -20.0
        idx = AudioIndex(db, 0.01)
        picked = [beat(0, "a useful beat", 0, 0.98, 4.5)]
        adjustments = apply_boundary_adjustments(
            idx, picked, {0: {"inOffset": 0.8, "outOffset": -0.7}}, fps=30,
        )

        self.assertEqual(len(adjustments), 1)
        self.assertGreater(picked[0]["src_in"], 0.98)
        self.assertLess(picked[0]["src_out"], 4.5)
        self.assertLess(idx.at(picked[0]["src_out"]), -55.0)
        self.assertAlmostEqual(
            adjustments[0]["resolved"]["src_out"] - adjustments[0]["resolved"]["src_in"],
            picked[0]["src_out"] - picked[0]["src_in"],
        )

    def test_reviewed_outward_recovery_requires_word_and_acoustic_evidence(self):
        db = [-70.0] * 300
        for index in range(50, 124):
            db[index] = -20.0
        idx = AudioIndex(db, 0.01)
        data = {
            "source_duration": 3.0,
            "words": [
                {"text": "مرحبا", "start": 0.55, "end": 0.95, "segment": 0},
                {"text": "يوم", "start": 0.95, "end": 1.20, "segment": 0},
            ],
            "beats": [beat(0, "مرحبا", 0, 0.5, 1.0)],
        }
        picked = [dict(data["beats"][0])]
        recovered = apply_outward_recoveries(idx, picked, {0: {"out": 0.5}}, data, fps=30)
        picked_again = [dict(data["beats"][0])]
        recovered_again = apply_outward_recoveries(
            idx, picked_again, {0: {"out": 0.5}}, data, fps=30)
        self.assertEqual(recovered_again, recovered)
        self.assertEqual(picked_again[0]["src_out"], picked[0]["src_out"])
        self.assertEqual(recovered[0]["side"], "out")
        self.assertEqual([row["word"] for row in recovered[0]["evidence"]], ["يوم"])
        self.assertGreater(picked[0]["src_out"], 1.20)
        self.assertLess(idx.at(picked[0]["src_out"]), -45)
        self.assertAlmostEqual(picked[0]["src_out"] * 30, round(picked[0]["src_out"] * 30))
        self.assertIn("يوم", picked[0]["text"])

        in_db = [-70.0] * 200
        for index in range(30, 100):
            in_db[index] = -20.0
        in_data = {
            "source_duration": 2.0,
            "words": [{"text": "أول", "start": 0.35, "end": 0.60, "segment": 0}],
            "beats": [beat(0, "كلمة", 0, 0.5, 1.0)],
        }
        in_picked = [dict(in_data["beats"][0])]
        recovered_in = apply_outward_recoveries(
            AudioIndex(in_db, 0.01), in_picked, {0: {"in": 0.3}}, in_data, fps=30)
        self.assertEqual(recovered_in[0]["side"], "in")
        self.assertLessEqual(in_picked[0]["src_in"], 0.35)
        self.assertEqual(in_picked[0]["first_word"], "أول")

        silent = AudioIndex(db[:100] + [-70.0] * 20 + db[120:], 0.01)
        with self.assertRaisesRegex(ValueError, "silence|dead air"):
            apply_outward_recoveries(silent, [dict(data["beats"][0])],
                                      {0: {"out": 0.5}}, data, fps=30)

        with self.assertRaisesRegex(ValueError, "EOF"):
            apply_outward_recoveries(idx, [dict(data["beats"][0])],
                                      {0: {"out": 3.0}}, data, fps=30)

    def test_outward_recovery_refuses_kept_overlap_and_another_take(self):
        idx = AudioIndex([-20.0] * 130 + [-70.0] * 200, 0.01)
        words = [{"text": "tail", "start": 0.95, "end": 1.20, "segment": 0}]
        first = beat(0, "first", 0, 0.5, 1.0)
        second = beat(1, "second", 0, 1.1, 1.8)
        data = {"source_duration": 3.0, "words": words, "beats": [first, second]}
        with self.assertRaisesRegex(ValueError, "overlaps kept beat"):
            apply_outward_recoveries(idx, [dict(first), dict(second)],
                                      {0: {"out": 0.5}}, data, fps=30)

        other_take = beat(1, "retry", 1, 1.1, 1.8)
        data["beats"] = [first, other_take]
        with self.assertRaisesRegex(ValueError, "enters take"):
            apply_outward_recoveries(idx, [dict(first)], {0: {"out": 0.5}}, data, fps=30)

    def test_outward_recovery_handoff_is_one_x_for_new_and_transactional_paths(self):
        for mode in ("project", "into"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                media = root / "face.mp4"
                media.write_bytes(b"fixture media")
                token = source_token(media)
                index = root / "face.aroll.json"
                plan = root / "face.plan.json"
                index.write_text(json.dumps({
                    "version": 5, "media": str(media), "source_token": token, "fps": 30.0,
                    "source_duration": 3.0,
                    "words": [
                        {"text": "مرحبا", "start": 0.55, "end": 0.95, "segment": 0},
                        {"text": "يوم", "start": 0.95, "end": 1.20, "segment": 0},
                    ],
                    "beats": [beat(0, "مرحبا", 0, 0.5, 1.0)],
                    "default_keep": [0],
                }))
                args = Namespace(
                    index=str(index), keep="0", drop=None, order="0", trim_beat=None,
                    recover_beat=["0:out=0.5"], review=None, no_repair=True, force=False,
                    project="new project" if mode == "project" else None,
                    into="existing project" if mode == "into" else None,
                    dry_run=True, plan=str(plan), fps=None,
                )
                db = [-70.0] * 300
                for sample in range(50, 124):
                    db[sample] = -20.0
                with patch.object(__import__("aroll").AudioIndex, "build_or_load",
                                  return_value=AudioIndex(db, 0.01)), \
                        patch("aroll.subprocess.run") as run:
                    run.return_value.returncode = 0
                    run.return_value.stdout = ""
                    self.assertEqual(cmd_cut(args), 0)

                resolved = json.loads(plan.read_text())
                clip = resolved["timeline"][0]
                self.assertEqual(clip["speed"], 1.0)
                self.assertEqual(clip["src_dur"], clip["dur"])
                self.assertEqual(clip["tl_out"] - clip["tl_in"], clip["dur"])
                self.assertEqual(resolved["recoveries"][0]["evidence"][0]["word"], "يوم")
                command = run.call_args.args[0]
                if mode == "project":
                    self.assertEqual(command[:4], ["capcutctl", "new", "--project", "new project"])
                else:
                    self.assertEqual(command[:4], ["capcutctl", "apply", "--project", "existing project"])

    def test_cmd_cut_review_writes_ordered_one_x_plan_with_source_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "face.mp4"
            media.write_bytes(b"fixture media")
            token = source_token(media)
            index = root / "face.aroll.json"
            plan = root / "face.plan.json"
            data = {
                "version": 3,
                "media": str(media),
                "source_token": token,
                "fps": 30.0,
                "source_duration": 3.0,
                "beats": [
                    beat(0, "first", 0, 0.0, 1.0),
                    beat(1, "second", 0, 2.0, 3.0),
                ],
                "default_keep": [0, 1],
            }
            index.write_text(json.dumps(data))
            review = root / "decisions.json"
            review.write_text(json.dumps({
                "version": 1, "sourceToken": token, "keep": [0, 1], "order": [1, 0],
            }))
            args = Namespace(
                index=str(index), keep=None, drop=None, order=None, trim_beat=None,
                review=str(review), no_repair=True, force=False, project=None, into=None,
                dry_run=True, plan=str(plan), fps=None,
            )
            idx = AudioIndex([-20.0] * 100 + [-70.0] * 100
                             + [-20.0] * 100 + [-70.0] * 100, 0.01)
            with patch.object(__import__("aroll").AudioIndex, "build_or_load", return_value=idx):
                self.assertEqual(cmd_cut(args), 0)

            resolved = json.loads(plan.read_text())
            self.assertEqual(resolved["order"], [1, 0])
            self.assertEqual(resolved["sourceToken"], token)
            self.assertEqual(resolved["editorial"]["reviewFile"], str(review.absolute()))
            self.assertEqual([item["beat"] for item in resolved["timeline"]], [1, 0])
            for item in resolved["timeline"]:
                self.assertAlmostEqual(item["src_dur"], item["dur"])
                self.assertAlmostEqual(item["tl_out"] - item["tl_in"], item["dur"])

    def test_long_tail_trim_keeps_useful_beat_and_is_accepted_without_force(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "face.mp4"
            media.write_bytes(b"fixture media")
            token = source_token(media)
            index = root / "face.aroll.json"
            plan = root / "face.plan.json"
            index.write_text(json.dumps({
                "version": 3,
                "media": str(media),
                "source_token": token,
                "fps": 30.0,
                "source_duration": 6.0,
                "beats": [beat(
                    0, "a useful beat with a long tail", 0, 1.0, 4.5,
                    first_word="a", first_word_start=1.0, first_word_trustworthy=True,
                )],
                "default_keep": [0],
            }))
            args = Namespace(
                index=str(index), keep="0", drop=None, order="0",
                trim_beat=["0:out=-1.16"], review=None, no_repair=True, force=False,
                project=None, into="existing project", dry_run=False, plan=str(plan), fps=None,
            )
            # Speech ends at 2.0s; the indexed beat deliberately carries a 2.5s tail.
            idx = AudioIndex([-70.0] * 100 + [-20.0] * 100 + [-70.0] * 500, 0.01)
            with patch.object(__import__("aroll").AudioIndex, "build_or_load", return_value=idx), \
                    patch("aroll.subprocess.run") as run:
                run.return_value.returncode = 0
                run.return_value.stdout = ""
                self.assertEqual(cmd_cut(args), 0)

            resolved = json.loads(plan.read_text())
            item = resolved["timeline"][0]
            self.assertEqual(resolved["kept"], [0])
            self.assertLess(item["src_out"], 4.5)
            self.assertGreater(item["src_out"], 2.0)
            self.assertEqual(resolved["lint"], [])
            self.assertEqual(resolved["adjustments"][0]["offsets"], {"outOffset": -1.16})
            self.assertAlmostEqual(item["src_dur"], item["dur"])
            self.assertAlmostEqual(item["tl_out"] - item["tl_in"], item["dur"])
            command = run.call_args.args[0]
            self.assertEqual(command[:4], ["capcutctl", "apply", "--project", "existing project"])

    def test_source_overlap_is_a_hard_refusal_even_with_force(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "face.mp4"
            media.write_bytes(b"fixture media")
            token = source_token(media)
            index = root / "face.aroll.json"
            plan = root / "face.plan.json"
            index.write_text(json.dumps({
                "version": 3, "media": str(media), "source_token": token, "fps": 30.0,
                "source_duration": 4.0,
                "beats": [beat(0, "first", 0, 0.0, 2.0), beat(1, "overlap", 0, 1.5, 3.0)],
                "default_keep": [0, 1],
            }))
            args = Namespace(
                index=str(index), keep="0,1", drop=None, order="0,1", trim_beat=None,
                review=None, no_repair=True, force=True, project="A-roll Review", into=None,
                dry_run=False, plan=str(plan), fps=None,
            )
            idx = AudioIndex([-20.0] * 400, 0.01)
            with patch.object(__import__("aroll").AudioIndex, "build_or_load", return_value=idx), \
                    patch("aroll.subprocess.run") as run:
                self.assertEqual(cmd_cut(args), 1)
            run.assert_not_called()

    def test_in_recovery_needs_a_quiet_frame_in_continuous_speech(self):
        # Continuous speech 1.0-3.0s. P ends where W starts; beat 1 starts on X at 2.0.
        def index(dip=False):
            db = [-70.0] * 400
            for sample in range(100, 300):
                db[sample] = -20.0
            if dip:
                for sample in range(157, 161):      # 1.57-1.61: holds the 1.6s frame
                    db[sample] = -50.0               # quiet (< SOFT) yet not hard silence
            return AudioIndex(db, 0.01)

        data = {
            "source_duration": 4.0,
            "words": [
                {"text": "P", "start": 1.05, "end": 1.58, "segment": 0},
                {"text": "W", "start": 1.60, "end": 1.98, "segment": 0},
                {"text": "X", "start": 2.00, "end": 2.90, "segment": 0},
            ],
            "beats": [beat(0, "earlier", 0, 0.0, 0.5), beat(1, "X", 0, 2.0, 2.95)],
        }
        with self.assertRaisesRegex(ValueError, "quiet"):
            apply_outward_recoveries(index(), [dict(data["beats"][1])], {1: {"in": 0.45}}, data, fps=30)

        picked = [dict(data["beats"][1])]
        apply_outward_recoveries(index(dip=True), picked, {1: {"in": 0.45}}, data, fps=30)
        self.assertLessEqual(picked[0]["src_in"], 1.6 + 1e-9)
        self.assertGreaterEqual(picked[0]["src_in"], 1.57 - 1e-9)
        self.assertEqual(picked[0]["first_word"], "W")

        findings = lint(index(), [("b0", 0.0, 0.5), ("b1", 1.4667, 2.95)])
        self.assertTrue(any(f.startswith("b1 IN LOUD_BOUNDARY") for f in findings), findings)
        clean = lint(index(dip=True), [("b0", 0.0, 0.5), ("b1", 1.6, 2.95)])
        self.assertFalse(any("IN LOUD_BOUNDARY" in f for f in clean), clean)
        first = lint(index(), [("b1", 1.4667, 2.95)])
        self.assertFalse(any("IN LOUD_BOUNDARY" in f for f in first), "the opening clip is not a splice")

    def test_snap_does_not_build_a_beat_out_of_the_next_utterance(self):
        db = [-70.0] * 800
        for sample in list(range(200, 230)) + list(range(400, 600)):
            db[sample] = -20.0
        idx = AudioIndex(db, 0.01)
        self.assertIsNone(snap(idx, 2.0, 2.3, floor=2.35))
        self.assertIsNone(snap(idx, 2.0, 2.3, floor=2.30))
        src_in, _ = snap(idx, 4.0, 6.0, floor=2.35)
        self.assertAlmostEqual(src_in, 3.9333333333, places=6)

        early = [-70.0] * 400
        for sample in range(220, 260):
            early[sample] = -20.0
        self.assertIsNotNone(snap(AudioIndex(early, 0.01), 2.0, 2.3),
                             "an early Whisper end still keeps its beat")

    def test_cta_dropped_and_not_last_warn_without_refusing(self):
        patterns = cta_patterns(env={"CAPCUTCTL_CTA_PATTERNS": json.dumps(
            ["\\bتابع(?:و|وا|وني|ونا|ني)\\b", "\\bfollow\\b"])})
        beats = [
            beat(0, "شرح طويل لكل الخطوات", 0, 0, 4),
            beat(1, "تابعوني لتعرفوا اكتر", 0, 4, 6),
            beat(2, "خطوة اخيرة مهمة", 0, 6, 8),
        ]
        dropped = cta_findings(beats, [0, 2], patterns)
        self.assertEqual(dropped["beats"], [1])
        self.assertTrue(any(f.startswith("CTA_DROPPED  b1") for f in dropped["findings"]), dropped)

        not_last = cta_findings(beats, [0, 1, 2], patterns)
        self.assertEqual([f.split()[0] for f in not_last["findings"]], ["CTA_NOT_LAST"])

        self.assertEqual(cta_findings(beats, [0, 2, 1], patterns)["findings"], [])
        self.assertEqual(cta_findings(beats, [0, 2], [])["findings"], [])

        retry = beats + [beat(3, "تابعوني لتعرفوا اكتر", 1, 20, 22)]
        self.assertEqual(cta_findings(retry, [0, 2, 3], patterns)["findings"], [],
                         "the kept retry of the CTA covers the dropped attempt")
        self.assertEqual(cta_patterns(env={"CAPCUTCTL_CTA_PATTERNS": '["("]'}), [])

    def test_cmd_cut_writes_plan_cta_and_still_builds(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "face.mp4"
            media.write_bytes(b"fixture media")
            token = source_token(media)
            index = root / "face.aroll.json"
            plan = root / "face.plan.json"
            index.write_text(json.dumps({
                "version": 6, "media": str(media), "source_token": token, "fps": 30.0,
                "source_duration": 4.0,
                "beats": [beat(0, "follow for more", 0, 0.0, 1.0), beat(1, "the tutorial", 0, 2.0, 3.0)],
                "default_keep": [0, 1],
            }))
            args = Namespace(
                index=str(index), keep="0,1", drop=None, order="0,1", trim_beat=None,
                review=None, no_repair=True, force=False, project=None, into=None,
                dry_run=True, plan=str(plan), fps=None,
            )
            idx = AudioIndex([-20.0] * 100 + [-70.0] * 100 + [-20.0] * 100 + [-70.0] * 100, 0.01)
            output = io.StringIO()
            with patch.object(__import__("aroll").AudioIndex, "build_or_load", return_value=idx), \
                    patch.dict("os.environ", {"CAPCUTCTL_CTA_PATTERNS": json.dumps(["\\bfollow\\b"])}), \
                    contextlib.redirect_stdout(output):
                self.assertEqual(cmd_cut(args), 0)
            resolved = json.loads(plan.read_text())
            self.assertEqual(resolved["cta"]["beats"], [0])
            self.assertTrue(resolved["cta"]["findings"][0].startswith("CTA_NOT_LAST"))
            self.assertNotIn("CTA_NOT_LAST", " ".join(resolved["lint"]))
            self.assertIn("! CTA CTA_NOT_LAST", output.getvalue())


class CapcutctlCallbackTests(unittest.TestCase):
    """aroll.py calls capcutctl back; it must be the checkout that launched it."""

    def test_callback_uses_the_launching_node_and_bin_and_forwards_root(self):
        env = {"CAPCUTCTL_NODE": "/opt/node", "CAPCUTCTL_BIN": "/checkout/bin/capcutctl.mjs"}
        with patch.dict("os.environ", env), patch("aroll.subprocess.run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = ""
            self.assertEqual(apply_audio_ramps("Project", [{"tl_in": 0.0}], root="/drafts", force_running=True), 0)
        cmd = run.call_args.args[0]
        self.assertEqual(cmd[:2], ["/opt/node", "/checkout/bin/capcutctl.mjs"])
        self.assertEqual(cmd[2:4], ["apply", "--project"])
        self.assertEqual(cmd[cmd.index("--root") + 1], "/drafts")
        self.assertIn("--force-running", cmd)

    def test_a_child_that_worked_says_one_line_and_one_that_failed_says_all(self):
        scenes = [{"start": 0, "end": 1.5, "source": 4}, {"start": 1.5, "end": 2, "source": 9}]
        record = json.dumps({"scenes": scenes, "duration": 50.0, "carriedOver": "none", "note": "Open CapCut once."}, indent=2)
        dry = json.dumps({"scenes": scenes, "dryRun": True}, indent=2)       # with a "Preset 3": no carriedOver, never a duration
        for code, printed, expected in (
            (0, f"warning: a note first\n{record}\n",
             "warning: a note first\nmade the project: 2 clips, 2.00 s\n  carried over: none\n  Open CapCut once.\n"),
            (0, f"{dry}\n", "would make the project: 2 clips, 2.00 s\n"),
            (1, f"{record}\n", f"{record}\n"),
            (2, "NO_TEMPLATE: not here\n", "NO_TEMPLATE: not here\n"),
            (0, '{\n  "another": "record"\n}\n', '{\n  "another": "record"\n}\n'),
            (0, "", ""),
        ):
            said = io.StringIO()
            with contextlib.redirect_stdout(said):
                _print_child(subprocess.CompletedProcess([], code, stdout=printed), _made)
            self.assertEqual(said.getvalue(), expected)

    def test_callback_falls_back_to_path_and_names_a_missing_capcutctl(self):
        with patch.dict("os.environ", {"CAPCUTCTL_NODE": "", "CAPCUTCTL_BIN": ""}):
            self.assertEqual(capcutctl_cmd("new", "--project", "P")[:2], ["capcutctl", "new"])
            with patch("aroll.subprocess.run", side_effect=FileNotFoundError("capcutctl")):
                self.assertEqual(apply_audio_ramps("Project", [{"tl_in": 0.0}]), 127)


if __name__ == "__main__":
    unittest.main()

import contextlib
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from bisect import bisect_right
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import frame_qa  # noqa: E402
from ffmpeg_sum import plus  # noqa: E402


def segment(segment_id, start, duration, material="VIDEO", desc=""):
    return {
        "id": segment_id,
        "material_id": material,
        "desc": desc,
        "target_timerange": {
            "start": round(start * 1_000_000),
            "duration": round(duration * 1_000_000),
        },
        "source_timerange": {
            "start": 0,
            "duration": round(duration * 1_000_000),
        },
    }


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *map(str, args)], check=True)


def recording(path, seconds):
    """A recording with a new picture only where something changes: picture i stands for seconds[i]. Its red is 0, 50 … 200, and again."""
    numbers = [*range(len(seconds)), len(seconds) - 1]                          # the last one again, so that it stands too
    starts = plus(["0", *(f"gte(N\\,{n})*{duration}" for n, duration in enumerate(seconds, 1))])
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "32x32", "-i", "-",
                    "-vf", f"settb=1/90000,setpts=({starts})/TB", "-enc_time_base", "1/90000", "-fps_mode", "passthrough",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
                   input=b"".join(bytes([n % 5 * 50, 0, 0]) * 32 * 32 for n in numbers), check=True)
    return str(path)


def which(sample):
    return round(sample.image.getpixel((16, 16))[0] / 50)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required")
class WhichPictureTests(unittest.TestCase):
    """CapCut shows the last picture that has started. Compared with real exports on 25 Dec 2026."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)
        frame_qa._cache_reset()

    def test_a_picture_stands_until_the_next_one_starts(self):
        media = recording(self.root / "phone.mp4", (0.12, 0.88, 0.24, 0.76))
        wanted = {0: 0, 0.08: 0, 0.119: 1, 0.5: 1, 0.97: 1, 0.9985: 2, 1.0: 2, 1.2: 2, 1.3: 3, 1.9: 3}
        many = frame_qa._decode_batch(media, wanted, (32, 32))
        for second, picture in wanted.items():
            with self.subTest(second=second):
                alone = frame_qa.extract_frame(media, second)
                self.assertEqual((which(alone), which(many[media, second])), (picture, picture))
                self.assertFalse(alone.wrong or many[media, second].wrong)
                self.assertAlmostEqual(alone.start, many[media, second].start, places=5)

    def test_the_list_of_pictures_is_what_ffmpeg_decodes(self):
        base = recording(self.root / "base.mp4", (0.12, 0.88, 0.24, 0.76))
        late, trimmed = self.root / "late.mp4", self.root / "trimmed.mp4"
        ffmpeg("-itsoffset", "10", "-i", base, "-map", "0:v:0", "-c", "copy", "-copyts", late)
        ffmpeg("-f", "lavfi", "-i", "testsrc=s=32x32:r=8:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", self.root / "whole.mp4")
        ffmpeg("-ss", "1.3", "-i", self.root / "whole.mp4", "-c", "copy", trimmed)      # its first pictures are there, and not shown
        for media in (base, late, trimmed):
            seen = subprocess.run(["ffmpeg", "-hide_banner", "-copyts", "-start_at_zero", "-i", str(media), "-vf", "showinfo", "-f", "null", "-"],
                                  check=True, capture_output=True, text=True).stderr
            starts, end = frame_qa.frame_times(str(media))
            np.testing.assert_allclose(starts, frame_qa._showinfo(seen), atol=1e-4, err_msg=str(media))
            self.assertGreaterEqual(end, starts[-1])

    def test_after_its_last_second_a_file_has_no_picture(self):
        media = recording(self.root / "short.mp4", (0.5, 0.5))
        _starts, end = frame_qa.frame_times(media)
        self.assertEqual(which(frame_qa.extract_frame(media, end + 0.01)), 1)
        with self.assertRaisesRegex(frame_qa.FrameExtractionError, rf"no picture at second 9.000 of .*short.mp4: it ends at {end:.3f}"):
            frame_qa.extract_frame(media, 9)
        with self.assertRaisesRegex(frame_qa.FrameExtractionError, "cannot read .*none.mp4: No such file"):
            frame_qa.extract_frame(str(self.root / "none.mp4"), 0)

    def test_a_seek_that_misses_is_done_again_the_slow_way_and_a_wrong_picture_is_named(self):
        image, out = Image.new("RGBA", (4, 4)), io.StringIO()
        for fast, slow, wrong in ((1.0, None, False), (0.9, 1.0, False), (0.9, 1.7, True)):
            given = [(image, second) for second in (fast, slow) if second is not None]
            with patch.object(frame_qa, "frame_times", return_value=([0.0, 1.0, 1.5], 2.0)), \
                    patch.object(frame_qa, "_extract_path", side_effect=given) as read:
                sample = frame_qa.extract_frame("take.mp4", 1.2)
            self.assertEqual([call.kwargs["accurate"] for call in read.call_args_list], [False, True][:len(given)])
            self.assertEqual({call.args[1] for call in read.call_args_list}, {1.0})
            self.assertEqual(sample.wrong, wrong)
            with contextlib.redirect_stdout(out):
                frame_qa.report_wrong_pictures([("/x/take.mp4", sample)])
        self.assertEqual(out.getvalue(), "  take.mp4: this is the picture of second 1.700, not of 1.200: ffmpeg did not find that one\n")

    def test_a_preview_reads_each_stretch_of_a_file_with_one_ffmpeg(self):
        media = recording(self.root / "long.mp4", (1, 7, 1, 1))
        real, started = frame_qa._start_process, []
        with patch.object(frame_qa, "_start_process", side_effect=lambda command, **rest: started.append(command) or real(command, **rest)):
            found = frame_qa._decode_batch(media, [0.5, 1.5, 6, 8.5, 9.5, 99], (32, 32))
        self.assertEqual({second: which(sample) for (_path, second), sample in found.items()}, {0.5: 0, 1.5: 1, 6: 1, 8.5: 2, 9.5: 3})
        self.assertEqual(len(started), 2, "the pictures of second 0 and 1, then those of 8 and 9")

    def test_a_decoder_that_gives_too_little_is_replaced_by_the_one_in_software(self):
        media = recording(self.root / "hevc.mp4", (0.5, 0.5))
        with patch.object(frame_qa, "_PREVIEW_HWACCEL", ["-hwaccel", "none-such"]):
            self.assertEqual(sorted(which(sample) for sample in frame_qa._decode_batch(media, [0.1, 0.6], (32, 32)).values()), [0, 1])
            self.assertEqual(frame_qa._PREVIEW_HWACCEL, [])

    def test_a_picture_that_did_not_come_is_read_alone_and_its_file_is_named(self):
        media = recording(self.root / "odd.mp4", (0.5, 0.5))
        timeline = {"tracks": [{"type": "video", "segments": [segment("a", 0, 1)]}], "materials": {"videos": [{"id": "VIDEO", "path": media}]}}
        with patch.object(frame_qa, "_decode_batch", return_value={}):
            sample = (provider := frame_qa._PreviewFrameProvider(str(self.root), timeline, [0.6], (16, 16)).at(0.6))(media, 0.6)
        self.assertEqual((which(replace(sample, image=sample.image.resize((32, 32)))), sample.image.size), (1, (16, 16)))
        self.assertEqual((provider.alone, provider.slow_files), (1, {"odd.mp4"}))

    def test_the_moment_of_a_cut_shows_the_new_clip(self):
        red, blue, hidden = (str(self.root / f"{name}.mp4") for name in ("red", "blue", "lime"))
        for path in (red, blue, hidden):
            ffmpeg("-f", "lavfi", "-i", f"color=c={Path(path).stem}:s=32x32:r=30:d=5", "-pix_fmt", "yuv420p", path)
        timeline = {"canvas_config": {"width": 32, "height": 32}, "materials": {"videos": [{"id": path, "path": path} for path in (red, blue, hidden)]},
                    "tracks": [{"type": "video", "segments": [segment("a", 0, 2.01, red), segment("b", 2.01, 2, blue)]},
                               {"type": "video", "segments": [{**segment("c", 0, 5, hidden), "visible": False}]}]}
        provider = frame_qa._PreviewFrameProvider(str(self.root), timeline, [2.01], (32, 32)).at(2.01)       # 2.01 * 1e6 is a hair under 2,010,000
        shown = frame_qa.render(str(self.root), timeline, 2.01, frame_provider=provider)[0]
        self.assertGreater(shown.getpixel((16, 16))[2], 200)
        self.assertEqual((provider.alone, [Path(path).name for path, _second in provider.frames]), (0, ["blue.mp4"]))

    def stands(self, media, second):
        """The number of the picture that stands at this second, as `which` reads it. One that starts 2 ms later counts."""
        return (bisect_right(frame_qa.frame_times(media)[0], second + 2e-3) - 1) % 5

    def test_a_screen_that_waits_and_then_moves_keeps_every_picture_in_its_place(self):
        # ffmpeg guesses one picture a second for this file, and in its usual mode it drops pictures of the fast part.
        media = recording(self.root / "chat.mp4", [1] * 6 + [0.0125, 0.0195, 0.017] * 60 + [1] * 6)
        moments = [n / 6 for n in range(84)]
        found = frame_qa._decode_batch(media, moments, (32, 32))
        self.assertEqual([which(found[media, second]) for second in moments], [self.stands(media, second) for second in moments])

    def test_two_pictures_that_start_at_one_time_take_the_place_of_no_other(self):
        media = recording(self.root / "twice.mp4", (0.5, 0, 0.5, 0.5))                    # nobody ever sees picture 1
        found = frame_qa._decode_batch(media, [0.1, 0.6, 1.2], (32, 32))
        self.assertEqual({second: which(sample) for (_path, second), sample in found.items()}, {0.1: 0, 0.6: 2, 1.2: 3})

    def test_the_cuts_of_a_talking_head_move_no_picture(self):
        media = recording(self.root / "take.mp4", [1 / 30] * 180)
        clips = [segment(f"c{n}", n * 0.97, 0.97) for n in range(12)]
        for n, clip in enumerate(clips):
            clip["source_timerange"]["start"] = 400_000 * n
        timeline = {"duration": 11_640_000, "canvas_config": {"width": 32, "height": 32}, "tracks": [{"type": "video", "segments": clips}],
                    "materials": {"videos": [{"id": "VIDEO", "path": media}]}}
        frame_qa.write_preview(str(self.root), timeline, str(self.root / "preview.mp4"), fps=10, resolution="32x32", cache=False, announce=False)
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(self.root / "preview.mp4"), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                             check=True, capture_output=True).stdout
        reds = np.frombuffer(raw, np.uint8).reshape((-1, 32, 32, 3))[:, 16, 16, 0]
        self.assertEqual([round(red / 50) for red in reds], [self.stands(media, n / 10 - 0.97 * int(n / 9.7) + 0.4 * int(n / 9.7)) for n in range(116)])

    def test_an_enlarged_clip_is_read_as_large_as_it_is_shown(self):
        media = str(self.root / "screen.mp4")
        ffmpeg("-f", "lavfi", "-i", "color=c=red:s=128x64:r=8:d=2", "-pix_fmt", "yuv420p", media)
        key = {"property_type": "KFTypeScaleX", "keyframe_list": [{"time_offset": 0, "values": [1.0]}, {"time_offset": 1_000_000, "values": [3.0]}]}
        for change, size in (({}, (32, 16)), ({"clip": {"scale": {"x": 2.0, "y": 2.0}}}, (64, 32)), ({"common_keyframes": [key]}, (96, 48)),
                             ({"clip": {"scale": {"x": 9.0, "y": 9.0}}}, (128, 64)), ({"clip": {"scale": {"x": 0.2, "y": 0.2}}}, (32, 16))):
            timeline = {"tracks": [{"type": "video", "segments": [{**segment("a", 0, 1), **change}]}], "materials": {"videos": [{"id": "VIDEO", "path": media}]}}
            together = frame_qa._PreviewFrameProvider(str(self.root), timeline, [0.5], (32, 32)).at(0.5)(media, 0.5)
            with patch.object(frame_qa, "_decode_batch", return_value={}):
                alone = frame_qa._PreviewFrameProvider(str(self.root), timeline, [0.5], (32, 32)).at(0.5)(media, 0.5)
            self.assertEqual((together.image.size, alone.image.size), (size, size), change)
        # Four moments of 96 x 48 points fit into this memory, and only one of the clip that shows 128 x 64 beside it.
        with patch.object(frame_qa, "_CACHE_BUDGET", 4 * 4 * 96 * 48):
            timeline["tracks"][0]["segments"] = [{**segment("a", 0, 1), "common_keyframes": [key]}]
            self.assertEqual(len(frame_qa._PreviewFrameProvider(str(self.root), timeline, [n / 8 for n in range(8)], (32, 32)).at(0.0).ready), 4)

    def test_a_film_that_is_stored_on_its_side_stands_upright(self):
        ffmpeg("-f", "lavfi", "-i", "color=c=red:s=64x32:r=8:d=2", "-pix_fmt", "yuv420p", self.root / "flat.mp4")
        media = str(self.root / "phone.mov")
        ffmpeg("-display_rotation", "90", "-i", self.root / "flat.mp4", "-c", "copy", media)
        timeline = {"canvas_config": {"width": 32, "height": 64}, "tracks": [{"type": "video", "segments": [segment("a", 0, 2)]}],
                    "materials": {"videos": [{"id": "VIDEO", "path": media}]}}
        provider = frame_qa._PreviewFrameProvider(str(self.root), timeline, [1.0], (32, 64)).at(1.0)
        _image, rows, *_ = frame_qa.render(str(self.root), timeline, 1.0, frame_provider=provider)
        self.assertEqual((rows[0][3], provider.alone), ((0, 0, 32, 64), 0))

    def test_of_two_video_tracks_the_first_one_counts_everywhere(self):
        first = recording(self.root / "first.mp4", (0.5, 0.5, 1))
        ffmpeg("-f", "lavfi", "-i", "color=c=lime:s=128x128:r=30:d=2", "-pix_fmt", "yuv420p", self.root / "second.mp4")
        media = str(self.root / "both.mkv")
        ffmpeg("-i", first, "-i", self.root / "second.mp4", "-map", "0:v", "-map", "1:v", "-c", "copy", media)
        found = frame_qa._decode_batch(media, [0.1, 0.6, 1.2], (128, 128))
        self.assertEqual([which(found[media, second]) for second in (0.1, 0.6, 1.2)], [0, 1, 2])
        self.assertEqual([which(frame_qa.extract_frame(media, second)) for second in (0.1, 0.6, 1.2)], [0, 1, 2])

    def test_a_name_that_looks_like_a_time_is_no_time(self):
        media = shutil.copy(recording(self.root / "a.mp4", (0.5, 0.5, 0.5)), self.root / "pts: 7 pts_time:3.mp4")
        found = frame_qa._decode_batch(str(media), [0.1, 0.6, 1.2], (32, 32))
        self.assertEqual({second: which(sample) for (_path, second), sample in found.items()}, {0.1: 0, 0.6: 1, 1.2: 2})

    def test_a_bmp_is_a_still(self):
        Image.new("RGB", (32, 32), (150, 0, 0)).save(self.root / "card.bmp")
        self.assertEqual(which(frame_qa.extract_frame(str(self.root / "card.bmp"), 7)), 3)

    def test_after_ctrl_c_no_helper_goes_on(self):
        def stopped(*_args):
            runtime.cancelled = True
            raise frame_qa.PreviewCancelled("preview cancelled")
        media = recording(self.root / "long.mp4", (1, 1))
        with frame_qa._PreviewRuntime() as runtime, patch.object(frame_qa, "picture_at", side_effect=stopped) as asked:
            with self.assertRaises(frame_qa.PreviewCancelled):
                frame_qa._decode_batch(media, [0.1, 0.2, 0.3], (32, 32))
        self.assertEqual(asked.call_count, 1)
        with frame_qa._PreviewRuntime() as runtime:           # a file that waited for its turn starts its decoder now
            runtime.cancelled = True
            late = frame_qa._start_process([sys.executable, "-c", "import time; time.sleep(20)"])
            self.addCleanup(late.kill)
            self.assertIsNotNone(late.wait(timeout=5))

    def test_a_recording_that_holds_a_picture_moves_nothing_after_it(self):
        ffmpeg("-f", "lavfi", "-i", "color=c=blue:s=32x32:r=30:d=3", "-pix_fmt", "yuv420p", self.root / "face.mp4")
        timeline = {"duration": 4_000_000, "canvas_config": {"width": 32, "height": 32},
                    "tracks": [{"type": "video", "segments": [segment("a", 0, 2, "PHONE"), segment("b", 2, 2, "FACE")]}],
                    "materials": {"videos": [{"id": "PHONE", "path": recording(self.root / "phone.mp4", (0.2, 1.6, 0.2, 2))},
                                             {"id": "FACE", "path": str(self.root / "face.mp4")}]}}
        frame_qa.write_preview(str(self.root), timeline, str(self.root / "preview.mp4"), fps=10, resolution="32x32", cache=False, announce=False)
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(self.root / "preview.mp4"), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                             check=True, capture_output=True).stdout
        points = np.frombuffer(raw, np.uint8).reshape((-1, 32, 32, 3))[:, 16, 16]
        self.assertEqual([round(red / 50) for red, _green, _blue in points[:20]], [0] * 2 + [1] * 16 + [2] * 2)
        self.assertEqual([blue > 150 for _red, _green, blue in points], [False] * 20 + [True] * 20)

    def test_a_long_preview_keeps_the_pictures_of_one_stretch_only(self):
        media = recording(self.root / "long.mp4", (1, 1, 1, 1))
        timeline = {"tracks": [{"type": "video", "segments": [segment("a", 0, 4)]}], "materials": {"videos": [{"id": "VIDEO", "path": media}]}}
        times, most, seen = [0.5, 1.5, 2.5, 3.5], 0, []
        with patch.object(frame_qa, "_CACHE_BUDGET", 2 * 32 * 32 * 4):
            provider = frame_qa._PreviewFrameProvider(str(self.root), timeline, times, (32, 32))
            for t in times:
                seen.append(which(provider.at(t)(media, t)))
                most = max(most, len(provider.frames))
        self.assertEqual((seen, most, provider.alone), ([0, 1, 2, 3], 2, 0))
        # One ffmpeg dies at 8,000 moments: a small picture must not let a stretch grow without an end.
        many = [n / 1000 for n in range(4000)]
        self.assertEqual(len(frame_qa._PreviewFrameProvider(str(self.root), timeline, many, (32, 32)).at(0.0).ready), 500)

    def test_a_clip_that_is_half_transparent_looks_the_same_the_second_time(self):
        Image.new("RGB", (32, 32), "white").save(self.root / "card.png")
        timeline = {"canvas_config": {"width": 32, "height": 32}, "materials": {"videos": [{"id": "VIDEO", "path": str(self.root / "card.png")}]},
                    "tracks": [{"type": "video", "segments": [{**segment("card", 0, 1), "clip": {"alpha": 0.5}}]}]}
        first, second = (frame_qa.render(str(self.root), timeline, 0.5)[0].getpixel((16, 16)) for _ in range(2))
        self.assertEqual(first, second)
        self.assertAlmostEqual(first[0], 127, delta=2)

    def test_a_helper_of_our_own_group_is_stopped_alone(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        frame_qa._terminate_process(child)       # with the whole group, this test would end here too
        self.assertEqual(child.returncode, -signal.SIGTERM)


class FrameAccuracyTests(unittest.TestCase):
    def test_adjustment_layer_range_visibility_and_before_view(self):
        with tempfile.TemporaryDirectory() as tmp:
            image = os.path.join(tmp, "red.png")
            Image.new("RGBA", (32, 32), (160, 40, 40, 255)).save(image)
            picture = {"id": "picture", "material_id": "video", "clip": {},
                       "source_timerange": {"start": 0, "duration": 4000000},
                       "target_timerange": {"start": 0, "duration": 4000000}}
            layer = {"id": "layer", "material_id": "adjust", "enable_adjust": True,
                     "target_timerange": {"start": 1000000, "duration": 2000000},
                     "extra_material_refs": ["desaturate"]}
            doc = {"canvas_config": {"width": 32, "height": 32}, "tracks": [
                {"type": "video", "segments": [picture]}, {"type": "adjust", "segments": [layer]}],
                "materials": {"videos": [{"id": "video", "path": image, "type": "photo"}],
                              "placeholders": [{"id": "adjust", "type": "adjust"}],
                              "effects": [{"id": "desaturate", "type": "saturation", "value": -1}]}}
            def pixel(at, **kwargs):
                return frame_qa.render(tmp, doc, at, **kwargs)[0].getpixel((16, 16))
            self.assertEqual(pixel(0), pixel(3))
            gray = pixel(2)
            self.assertEqual(gray[0], gray[1])
            self.assertNotEqual(gray, pixel(2, no_grade=True))
            layer["visible"] = False
            self.assertEqual(pixel(2), pixel(0))

    def test_rectangle_mask_hides_surrounding_content(self):
        canvas = Image.new("RGBA", (100, 100), "black")
        frame_qa.place(canvas, Image.new("RGBA", (100, 100), "white"), {}, 100, 100,
                       mask=("rectangle", {"width": .4, "height": .2, "centerX": .2, "centerY": .4}))
        self.assertEqual(canvas.getpixel((60, 30)), (255, 255, 255, 255))
        for point in [(39, 30), (81, 30), (60, 19), (60, 41)]:
            self.assertEqual(canvas.getpixel(point), (0, 0, 0, 255))

    def test_captions_are_drawn_in_their_place_and_size_with_joined_letters(self):
        text = {"id": "T", "font_path": str(ROOT / "tools/caption_engine/fonts/Changa-ExtraBold.ttf"), "font_size": 28,
                "content": json.dumps({"text": "التطبيق"})}
        word = {"material_id": "T", "target_timerange": {"start": 1_000_000, "duration": 500_000}, "clip": {"transform": {"x": 0, "y": 0.34}}}
        doc = {"canvas_config": {"width": 540, "height": 960}, "materials": {"texts": [text]}, "tracks": [{"type": "text", "segments": [word]}]}
        with tempfile.TemporaryDirectory() as tmp:
            file = os.path.join(tmp, "frame.png")
            Image.new("RGB", (540, 960), (0, 90, 0)).save(file)
            before = Path(file).read_bytes()
            self.assertEqual(frame_qa.draw_captions(tmp, doc, 0.999, file), [])
            run = frame_qa._run_command

            def without_the_filter(args, **options):        # the real ffmpeg, asked for a filter that it does not have
                return run([re.sub("^ass=", "no_ass=", arg) for arg in args], **options)

            with patch.object(frame_qa, "_run_command", without_the_filter), self.assertRaisesRegex(SystemExit, "libass.*ffmpeg-full"):
                frame_qa.draw_captions(tmp, doc, 1.0, file)
            self.assertEqual(Path(file).read_bytes(), before)
            self.assertEqual(frame_qa.draw_captions(tmp, doc, 1.0, file), ["التطبيق"])
            with Image.open(file) as drawn:
                self.assertEqual(drawn.size, (540, 960))
                rows, columns = np.nonzero(np.asarray(drawn.convert("RGB")).min(axis=2) > 200)
        # Half a canvas: the word is 94 px high with its edge on the full one, and the seam's line stands at y 634.
        self.assertTrue(30 <= np.ptp(rows) <= 50, np.ptp(rows))
        self.assertAlmostEqual((rows.min() + rows.max()) / 2, 317, delta=15)
        self.assertAlmostEqual((columns.min() + columns.max()) / 2, 270, delta=4)
        self.assertLess(np.ptp(columns), 180, "258 when the Arabic letters stand alone")

    def test_captions_with_two_scripts_hidden_text_and_text_that_cannot_be_read(self):
        def draw(text, clip=None, font="tools/caption_engine/fonts/Changa-ExtraBold.ttf", content=None, **segment):
            word = {"material_id": "T", "target_timerange": {"start": 0, "duration": 1_000_000}, "clip": clip or {}, **segment}
            doc = {"canvas_config": {"width": 540, "height": 960}, "tracks": [{"type": "text", "segments": [word]}],
                   "materials": {"texts": [{"id": "T", "font_path": str(ROOT / font), "content": content or json.dumps({"text": text})}]}}
            with tempfile.TemporaryDirectory() as tmp:
                file = os.path.join(tmp, "frame.png")
                Image.new("RGB", (540, 960)).save(file)
                words = frame_qa.draw_captions(tmp, doc, 0.5, file)
                with Image.open(file) as drawn:
                    return words, np.asarray(drawn.convert("L")) > 128

        # Capitals are higher than these Arabic letters. The sentence begins at the right, so the Latin word stands left.
        for text, why in (("مع MMM", "begins at the right"), ("MMM مع", "begins at the left")):
            words, ink = draw(text)
            self.assertEqual(words, [text])
            columns = np.nonzero(ink.any(axis=0))[0]
            left, right = (ink[:, part].any(axis=1).argmax() for part in np.array_split(columns, 3)[::2])
            self.assertLess(left + 5, right, why)

        plain = draw("Hello you")[1]
        self.assertTrue(np.array_equal(draw("Hello {you}")[1], plain), "braces and a backslash are orders for ffmpeg, not letters")
        self.assertTrue(np.array_equal(draw("Hello\\ you")[1], plain))
        self.assertGreater(np.ptp(np.nonzero(draw("Hello\nyou")[1])[0]), 1.5 * np.ptp(np.nonzero(plain)[0]), "two lines")
        for hidden in ({"visible": False}, {"clip": {"alpha": 0}}):
            words, ink = draw("Hello", **hidden)
            self.assertEqual((words, ink.any()), ([], False), hidden)
        self.assertTrue(np.array_equal(draw("Hello", font="package.json")[1], draw("Hello", font="no-such-font.ttf")[1]), "a file that is no font")
        for odd in ("<font>Hello</font>", "[]"):
            with self.assertRaisesRegex(SystemExit, "the text from 0 s on is saved in a form that this tool does not read"):
                draw("", content=odd)

    def setUp(self):
        frame_qa._cache_reset()

    def tearDown(self):
        frame_qa._cache_reset()

    def test_nonfinite_frame_timestamp_is_rejected_before_decoding(self):
        for timestamp in (float("nan"), float("inf"), -float("inf")):
            with self.subTest(timestamp=timestamp), self.assertRaisesRegex(frame_qa.FrameExtractionError, "finite"):
                frame_qa.extract_frame("unused.mp4", timestamp)

    def test_a_picture_is_kept_once_and_only_inside_the_budget(self):
        sample = frame_qa.FrameSample(Image.new("RGBA", (4, 4)), 0, 0)
        self.addCleanup(frame_qa._cache_reset)
        for budget, kept in ((64, 1), (32, 0)):
            frame_qa._cache_reset()
            with patch.object(frame_qa, "extract_frame", return_value=sample), patch.object(frame_qa, "_CACHE_BUDGET", budget):
                self.assertIs(frame_qa.grab("take.mp4", 0), sample)
            self.assertEqual(len(frame_qa._CACHE), kept)

    def test_atomic_preview_copy_does_not_follow_a_preplanted_temporary_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, destination, victim = (root / name for name in ("source", "destination", "victim"))
            source.write_bytes(b"preview")
            victim.write_bytes(b"keep this")
            planted = Path(f"{destination}.tmp-{os.getpid()}")
            planted.symlink_to(victim)
            frame_qa._atomic_copy(source, destination)
            self.assertEqual(destination.read_bytes(), b"preview")
            self.assertEqual(victim.read_bytes(), b"keep this")
            self.assertTrue(planted.is_symlink())

    def test_a_preview_prints_a_line_for_each_tenth_of_the_way_and_not_for_each_frame(self):
        out = io.StringIO()
        started = frame_qa.time.monotonic()
        with contextlib.redirect_stdout(out):
            for frame in range(711):
                frame_qa._emit_preview_progress(None, frame, 710, started)
        lines = out.getvalue().splitlines()
        self.assertEqual([line.split("(")[1].split(")")[0] for line in lines], [f"{n}%" for n in range(0, 101, 10)])
        with contextlib.redirect_stdout(out), patch.object(frame_qa.time, "monotonic", return_value=started + 60):
            frame_qa._emit_preview_progress(None, 710, 710, started)
        self.assertEqual(len(out.getvalue().splitlines()), 12, "a slow render still says that it lives")

    def test_nonzero_start_long_gop_returns_relative_pts_and_expected_frame(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg and ffprobe are required for the real timestamp regression")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            colours = [(255, 0, 0)] * 4 + [(0, 255, 0)] * 4
            colours += [(0, 0, 255)] * 4 + [(255, 255, 0)] * 4
            for index, colour in enumerate(colours):
                Image.new("RGB", (64, 64), colour).save(root / f"frame {index:02d}.png")
            base = root / "base long-gop.mp4"
            offset = root / "shifted recording with spaces.mp4"
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-framerate", "4", "-i", str(root / "frame %02d.png"),
                "-c:v", "libx264", "-preset", "ultrafast", "-g", "16",
                "-keyint_min", "16", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
                "-video_track_timescale", "1000", str(base),
            ], check=True)
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-itsoffset", "10",
                "-i", str(base), "-map", "0:v:0", "-c", "copy", "-copyts", str(offset),
            ], check=True)
            probe = subprocess.run([
                "ffprobe", "-v", "error", "-show_entries", "format=start_time",
                "-of", "default=nw=1:nk=1", str(offset),
            ], check=True, capture_output=True, text=True)
            self.assertAlmostEqual(float(probe.stdout.strip()), 10.0, places=3)

            sample = frame_qa.extract_frame(str(offset), 2.25)
            slow, given = frame_qa._extract_path(str(offset), 2.25, accurate=True)

        self.assertAlmostEqual(sample.start, 2.25, places=3)
        self.assertAlmostEqual(given, 2.25, places=3)
        self.assertEqual(slow.getpixel((32, 32)), sample.image.getpixel((32, 32)))
        red, green, blue, _alpha = sample.image.getpixel((32, 32))
        self.assertGreater(blue, 150, (red, green, blue))
        self.assertGreater(blue, red * 2, (red, green, blue))
        self.assertGreater(blue, green * 2, (red, green, blue))


class PreviewAndSamplingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        project = Path(self.temp.name)
        (project / ".capcutctl").mkdir()
        (project / ".capcutctl" / "created.json").write_text(json.dumps({
            "contentEnd": 8_000_000,
            "preserved": {"start": 20_000_000, "end": 50_000_000},
        }))
        self.project = project
        self.tl = {
            "duration": 50_000_000,
            "fps": 30,
            "tracks": [
                {"type": "video", "flag": 0, "segments": []},
                {"type": "video", "name": "broll", "flag": 2, "segments": [
                    segment("b0", 0, 2, desc="broll: intro"),
                    segment("b1", 4, 2, desc="broll: files"),
                    segment("park-b", 20, 2, desc="template parts bin"),
                ]},
                {"type": "video", "name": "content", "flag": 2, "segments": [
                    segment("s0", 0, 4),
                    segment("s1", 4, 4),
                    segment("park-s", 20, 30, desc="template endcard"),
                ]},
                {"type": "video", "name": "layout", "flag": 2, "segments": [
                    segment("plate", 0, 8, material="PLATE", desc="layout:seam-bar"),
                ]},
            ],
            "materials": {
                "videos": [
                    {"id": "VIDEO", "path": "screen.mp4"},
                    {"id": "PLATE", "path": "seam.png"},
                ],
            },
        }
        (project / "screen.mp4").write_bytes(b"fixture")
        Image.new("RGB", (8, 8), "gray").save(project / "seam.png")
        self.tl["materials"]["videos"][0]["path"] = str(project / "screen.mp4")
        self.tl["materials"]["videos"][1]["path"] = str(project / "seam.png")

    def tearDown(self):
        self.temp.cleanup()

    def test_default_preview_range_stops_before_parked_parts_bin(self):
        self.assertEqual(
            frame_qa.content_edit_range(str(self.project), self.tl), (0.0, 8.0)
        )
        self.assertEqual(
            frame_qa.resolve_preview_range(str(self.project), self.tl), (0.0, 8.0)
        )
        self.assertEqual(
            frame_qa.resolve_preview_range(str(self.project), self.tl, 21, 24), (21.0, 24.0)
        )

    def _created(self, **fields):
        (self.project / ".capcutctl" / "created.json").write_text(json.dumps(fields))

    def _content(self, end, extra=()):
        tl = json.loads(json.dumps(self.tl))
        tl["tracks"] = [{"type": "video", "flag": 0, "segments": []},
                        {"type": "video", "name": "content", "flag": 2, "segments": [
                            segment("s0", 0, end), *extra]}]
        tl["duration"] = 100_000_000
        return tl

    def test_stale_short_content_end_never_cuts_the_ending(self):
        self._created(contentEnd=54_533_000, preserved={"start": 80_000_000, "end": 90_000_000})
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop(frame_qa.CONTENT_RANGE_ENV, None)
            self.assertEqual(frame_qa.content_edit_range(str(self.project), self._content(56.9)), (0.0, 56.9))

    def test_stale_long_content_end_never_renders_dead_parked_time(self):
        self._created(contentEnd=78_100_000, preserved={"start": 80_000_000, "end": 90_000_000})
        tl = self._content(45, extra=[segment("park", 80, 10, desc="template parts bin")])
        os.environ.pop(frame_qa.CONTENT_RANGE_ENV, None)
        self.assertEqual(frame_qa.content_edit_range(str(self.project), tl), (0.0, 45.0))

    def test_recorded_content_end_is_kept_when_it_agrees_with_the_scan(self):
        self._created(contentEnd=44_980_000, preserved={"start": 80_000_000, "end": 90_000_000})
        os.environ.pop(frame_qa.CONTENT_RANGE_ENV, None)
        self.assertEqual(frame_qa.content_edit_range(str(self.project), self._content(45)), (0.0, 44.98))

    def test_node_content_range_env_wins_and_is_clamped(self):
        self._created(contentEnd=78_100_000, preserved={"start": 80_000_000, "end": 90_000_000})
        tl = self._content(45)
        with patch.dict(os.environ, {frame_qa.CONTENT_RANGE_ENV: "0,47250000"}):
            self.assertEqual(frame_qa.content_edit_range(str(self.project), tl), (0.0, 47.25))
        with patch.dict(os.environ, {frame_qa.CONTENT_RANGE_ENV: "1000000,95000000"}):
            self.assertEqual(frame_qa.content_edit_range(str(self.project), tl), (1.0, 80.0))
        with patch.dict(os.environ, {frame_qa.CONTENT_RANGE_ENV: "garbage"}):
            self.assertEqual(frame_qa.content_edit_range(str(self.project), tl), (0.0, 45.0))

    def test_legacy_preview_range_uses_maximum_eligible_segment_end(self):
        legacy = json.loads(json.dumps(self.tl))
        legacy["tracks"][2]["segments"].append(segment("late-scene", 9, 3))
        (self.project / ".capcutctl" / "created.json").write_text(json.dumps({
            "preserved": {"start": 20_000_000, "end": 50_000_000},
        }))
        self.assertEqual(
            frame_qa.content_edit_range(str(self.project), legacy), (0.0, 12.0)
        )

    def test_legacy_preview_range_clamps_to_parked_start_and_draft_end(self):
        legacy = json.loads(json.dumps(self.tl))
        legacy["tracks"][2]["segments"].append(segment("long-tail", 18, 10))
        (self.project / ".capcutctl" / "created.json").write_text(json.dumps({
            "preserved": {"start": 20_000_000, "end": 50_000_000},
        }))
        self.assertEqual(
            frame_qa.content_edit_range(str(self.project), legacy), (0.0, 20.0)
        )
        legacy["duration"] = 19_000_000
        self.assertEqual(
            frame_qa.content_edit_range(str(self.project), legacy), (0.0, 19.0)
        )

    def test_semantic_samples_merge_times_and_exclude_parked_clips(self):
        samples = frame_qa.qa_sample_times(
            self.tl,
            str(self.project),
            times="6,0,4,6",
            at_cuts=True,
            at_scenes=True,
            at_broll=True,
        )
        self.assertEqual(samples, [0.0, 1.0, 2.0, 3.966667, 4.0, 4.033333, 5.0, 6.0])
        self.assertEqual(frame_qa.merge_sample_times([4, 1, 4.0000001, 2]), [1.0, 2.0, 4.0])

    def test_preview_estimate_describes_bounded_proxy_work(self):
        estimate = frame_qa.preview_estimate(str(self.project), self.tl, fps=2)
        self.assertEqual(estimate["resolution"], {"width": 360, "height": 640})
        self.assertEqual(estimate["frames"], 16)
        self.assertIn("no per-frame PNGs", estimate["temporary"])

    def test_preview_rejects_targeted_selectors_instead_of_ignoring_them(self):
        output = io.StringIO()
        with patch.object(sys, "argv", [
                "frame_qa.py", "--project", str(self.project), "--preview", "preview.mp4",
                "--at-cuts", "--sheet", "--captions",
        ]), contextlib.redirect_stderr(output):
            with self.assertRaises(SystemExit) as caught:
                frame_qa.main()
        self.assertEqual(caught.exception.code, 2)
        self.assertIn("--preview cannot be combined with --at-cuts, --sheet, --captions;", output.getvalue())
        self.assertIn("separate targeted QA and preview commands", output.getvalue())

    def test_a_shortened_option_and_captions_without_a_frame_are_refused(self):
        for arguments, message in (
                (["--proj", str(self.project), "--times", "1"], "unrecognized arguments: --proj"),
                (["--project", str(self.project), "--times", "1", "--rects-only", "--captions"], "--captions draws on the written frame"),
        ):
            output = io.StringIO()
            with patch.object(sys, "argv", ["frame_qa.py", *arguments]), contextlib.redirect_stderr(output), \
                    self.assertRaises(SystemExit) as caught:
                frame_qa.main()
            self.assertEqual(caught.exception.code, 2)
            self.assertIn(message, output.getvalue())

    def test_preview_cache_reuses_the_full_fingerprint(self):
        calls = []

        class NoBatchFrames:
            alone = 0

        def fake_encoder(_project, _tl, _times, output, *_args, **_kwargs):
            calls.append(output)
            Path(output).write_bytes(b"proxy")

        output_a = self.project / "a.mp4"
        output_b = self.project / "b.mp4"
        with patch.object(frame_qa, "_PreviewFrameProvider", return_value=NoBatchFrames()), \
                patch.object(frame_qa, "_timeline_audio", return_value=None), \
                patch.object(frame_qa, "_encode_compositor_stream", side_effect=fake_encoder):
            frame_qa.write_preview(
                str(self.project), self.tl, str(output_a), fps=2, cache=True, announce=False
            )
            frame_qa.write_preview(
                str(self.project), self.tl, str(output_b), fps=2, cache=True, announce=False
            )
        self.assertEqual(len(calls), 1)
        self.assertEqual(output_b.read_bytes(), b"proxy")

    def test_cancelled_preview_removes_its_workspace_and_encoder(self):
        class Child:
            pid = 2**31 - 1

            def __init__(self):
                self.stdin = io.BytesIO()
                self.terminated = False

            def poll(self):
                return None

            def send_signal(self, _signum):
                self.terminated = True

            def wait(self, timeout=None):
                return -2

        child = Child()
        workspace = self.project / "preview-work"
        workspace.mkdir()

        class NoBatchFrames:
            alone = 0

            def at(self, _t):
                return self

        with patch.object(frame_qa.os, "getpgid", return_value=1), \
                patch.object(frame_qa, "_PreviewFrameProvider", return_value=NoBatchFrames()), \
                patch.object(frame_qa, "_timeline_audio", return_value=None), \
                patch.object(frame_qa, "_start_process", return_value=child), \
                patch.object(frame_qa, "render", side_effect=frame_qa.PreviewCancelled("stop")), \
                patch.object(frame_qa.tempfile, "mkdtemp", return_value=str(workspace)):
            with self.assertRaises(frame_qa.PreviewCancelled):
                frame_qa.write_preview(
                    str(self.project), self.tl, str(self.project / "cancelled.mp4"),
                    fps=2, cache=False, announce=False,
                )
        self.assertTrue(child.terminated)
        self.assertFalse(workspace.exists())

    def test_at_broll_includes_screen_recording_but_excludes_generated_helpers(self):
        timeline = json.loads(json.dumps(self.tl))
        timeline["tracks"].append({
            "type": "video", "name": "generated-screen", "flag": 2, "segments": [
                segment("recording", 1, 1, desc="layout:screen-recording"),
                segment("frame", 2, 1, material="PLATE", desc="layout:screen-frame"),
                segment("pip", 3, 1, material="PLATE", desc="layout:screen-pip"),
                segment("blur", 4, 1, material="PLATE", desc="layout:screen-blur"),
                segment("ring", 5, 1, material="PLATE", desc="layout:screen-pip-ring"),
            ],
        })
        samples = frame_qa.qa_sample_times(
            timeline, str(self.project), at_broll=True
        )
        self.assertIn(1.5, samples)
        self.assertNotIn(2.5, samples)
        self.assertNotIn(3.5, samples)
        self.assertNotIn(4.5, samples)
        self.assertNotIn(5.5, samples)

    def test_missing_material_id_is_fatal_for_render_with_segment_details(self):
        broken = json.loads(json.dumps(self.tl))
        broken["tracks"][1]["segments"][0]["material_id"] = "MISSING-MATERIAL"
        with self.assertRaises(frame_qa.FrameExtractionError) as caught:
            frame_qa.render(str(self.project), broken, 0)
        message = str(caught.exception)
        self.assertIn("segment b0", message)
        self.assertIn("MISSING-MATERIAL", message)

    def test_missing_media_path_is_fatal_for_preview_and_has_path_details(self):
        broken = json.loads(json.dumps(self.tl))
        broken["materials"]["videos"][0]["path"] = str(self.project / "missing clip.mp4")
        output = self.project / "should-not-exist.mp4"
        with self.assertRaises(frame_qa.FrameExtractionError) as caught:
            frame_qa.write_preview(
                str(self.project), broken, str(output), fps=2, start=0, end=1
            )
        message = str(caught.exception)
        self.assertIn("segment b0", message)
        self.assertIn("missing clip.mp4", message)
        self.assertFalse(output.exists())

    def test_allow_missing_is_an_explicit_degraded_render(self):
        broken = json.loads(json.dumps(self.tl))
        broken["materials"]["videos"][0]["path"] = str(self.project / "missing clip.mp4")
        _image, rows, _width, _height = frame_qa.render(
            str(self.project), broken, 0, allow_missing=True
        )
        self.assertTrue(any(row[2].startswith("MISSING:") for row in rows))

    def test_write_preview_uses_explicit_relative_range_for_frames_and_audio(self):
        rendered = []
        audio_ranges = []

        def fake_render(_project, _tl, time, _z, output_size, **_rest):
            rendered.append(time)
            return Image.new("RGBA", output_size), [], *output_size

        def fake_audio(_project, _tl, _tmp, duration, range_start):
            audio_ranges.append((duration, range_start))
            return None

        with patch.object(frame_qa, "render", side_effect=fake_render), \
                patch.object(frame_qa, "_timeline_audio", side_effect=fake_audio), \
                patch.object(frame_qa.subprocess, "run", return_value=SimpleNamespace()):
            output = frame_qa.write_preview(
                str(self.project), self.tl, str(self.project / "preview.mp4"),
                fps=2, start=4, end=6,
            )

        self.assertEqual(output, str(self.project / "preview.mp4"))
        self.assertTrue(rendered)
        self.assertGreaterEqual(min(rendered), 4.0)
        self.assertLess(max(rendered), 6.0)
        self.assertEqual(audio_ranges, [(2.0, 4.0)])

    def test_write_preview_defaults_to_content_end_not_draft_tail(self):
        rendered = []

        def fake_render(_project, _tl, time, _z, output_size, **_rest):
            rendered.append(time)
            return Image.new("RGBA", output_size), [], *output_size

        with patch.object(frame_qa, "render", side_effect=fake_render), \
                patch.object(frame_qa, "_timeline_audio", return_value=None), \
                patch.object(frame_qa.subprocess, "run", return_value=SimpleNamespace()):
            frame_qa.write_preview(
                str(self.project), self.tl, str(self.project / "default-preview.mp4"), fps=2
            )

        self.assertTrue(rendered)
        self.assertGreaterEqual(min(rendered), 0.0)
        self.assertLess(max(rendered), 8.0)

    def test_preview_cli_accepts_bounds_and_prints_the_rendered_range(self):
        output = io.StringIO()
        with patch.object(sys, "argv", [
                "frame_qa.py", "--project", str(self.project), "--preview",
                str(self.project / "preview.mp4"), "--from", "2", "--to", "5",
        ]), patch.object(frame_qa, "load_project", return_value=(
                str(self.project), self.tl, str(self.project / "draft_info.json")
        )), patch.object(frame_qa, "write_preview", return_value=str(self.project / "preview.mp4")), \
                contextlib.redirect_stdout(output):
            frame_qa.main()

        self.assertIn("rendered range: 2.000s -> 5.000s", output.getvalue())


class RealFfmpegPreviewTests(unittest.TestCase):
    def test_simple_preview_respects_speed_and_normalises_mixed_source_dimensions(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg and ffprobe are required for the real preview regression")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, size in (("first", "32x32"), ("second", "64x64")):
                subprocess.run([
                    "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"color=c=red:s={size}:r=8:d=1", "-f", "lavfi", "-i",
                    f"color=c=blue:s={size}:r=8:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(root / f"{name}.mp4"),
                ], check=True)
            timeline = {
                "duration": 2_000_000, "canvas_config": {"width": 32, "height": 32},
                "tracks": [{"type": "video", "name": "content", "segments": [
                    {**segment("first", 0, 1, "first"),
                     "source_timerange": {"start": 0, "duration": 2_000_000}},
                    {**segment("second", 1, 1, "second"),
                     "source_timerange": {"start": 0, "duration": 2_000_000}},
                ]}],
                "materials": {"videos": [{"id": name, "path": str(root / f"{name}.mp4")}
                                          for name in ("first", "second")]},
            }
            output = root / "preview.mp4"
            frame_qa.write_preview(str(root), timeline, str(output), fps=4, resolution="32x32",
                                   cache=False, announce=False)
            raw = subprocess.run([
                "ffmpeg", "-v", "error", "-i", str(output), "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
            ], check=True, capture_output=True).stdout
            frames = np.frombuffer(raw, dtype=np.uint8).reshape((-1, 32, 32, 3))
            self.assertEqual(len(frames), 8)
            # Both 2x clips cross from red to blue halfway through their one-second slot.
            for index in (1, 5):
                self.assertGreater(int(frames[index, 16, 16, 0]), 200)
            for index in (3, 7):
                self.assertGreater(int(frames[index, 16, 16, 2]), 200)

    def test_native_audio_fades_survive_speed_range_trims_and_stereo_mixing(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg and ffprobe are required for the audio regression")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "stereo.mov"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                "color=c=red:s=32x32:r=8:d=6", "-f", "lavfi", "-i",
                "aevalsrc=0.25*sin(2*PI*440*t)|0.1*sin(2*PI*880*t):s=44100:d=6",
                "-c:v", "libx264", "-c:a", "pcm_s16le", str(media),
            ], check=True)
            clip = {
                **segment("voice", 1, 2), "volume": 0.5,
                "source_timerange": {"start": 500_000, "duration": 4_000_000},
                "extra_material_refs": ["FADE"],
            }
            timeline = {
                "duration": 3_000_000, "canvas_config": {"width": 32, "height": 32},
                "tracks": [{"type": "video", "flag": 2, "segments": [clip]}],
                "materials": {
                    "videos": [{"id": "VIDEO", "path": str(media)}],
                    "audio_fades": [{"id": "FADE", "type": "audio_fade",
                                     "fade_in_duration": 500_000, "fade_out_duration": 500_000}],
                },
            }
            for lane in ("voice", "sound"):
                if lane == "sound":
                    # Exercise the music/SFX lane as well as the principal-video path.
                    timeline["tracks"].append({"type": "audio", "segments": [dict(clip)]})
                    clip["volume"] = 0
                for start, end in ((1, 3), (1.25, 2.75), (1.75, 2.25)):
                    with self.subTest(lane=lane, start=start, end=end):
                        output = root / "preview.mp4"
                        frame_qa.write_preview(
                            str(root), timeline, str(output), fps=8, start=start, end=end,
                            resolution="32x32", cache=False, announce=False,
                        )
                        raw = subprocess.run([
                            "ffmpeg", "-v", "error", "-i", str(output), "-map", "0:a:0",
                            "-ac", "2", "-ar", "44100", "-f", "f32le", "-",
                        ], check=True, capture_output=True).stdout
                        samples = np.frombuffer(raw, dtype=np.float32).reshape((-1, 2))
                        # Each window's expected gain comes from ORIGINAL clip time;
                        # a preview crop must neither restart a fade nor invent a new one.
                        for at in (0.125, (end - start) / 2, end - start - 0.125):
                            window = samples[round((at - .025) * 44100):round((at + .025) * 44100)]
                            local = start - 1 + at
                            gain = min(1, local / .5, (2 - local) / .5)
                            rms = np.sqrt(np.mean(window ** 2, axis=0))
                            expected = np.array([.25, .1]) * .5 * gain / np.sqrt(2)
                            np.testing.assert_allclose(rms, expected, rtol=.12, atol=.002)

    def test_video_only_preview_does_not_overrun_requested_range(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg and ffprobe are required for the real preview regression")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "still frame with spaces.png"
            Image.new("RGB", (32, 32), (30, 80, 180)).save(media)
            timeline = {
                "duration": 2_000_000,
                "canvas_config": {"width": 32, "height": 32},
                "tracks": [{
                    "type": "video", "name": "content", "flag": 2, "segments": [{
                        "id": "content", "material_id": "STILL", "volume": 0,
                        "target_timerange": {"start": 0, "duration": 2_000_000},
                        "source_timerange": {"start": 0, "duration": 2_000_000},
                    }],
                }],
                "materials": {"videos": [{"id": "STILL", "path": str(media)}]},
            }
            output = root / "preview with spaces.mp4"
            requested = 1.01
            frame_qa.write_preview(
                str(root), timeline, str(output), fps=6, start=0, end=requested
            )
            probe = subprocess.run([
                "ffprobe", "-v", "error", "-show_entries",
                "format=duration:stream=nb_frames", "-of", "default=nw=1", str(output),
            ], check=True, capture_output=True, text=True)
            values = dict(line.split("=", 1) for line in probe.stdout.splitlines() if "=" in line)

        self.assertLessEqual(float(values["duration"]), requested + 1e-3)
        self.assertAlmostEqual(float(values["duration"]), 1.0, places=2)
        self.assertEqual(int(values["nb_frames"]), 6)

    def test_the_preview_of_a_plain_cut_keeps_its_sound_its_length_and_its_pictures(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg and ffprobe are required for the real preview regression")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "talking head.mp4"
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "color=c=red:s=32x32:r=8:d=2",
                "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
                "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-shortest", str(media),
            ], check=True)
            timeline = {
                "duration": 2_000_000,
                "canvas_config": {"width": 32, "height": 32},
                "tracks": [{
                    "type": "video", "name": "content", "flag": 2, "segments": [{
                        "id": "content", "material_id": "VIDEO", "volume": 1,
                        "target_timerange": {"start": 0, "duration": 2_000_000},
                        "source_timerange": {"start": 0, "duration": 2_000_000},
                    }],
                }],
                "materials": {"videos": [{"id": "VIDEO", "path": str(media)}]},
            }
            output = root / "preview.mp4"
            frame_qa.write_preview(
                str(root), timeline, str(output), fps=4, resolution="32x32", cache=False,
                announce=False,
            )
            probe = subprocess.run([
                "ffprobe", "-v", "error", "-show_entries",
                "stream=codec_type,width,height,r_frame_rate,nb_frames,duration",
                "-of", "json", str(output),
            ], check=True, capture_output=True, text=True)
            streams = json.loads(probe.stdout)["streams"]
            video = next(stream for stream in streams if stream["codec_type"] == "video")
            audio = next(stream for stream in streams if stream["codec_type"] == "audio")
            first_frame = subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(output),
                "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
            ], check=True, capture_output=True).stdout

        self.assertEqual((int(video["width"]), int(video["height"])), (32, 32))
        self.assertEqual(video["r_frame_rate"], "4/1")
        self.assertEqual(int(video["nb_frames"]), 8)
        self.assertAlmostEqual(float(audio["duration"]), 2.0, places=2)
        self.assertGreater(first_frame[0], first_frame[1] * 2)
        self.assertGreater(first_frame[0], first_frame[2] * 2)

    @contextlib.contextmanager
    def encoder(self, code, seconds=20):
        """A stand-in for ffmpeg. It is killed after this time: a fault fails the test and does not hang it."""
        start, children = frame_qa._start_process, []

        def child(_command, **kwargs):
            children.append(start([sys.executable, "-c", code], **kwargs))
            limit = threading.Timer(seconds, children[-1].kill)
            limit.start()
            self.addCleanup(limit.cancel)
            return children[-1]
        # Inside a preview the child has a process group of its own. Without that a stop would end this test too.
        with patch.object(frame_qa, "_start_process", side_effect=child), frame_qa._PreviewRuntime():
            yield children

    def encode_sixty_frames(self, callback=None):
        class Provider:
            alone, slow_files = 0, set()

            def at(self, _t):
                return self

        with patch.object(frame_qa, "render", return_value=(Image.new("RGB", (64, 64)), [], 64, 64)):
            frame_qa._encode_compositor_stream("", {}, [i / 30 for i in range(60)], "out.mp4", 30, "track", (64, 64), Provider(),
                                               False, False, None, 2.0, 0.0, callback)

    def test_a_failed_encoder_says_what_ffmpeg_said_and_never_waits_for_a_full_pipe(self):
        talk = "import sys; sys.stderr.write('x' * 65536 + '\\n'); sys.stdin.buffer.read({0}); sys.stderr.write('No space left on device\\n'); sys.exit(28)"
        for take in (-1, 10):                    # it reads every frame and fails, or it goes away in the middle
            with self.assertRaises(frame_qa.FrameExtractionError) as failed, self.encoder(talk.format(take)):
                self.encode_sixty_frames()
            self.assertRegex(str(failed.exception), r"^preview: ffmpeg failed \(exit 28\): x+ \| No space left on device$")

    def test_the_first_reading_of_the_files_is_not_the_speed_of_the_pictures(self):
        class Provider:
            alone, slow_files, read = 0, set(), False

            def at(self, _t):
                if not self.read:
                    self.read = time.sleep(0.5) or True
                return self

        with patch.object(frame_qa, "render", return_value=(Image.new("RGB", (64, 64)), [], 64, 64)), \
                patch.multiple(frame_qa, PREVIEW_BUDGET_GRACE_S=0.4, PREVIEW_BUDGET_MIN_DONE=0.01), \
                self.encoder("import sys; sys.stdin.buffer.read()"):
            frame_qa._ACTIVE_PREVIEW.budget_s = 6
            frame_qa._encode_compositor_stream("", {}, [i / 30 for i in range(60)], "out.mp4", 30, "track", (64, 64), Provider(),
                                               False, False, None, 2.0, time.monotonic(), lambda *_: None)

    def test_a_preview_ends_when_the_reader_of_its_progress_goes_away(self):
        def closed_pipe(completed, *_rest):
            if completed == 2:
                raise BrokenPipeError("the reader is gone")

        with self.encoder("import sys; sys.stdin.buffer.read()") as children:
            with self.assertRaisesRegex(BrokenPipeError, "the reader is gone"):
                self.encode_sixty_frames(closed_pipe)
            self.assertEqual([child.poll() for child in children], [-signal.SIGTERM])

    def test_the_slow_path_is_counted_in_frames_and_names_the_file(self):
        class Provider:
            alone, slow_files = 0, {"clip.mov"}

            def at(self, _t):
                return self

        provider = Provider()

        def render(*_args, **_kwargs):
            provider.alone += 2                  # two layers of one frame
            return Image.new("RGB", (32, 32)), [], 32, 32

        with tempfile.TemporaryDirectory() as tmp, patch.object(frame_qa, "render", side_effect=render), \
                patch("sys.stdout", new_callable=io.StringIO) as said:
            frame_qa._encode_compositor_stream("", {}, [0, 0.25, 0.5], str(Path(tmp) / "out.mp4"), 4, "track", (32, 32), provider,
                                               False, False, None, 0.75, 0.0, None)
        self.assertEqual(said.getvalue().splitlines()[-1], "preview: 3 of 3 frames were slow to draw: clip.mov could not be read in one go")

    def test_compositor_preview_matches_native_compositor_at_sampled_timestamps(self):
        """The proxy may differ only by H.264 rounding: mean channel error <= 8/255."""
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg and ffprobe are required for the visual regression")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "base.mp4"
            overlay = root / "overlay.mp4"
            for output, colour in ((base, "red"), (overlay, "blue")):
                subprocess.run([
                    "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", f"color=c={colour}:s=32x32:r=8:d=1",
                    "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(output),
                ], check=True)
            timeline = {
                "duration": 1_000_000,
                "fps": 8,
                "canvas_config": {"width": 32, "height": 32},
                "tracks": [
                    {"type": "video", "name": "content", "flag": 2, "segments": [
                        {**segment("base", 0, 1, material="BASE"), "clip": {
                            "alpha": 1, "flip": {"horizontal": False, "vertical": False},
                            "rotation": 0, "scale": {"x": 1, "y": 1},
                            "transform": {"x": 0, "y": 0},
                        }},
                    ]},
                    {"type": "video", "name": "overlay", "flag": 2, "segments": [
                        {**segment("overlay", 0, 1, material="OVERLAY"), "clip": {
                            "alpha": 1, "flip": {"horizontal": False, "vertical": False},
                            "rotation": 0, "scale": {"x": 0.5, "y": 0.5},
                            "transform": {"x": 0.45, "y": 0.35},
                        }},
                    ]},
                ],
                "materials": {"videos": [
                    {"id": "BASE", "path": str(base)},
                    {"id": "OVERLAY", "path": str(overlay)},
                ]},
            }
            output = root / "compositor-preview.mp4"
            frame_qa.write_preview(
                str(root), timeline, str(output), fps=4, resolution="32x32", cache=False,
                announce=False,
            )
            actual = subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(output),
                "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
            ], check=True, capture_output=True).stdout
            expected = [np.asarray(frame_qa.render(str(root), timeline, t)[0].convert("RGB"))
                        for t in frame_qa.preview_times(1, 4)]
            actual = np.frombuffer(actual, dtype=np.uint8).reshape((-1, 32, 32, 3))

        self.assertEqual(len(actual), len(expected))
        for got, want in zip(actual, expected):
            mean_error = np.abs(got.astype(np.int16) - want.astype(np.int16)).mean()
            self.assertLessEqual(mean_error, 8, mean_error)

    def qa(self, root, timeline, *options):
        said = io.StringIO()
        with patch.object(sys, "argv", ["frame_qa.py", "--project", str(root), "--out", str(root / "qa"), *options]), \
                patch.object(frame_qa, "load_project", return_value=(str(root), timeline, "draft")), contextlib.redirect_stdout(said):
            frame_qa.main()
        return said.getvalue()

    def test_qa_writes_full_size_frames_of_both_sides_of_a_cut_with_guides_only_when_asked(self):
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg is required for targeted QA")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ffmpeg("-f", "lavfi", "-i", "color=c=red:s=64x32:r=8:d=1", "-f", "lavfi", "-i", "color=c=blue:s=64x32:r=8:d=1",
                   "-filter_complex", "concat=n=2", "-pix_fmt", "yuv420p", root / "face.mp4")
            timeline = {
                "duration": 2_000_000, "fps": 8,
                "canvas_config": {"width": 32, "height": 64},
                "tracks": [{"type": "video", "name": "content", "flag": 2, "segments": [
                    segment("left", 0, 1), {**segment("right", 1, 1), "source_timerange": {"start": 1_000_000, "duration": 1_000_000}},
                ]}],
                "materials": {"videos": [{"id": "VIDEO", "path": str(root / "face.mp4")}]},
            }
            with patch.object(frame_qa, "extract_frame", side_effect=AssertionError("qa reads the pictures of a file together")):
                said = self.qa(root, timeline, "--times", "0.99,1", "--sheet", "new/folder/sheet.png")
            self.assertEqual([line.split()[1] for line in said.splitlines() if line.startswith("===")], ["t=0.99", "t=1"])
            for name, channel in (("t0.99", 0), ("t1", 2)):
                with Image.open(root / "qa" / f"{name}.png") as image:
                    self.assertEqual(image.size, (32, 64))
                    self.assertLess(max(image.getpixel((16, 8))), 5)
                    self.assertGreater(image.getpixel((16, 32))[channel], 200, name)
            self.assertTrue((root / "qa" / "new" / "folder" / "sheet.png").is_file())
            with patch.object(frame_qa, "_decode_batch", side_effect=lambda path, seconds, size: {
                    (path, second): frame_qa.FrameSample(Image.new("RGBA", size), second, second + 1, wrong=True) for second in seconds}):
                self.assertIn("face.mp4: this is the picture of second 2.000, not of 1.000", self.qa(root, timeline, "--times", "1", "--guide", "32"))
            with Image.open(root / "qa" / "t1.png") as image:
                self.assertGreater(image.getpixel((16, 32))[0], 200)

    def test_contact_sheet_wraps_into_rows_or_keeps_one_row(self):
        with tempfile.TemporaryDirectory() as tmp:
            tiles = []
            for i in range(10):
                path = Path(tmp) / f"{i}.png"
                Image.new("RGB", (40, 80), (i * 20, 0, 0)).save(path)
                tiles.append((str(path), f"t={i}"))
            grid = frame_qa.contact_sheet(tiles, str(Path(tmp) / "grid.png"), tile_w=40, cols=4)
            row = frame_qa.contact_sheet(tiles, str(Path(tmp) / "row.png"), tile_w=40)
            with Image.open(grid) as image:
                self.assertEqual(image.size, (4 * (40 + 6) + 6, 3 * (22 + 6 + 80) + 6))
            with Image.open(row) as image:
                self.assertEqual(image.size, (10 * (40 + 6) + 6, 22 + 6 + 80 + 6))

    def test_exif_rotated_still_extracts_upright(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "phone.jpg"
            image = Image.new("RGB", (400, 300), (255, 255, 255))
            image.paste((255, 0, 0), (0, 0, 40, 40))       # mark the stored top-left
            exif = Image.Exif()
            exif[0x0112] = 6                                # rotate 90 clockwise to display
            image.save(path, exif=exif, quality=95)
            sample = frame_qa.extract_frame(path, 0.0)
            self.assertEqual(sample.image.size, (300, 400))
            r, g, b, _a = sample.image.getpixel((300 - 10, 10))
            self.assertGreater(r, 200)
            self.assertLess(g, 60)
            r, g, b, _a = sample.image.getpixel((10, 10))
            self.assertGreater(g, 200)


if __name__ == "__main__":
    unittest.main()

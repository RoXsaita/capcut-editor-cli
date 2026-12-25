#!/usr/bin/env python3
"""frame_qa.py — render CapCut timeline frames outside CapCut, for rendered-pixel QA.

Why this exists: capcutctl validates STRUCTURE (ids, refs, timing, mirrors, media).
It cannot see the PICTURE. Two real defects in one edit passed `doctor` clean:
a split that was 900/1020 instead of 960/960, and an indigo frame 47px off its card.
This script resolves every segment to its on-canvas rect so those show up as numbers
and as pixels.

CapCut geometry model (verified against a measured card layout to 1px):
    scale 1.0  == FIT the whole source inside the canvas (k0 = min(W/sw, H/sh))
    displayed  == (sw*k0*scale.x,  sh*k0*scale.y)
    centre     == (W/2 + tx*(W/2),  H/2 - ty*(H/2))      <- y is positive UP
Z-order: track order (see --z). `render_index` is preserved by CapCut but can
disagree with the visible result; normalise it if you rely on it.

Usage:
    capcutctl qa --project NAME --times 1.5,6,41.5 --out qa/
    capcutctl qa --project NAME --at-cuts --at-scenes --at-broll --out qa/
    capcutctl qa --project NAME --times 6 --rects-only
    capcutctl preview --project NAME --out preview.mp4 [--from 4 --to 20]
"""
import argparse
import contextlib
import copy
import hashlib
import json
import math
import os
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections import OrderedDict, deque
from contextlib import suppress
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps
from swift_helper import read_text

# ffmpeg exits 0 and writes NO file when a seek lands past the last frame, so a
# clamp 1ms off the end of a fully-consumed source yields a missing picture, not
# a picture. Back every end-of-media clamp off by about one frame instead.
_FRAME_EPS = 1.0 / 24
_DEFAULT_FRAME_PERIOD = 1.0 / 30.0
_SEEK_PREROLL = 2.0
_PREVIEW_COMPOSITOR_VERSION = "preview-v6"
_DEFAULT_PREVIEW_BOUNDS = (360, 640)
_PREVIEW_HWACCEL = None


class FrameExtractionError(SystemExit):
    """A frame could not be extracted with a trustworthy presentation timestamp."""


class PreviewCancelled(FrameExtractionError):
    """The user interrupted a preview and all of its children were stopped."""


class PreviewTooSlow(FrameExtractionError):
    """The preview would overrun its time budget, or stopped advancing; children were stopped."""


# A preview holds the shared heavy-render lock, so one that would take an hour blocks every
# other render for that hour. Judge it once it has run a minute and done 2%, or when no frame
# has advanced for three minutes.
PREVIEW_BUDGET_MIN = 15.0
PREVIEW_BUDGET_GRACE_S = 60.0
PREVIEW_BUDGET_MIN_DONE = 0.02
PREVIEW_STALL_S = 180.0
PREVIEW_SLOW_HINT = ("render a lighter proxy at the default --fps 6, a shorter --from/--to range, "
                     "or skip the preview with `capcutctl export --no-gate`; --max-minutes 0 turns this guard off")


@dataclass
class FrameSample:
    """One decoded frame and the timing evidence attached to it.

    ``requested_pts`` and ``delivered_pts`` are media timestamps, not timeline
    timestamps.  Keeping them together is important: a compositor can map a
    timeline time to the wrong source frame while still producing a perfectly
    valid PNG.
    """

    image: Image.Image
    requested_pts: float
    delivered_pts: float
    frame_period: float
    method: str
    reextracted: bool = False

    @property
    def drift(self):
        return abs(self.delivered_pts - self.requested_pts)

    @property
    def drift_over_one_frame(self):
        return self.drift > self.frame_period + 1e-6


class _PreviewRuntime:
    """Own preview children and the exact temporary workspace for cancellation cleanup."""

    def __init__(self, budget_s=None):
        self.children = set()
        self.cancelled = False
        self._previous_handlers = {}
        # budget_s None or 0 = no time budget and no stall guard.
        self.budget_s = budget_s or None
        self.frames_started = time.monotonic()
        self.last_advance = self.frames_started
        self.last_completed = 0

    def begin_frames(self):
        """Frame output starts now: the budget projects from here, and the stall clock resets."""
        self.frames_started = self.last_advance = time.monotonic()
        self.last_completed = 0

    def __enter__(self):
        global _ACTIVE_PREVIEW
        if _ACTIVE_PREVIEW is not None:
            raise RuntimeError("preview runtime cannot be nested")
        _ACTIVE_PREVIEW = self
        for signum in (signal.SIGINT, signal.SIGTERM):
            try:
                self._previous_handlers[signum] = signal.getsignal(signum)
                signal.signal(signum, self._handle_signal)
            except (ValueError, OSError):
                # Signal registration is only legal in the main thread. Tests and library
                # callers may render from a worker, where child tracking still works.
                continue
        return self

    def __exit__(self, exc_type, _exc, _tb):
        global _ACTIVE_PREVIEW
        if exc_type is not None or self.cancelled:
            self.terminate_children()
        for signum, handler in self._previous_handlers.items():
            try:
                signal.signal(signum, handler)
            except (ValueError, OSError):
                continue
        _ACTIVE_PREVIEW = None
        return False

    def _handle_signal(self, signum, _frame):
        self.cancelled = True
        self.terminate_children()

    def add(self, process):
        self.children.add(process)
        return process

    def discard(self, process):
        self.children.discard(process)

    def terminate_children(self):
        for process in tuple(self.children):
            _terminate_process(process)


_ACTIVE_PREVIEW = None


def _terminate_process(process):
    """Terminate a tracked ffmpeg process and its process group, when available."""
    if process is None:
        return
    try:
        if process.poll() is not None:
            return
    except (AttributeError, OSError):
        pass
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGTERM)
    except (AttributeError, OSError, ProcessLookupError):
        try:
            process.terminate()
        except (AttributeError, OSError):
            return
    try:
        process.wait(timeout=1)
    except (AttributeError, OSError, subprocess.TimeoutExpired):
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except (AttributeError, OSError, ProcessLookupError):
            with suppress(AttributeError, OSError):
                process.kill()


def _start_process(command, **kwargs):
    """Start a child, isolating it into a process group during preview work."""
    if _ACTIVE_PREVIEW is None:
        return subprocess.Popen(command, **kwargs)
    kwargs.setdefault("start_new_session", True)
    return _ACTIVE_PREVIEW.add(subprocess.Popen(command, **kwargs))


def _run_command(command, **kwargs):
    """`subprocess.run` outside previews; tracked Popen inside them."""
    if _ACTIVE_PREVIEW is None:
        return subprocess.run(command, **kwargs)
    check = kwargs.pop("check", False)
    capture_output = kwargs.pop("capture_output", False)
    text = kwargs.pop("text", False)
    if capture_output:
        kwargs.setdefault("stdout", subprocess.PIPE)
        kwargs.setdefault("stderr", subprocess.PIPE)
    process = _start_process(command, **kwargs)
    try:
        stdout, stderr = process.communicate()
    finally:
        _ACTIVE_PREVIEW.discard(process)
    if _ACTIVE_PREVIEW.cancelled:
        raise PreviewCancelled("preview cancelled")
    result = subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    if check and result.returncode:
        raise subprocess.CalledProcessError(
            result.returncode, command, output=stdout, stderr=stderr
        )
    if text:
        # Popen(text=True) is not used above because raw-video callers share this helper;
        # decode the captured streams only for the small ffprobe/error responses.
        for attr in ("stdout", "stderr"):
            value = getattr(result, attr)
            if isinstance(value, bytes):
                setattr(result, attr, value.decode(errors="replace"))
    return result


def _check_preview_cancelled():
    if _ACTIVE_PREVIEW is not None and _ACTIVE_PREVIEW.cancelled:
        raise PreviewCancelled("preview cancelled")


def _check_preview_budget(completed, total, started):
    """Raise PreviewTooSlow when the projected run overruns the budget or frames stop advancing."""
    runtime = _ACTIVE_PREVIEW
    if runtime is None or not runtime.budget_s or total <= 0:
        return
    now = time.monotonic()
    if completed > runtime.last_completed:
        runtime.last_completed = completed
        runtime.last_advance = now
    stalled = now - runtime.last_advance
    if completed < total and stalled >= PREVIEW_STALL_S:
        raise PreviewTooSlow(
            f"preview stalled: no frame advanced for {stalled:.0f}s at {completed}/{total}; {PREVIEW_SLOW_HINT}")
    elapsed = now - started
    if elapsed < PREVIEW_BUDGET_GRACE_S or completed < total * PREVIEW_BUDGET_MIN_DONE or completed <= 0:
        return
    rate_from = min(max(runtime.frames_started, started), now)
    projected = elapsed + (now - rate_from) * (total - completed) / completed
    if projected > runtime.budget_s:
        raise PreviewTooSlow(
            f"preview too slow: {completed}/{total} frames in {elapsed:.0f}s projects to "
            f"{projected / 60:.1f} min, over the {runtime.budget_s / 60:g} min budget; {PREVIEW_SLOW_HINT}")

# grab() memoises decoded frames. Sized for the 3-6 stills a QA run asks for it was
# a plain dict; a default-fps --preview asks for ~1300 distinct stills and the same
# dict grew to ~17GB RSS. Consecutive preview frames reuse the same handful of
# images, so locality — an LRU on a byte budget — is all this ever needed.
_CACHE = OrderedDict()
_CACHE_BUDGET = 512 << 20      # bytes of decoded RGBA
_CACHE_BYTES = 0
_FRAME_INFO = {}


def _cache_put(key, im):
    global _CACHE_BYTES
    n = im.width * im.height * 4
    if n > _CACHE_BUDGET:
        return                                       # one frame over budget: just don't keep it
    old = _CACHE.pop(key, None)
    if old is not None:
        _CACHE_BYTES -= old.width * old.height * 4
    _CACHE[key] = im
    _CACHE_BYTES += n
    while _CACHE_BYTES > _CACHE_BUDGET:
        evicted_key, evicted = _CACHE.popitem(last=False)
        _FRAME_INFO.pop(evicted_key, None)
        _CACHE_BYTES -= evicted.width * evicted.height * 4


def _cache_reset():
    global _CACHE_BYTES
    _CACHE.clear()
    _FRAME_INFO.clear()
    _CACHE_BYTES = 0


def load_project(proj):
    """(folder, timeline, its file). `proj` is a folder: `capcutctl` finds it from the name, and knows a staged copy."""
    if not os.path.isdir(proj):
        raise SystemExit(f"no project folder {proj}: run this through `capcutctl qa` or `capcutctl xray`")
    meta = os.path.join(proj, "Timelines", "project.json")
    tl_id = None
    if os.path.exists(meta):
        j = json.loads(Path(meta).read_text())
        tl_id = j.get("main_timeline_id") or j.get("active_timeline_id") or j.get("activeTimelineId")
    if not tl_id:
        tls = [d for d in os.listdir(os.path.join(proj, "Timelines"))
               if os.path.isdir(os.path.join(proj, "Timelines", d))] if os.path.isdir(os.path.join(proj, "Timelines")) else []
        tl_id = tls[0] if tls else None
    path = (os.path.join(proj, "Timelines", tl_id, "draft_info.json")
            if tl_id else os.path.join(proj, "draft_info.json"))
    return proj, json.loads(Path(path).read_text()), path


def resolve(proj, p):
    return os.path.join(proj, p.split("##/", 1)[1]) if p.startswith("##_draftpath_placeholder") else p


def source_span(segment):
    """(start, duration) of a segment's source material, in seconds.

    A null `source_timerange` means "play this material from its own beginning at
    1x", so the fallback is 0 + the target duration — ELAPSED time. Falling back to
    the target START hands back absolute timeline time, which is invisible for
    stills (grab ignores `t` for png/jpg) and wrong for every video and gif.
    """
    tt = segment["target_timerange"]
    st = segment.get("source_timerange") or {"start": 0, "duration": tt.get("duration", 0)}
    return st["start"] / 1e6, st["duration"] / 1e6


def source_time(segment, t):
    """Timeline second `t` -> media second. Speed is source_dur / target_dur.

    CapCut plays `source_timerange` across `target_timerange`. Ignoring that
    ratio (the previous formula) shows the wrong frame on any ramped clip —
    a 0.44× usage shot at t=63.5 read as the sidebar, while CapCut was still
    on the 10% page.
    """
    tt = segment["target_timerange"]
    tgt0, tgt_d = tt["start"] / 1e6, tt["duration"] / 1e6
    src0, src_d = source_span(segment)
    if tgt_d <= 0:
        return src0
    out = src0 + (t - tgt0) * (src_d / tgt_d)
    hi = src0 + src_d
    if hi <= src0:
        return src0
    # Stop ~a frame short of the source end (see _FRAME_EPS). The outer max() keeps
    # that ceiling from falling BELOW src0 on a sub-millisecond segment, where the
    # old `hi - 1e-3` returned a time before the segment even started.
    return min(max(out, src0), max(src0, hi - _FRAME_EPS))


def parse_expect(specs):
    """Parse --expect SECONDS=phrase[|phrase]. A second SECONDS= that BEGINS a
    phrase segment starts a new group (so '9.2=Build|45.5=Publish' is two
    timestamps, not a phrase named '45.5=Publish').

    The anchor matters: matching the marker anywhere silently ate real phrases —
    '5=Claude 3.5=Sonnet' became {5: ['Claude'], 3.5: ['Sonnet']}, asserting two
    things nobody asked about instead of the one thing they did.
    """
    out = {}
    marker = re.compile(r'(?:^|\|)\s*(\d+(?:\.\d+)?)=')
    for spec in specs:
        spec = (spec or "").strip()
        if re.search(r',\s*\d+(?:\.\d+)?=', spec):
            raise SystemExit("Separate timestamp checks with repeated --expect flags: "
                             "--expect '9.2=Build' --expect '45.5=Publish' (not commas).")
        if "=" not in spec:
            raise SystemExit(f"--expect wants SECONDS=phrase, got {spec!r}")
        matches = list(marker.finditer(spec))
        if not matches or matches[0].start() != 0:
            raise SystemExit(f"--expect wants SECONDS=phrase, got {spec!r}")
        for i, m in enumerate(matches):
            end = matches[i + 1].start() if i + 1 < len(matches) else len(spec)
            rest = spec[m.end():end].strip("| \t")
            phrases = [p for p in rest.split("|") if p]
            if not phrases:
                # An empty expectation drags its timestamp into --times and then asserts
                # nothing — a check that can only pass. Refuse it.
                raise SystemExit(f"--expect {spec!r}: {m.group(1)}= has no phrase to look for")
            out.setdefault(float(m.group(1)), []).extend(phrases)
    return out


def times_close(a, b, eps=1e-6):
    return abs(a - b) < eps


_SHOWINFO_TIME = re.compile(
    r"\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:(?P<pts>[-+]?"
    r"(?:\d+(?:\.\d*)?|\.\d+))"
)
_SHOWINFO_DURATION = re.compile(
    r"\bduration_time:(?P<duration>[-+]?(?:\d+(?:\.\d*)?|\.\d+))"
)


def _showinfo(stderr):
    """Return the first frame's PTS and duration from ffmpeg's showinfo output."""
    for line in (stderr or "").splitlines():
        match = _SHOWINFO_TIME.search(line)
        if not match:
            continue
        duration = _SHOWINFO_DURATION.search(line)
        try:
            pts = float(match.group("pts"))
            period = float(duration.group("duration")) if duration else None
        except ValueError:
            continue
        return pts, period
    return None, None


def _frame_period(period, fps=None):
    if period and period > 0:
        return period
    try:
        value = float(fps)
    except (TypeError, ValueError):
        value = 0
    return 1.0 / value if value > 0 else _DEFAULT_FRAME_PERIOD


def _batch_timing(stderr, requested, seek_start, fps):
    """Match decoded timestamps to requests; counts alone cannot establish VFR alignment."""
    decoded = [_showinfo(line) for line in (stderr or "").splitlines() if _SHOWINFO_TIME.search(line)]
    if len(decoded) != len(requested):
        return None
    timing = []
    for wanted, (pts, duration) in zip(requested, decoded, strict=True):
        period = _frame_period(duration, fps)
        delivered = pts + seek_start
        if abs(delivered - wanted) > period + 1e-6:
            return None
        timing.append((delivered, period))
    return timing


_PREMULT_CACHE = {}


def _capcut_alpha(image, path):
    """Show an alpha frame the way CapCut composites it.

    CapCut treats ProRes 4444 alpha as PREMULTIPLIED: on screen = rgb + (1 - a) * bg. PIL's
    alpha_composite is straight, so un-premultiply ProRes frames (rgb / a) before compositing;
    then qa paints exactly what CapCut paints, including the haze a straight-alpha file leaves
    (a real edit, 2026-10-11: a callout's glow tail filled its box solid yellow).
    """
    if image.mode != "RGBA" or image.getextrema()[3][0] == 255:
        return image  # opaque: nothing to composite, and no probe for ordinary video
    if path not in _PREMULT_CACHE:
        info = _probe_video_info(path) or {}
        _PREMULT_CACHE[path] = bool(info.get("premultiplied"))
    if not _PREMULT_CACHE[path]:
        return image
    px = np.asarray(image).astype(np.float32)
    rgb = px[..., :3]
    # CapCut: out = rgb + (1 - a) * bg. In straight form that is colour rgb / a' at alpha a', where
    # a' = max(a, max(rgb)) — equal to a for a clean premultiplied file, larger where colour leaks.
    a = np.maximum(px[..., 3], rgb.max(-1))[..., None]
    out = np.concatenate([np.where(a > 0, np.clip(rgb * 255.0 / np.maximum(a, 1.0), 0, 255), 0), a], axis=-1)
    return Image.fromarray(out.astype(np.uint8), "RGBA")


def _extract_path(path, requested, method):
    """Use ffmpeg to write one frame and return ``(image, pts, period)``.

    The accurate path deliberately does not trust ffmpeg's input seek to choose
    the frame.  It seeks near the requested timestamp, then lets the select
    filter choose the first decoded frame whose original PTS is at/after the
    request. ``-copyts`` preserves the source frame clock and ``-start_at_zero``
    normalises a container-level nonzero media start time, so the reported PTS stays
    in the media-relative coordinate system used by CapCut timeranges.
    """
    requested = max(0.0, float(requested))
    # A private 0700 directory makes the output name unguessable across concurrent runs and
    # removes the symlink/write race caused by the old shared /tmp/fqa_<hash>.png path. `-n`
    # refuses an unexpected pre-existing output instead of following an overwrite target.
    with tempfile.TemporaryDirectory(prefix="capcutctl-frame-") as tmp_dir:
        tmp = os.path.join(tmp_dir, "frame.png")
        command = [
            "ffmpeg", "-hide_banner", "-loglevel", "info", "-nostdin", "-n",
            "-copyts", "-start_at_zero",
        ]
        if method == "fast-seek":
            command += ["-ss", f"{requested:.9f}", "-i", path, "-vf", "showinfo"]
        elif method == "coarse+timestamp":
            coarse = max(0.0, requested - _SEEK_PREROLL)
            selector = f"select=gte(t\\,{requested:.9f}),showinfo"
            command += ["-ss", f"{coarse:.9f}", "-i", path, "-vf", selector]
        else:
            raise ValueError(f"unknown frame extraction method: {method}")
        command += ["-an", "-sn", "-frames:v", "1", "-fps_mode", "vfr", tmp]
        try:
            result = _run_command(command, check=True, capture_output=True, text=True)
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or "").strip()
            suffix = f": {detail[-300:]}" if detail else ""
            raise FrameExtractionError(f"ffmpeg could not extract t={requested:.3f}s from {path}{suffix}") from exc
        if not os.path.exists(tmp):
            # ffmpeg can exit 0 and write no image when the seek is past the last frame.
            raise FrameExtractionError(
                f"no frame at t={requested:.3f}s in {path} — seek is past the last frame"
            )
        delivered, period = _showinfo(result.stderr or getattr(result, "stdout", ""))
        if delivered is None:
            raise FrameExtractionError(
                f"ffmpeg returned a frame without a PTS for t={requested:.3f}s in {path}"
            )
        with Image.open(tmp) as opened:
            image = _capcut_alpha(opened.convert("RGBA"), path)
        return image, delivered, period


def extract_frame(path, t, fps=None, force_accurate=False):
    """Extract a frame with timing evidence and an automatic accuracy retry.

    Fast seeking is cheap, but its delivered PTS can land on a neighbouring
    frame, or further away on long-GOP/VFR media. Only the first frame at or
    after the request is accepted; anything else is retried through the
    coarse-seek + timestamp-select path, and the returned object records that
    retry in ``reextracted``.
    """
    path = os.fspath(path)
    requested = float(t)
    if not np.isfinite(requested):
        raise FrameExtractionError(f"frame timestamp must be finite, got {t!r}")
    requested = max(0.0, requested)
    if path.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
        with Image.open(path) as opened:
            # Phone stills store their rotation in EXIF; without this they render sideways.
            image = ImageOps.exif_transpose(opened).convert("RGBA")
        return FrameSample(
            image=image,
            requested_pts=requested,
            delivered_pts=requested,
            frame_period=_frame_period(None, fps),
            method="still",
        )

    fast = None
    try:
        if not force_accurate:
            image, delivered, period = _extract_path(path, requested, "fast-seek")
            period = _frame_period(period, fps)
            fast = FrameSample(image, requested, delivered, period, "fast-seek")
            # Keep the fast result only when it is the frame the accurate path would pick:
            # the first frame at or after the request. A frame from before the request, or a
            # whole period after it, is a different frame, however close it looks.
            ahead = delivered - requested
            if -1e-4 <= ahead < period - 1e-4:
                return fast
    except FrameExtractionError:
        # An accurate retry gives a useful error and also handles media where
        # fast input seeking cannot produce a frame at all.
        pass

    image, delivered, period = _extract_path(path, requested, "coarse+timestamp")
    period = _frame_period(period, fps)
    return FrameSample(
        image=image,
        requested_pts=requested,
        delivered_pts=delivered,
        frame_period=period,
        method="coarse+timestamp",
        reextracted=fast is not None,
    )


def _copy_sample(sample, image=None):
    return FrameSample(
        image=(sample.image if image is None else image).copy(),
        requested_pts=sample.requested_pts,
        delivered_pts=sample.delivered_pts,
        frame_period=sample.frame_period,
        method=sample.method,
        reextracted=sample.reextracted,
    )


def grab(path, t, return_info=False, fps=None, size=None):
    """Return a cached image, optionally decoded/resized for a proxy canvas."""
    size_key = tuple(size) if size else None
    key = (path, round(float(t), 6), size_key)
    if key in _CACHE and (not return_info or key in _FRAME_INFO):
        _CACHE.move_to_end(key)
        if return_info:
            return _copy_sample(_FRAME_INFO[key])
        return _CACHE[key].copy()
    sample = extract_frame(path, t, fps=fps)
    if size and sample.image.size != tuple(size):
        sample = _copy_sample(sample, sample.image.resize(tuple(size), Image.LANCZOS))
    _cache_put(key, sample.image)
    if key in _CACHE:
        _FRAME_INFO[key] = sample
    if return_info:
        return _copy_sample(sample)
    return sample.image.copy()


# --- CapCut's Adjust panel, as the compositor sees it -------------------------------------
# `doctor` cannot see the picture and `qa` is the check that can, so `qa` has to render the
# colour too — otherwise a graded project would QA as its ungraded self and the one pass
# whose whole output IS the picture would be the one pass nobody could look at.
#
# This is CapCut's own fragment shader (Cache/effect/7501974767453474064/<hash>/
# AmazingFeature_adjustColor/xshader/colorAdjust.frag), in the shader's own order. It is the
# same model as src/grade.mjs; keep the two in step. Preview only — nothing here is ever
# written back into the project's media.
#
# sharpen / clear / vignetting appear in harvested Adjust records only at 0.0. Non-zero
# values are UNVERIFIED; apply_face_detail() is a documented approximation for qa numbers.
ADJUST_TYPES = ("brightness", "contrast", "saturation", "highlight", "shadow",
                "white", "black", "temperature", "tone", "sharpen", "clear", "vignetting")
FACE_DETAIL_TYPES = ("sharpen", "clear", "vignetting")
_SAT_LUMA = np.array([0.208540, 0.702086, 0.089374], dtype=np.float32)
_REC709 = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
_CONTRAST_GAIN, _BLACK_REACH, _WHITE_REACH = 2.0, 0.20, 0.30
_TEMP_REACH, _TINT_REACH = 0.22, 0.18
# vignetting=0.6 → corners ~10% darker in this approximation (never seen rendered).
_VIGNETTE_CORNER_AT_DEFAULT = 0.10
_FACE_DETAIL_DEFAULT = 0.6


def apply_adjust(rgb, g):
    """rgb: float32 HxWx3 in 0..1. g: {slider: value in -1..1}. Returns a new array."""
    c = np.clip(rgb.astype(np.float32), 0.0, 1.0)

    v = g.get("brightness", 0.0)
    if v:
        if v > 0:
            p = 1.0 + v * 5.0
        else:
            p = 1.0 / (1.0 - v * 2.5)
            c = c - (-v * 0.01)
        c = np.clip(1.0 - np.power(np.clip(1.0 - c, 0.0, 1.0), p), 0.0, 1.0)

    v = g.get("contrast", 0.0)
    if v:
        pivot = 0.5
        if v <= 0:
            c = np.clip((1.0 + v) * (c - pivot) + pivot, 0.0, 1.0)
        else:
            k = 4.0 + v * _CONTRAST_GAIN * 4.0
            def sig(x):
                return 1.0 / (1.0 + np.exp(-k * (x - pivot))) + pivot - 0.5
            lo, hi = sig(np.float32(0.0)), sig(np.float32(1.0))
            c = np.clip((sig(c) - lo) / (hi - lo), 0.0, 1.0)

    v = g.get("saturation", 0.0)
    if v:
        u = 1.0 + v                                   # u=1 identity, u=0 monochrome
        base = _SAT_LUMA * (1.0 - u)
        m = np.tile(base, (3, 1)) + np.eye(3, dtype=np.float32) * u
        c = np.clip(c @ m.T, 0.0, 1.0)

    v = g.get("highlight", 0.0)
    if v:
        p = 1.0 - v * 0.5                             # p=1 identity
        t = 1.0 - c
        c = np.clip(1.0 - np.power(t, p) - (p - 1.0) * (t ** 2 - t ** 3), 0.0, 1.0)

    v = g.get("shadow", 0.0)
    if v:
        p = 1.0 - v * 0.5                             # p=1 identity
        c = np.clip(np.power(c, p) + (p - 1.0) * (c ** 2 - c ** 3), 0.0, 1.0)

    if g.get("black") or g.get("white"):
        lo = -g.get("black", 0.0) * _BLACK_REACH
        hi = 1.0 - g.get("white", 0.0) * _WHITE_REACH
        slope = 1.0 / max(1e-3, hi - lo)
        c = np.clip(slope * c - lo * slope, 0.0, 1.0)

    if g.get("temperature") or g.get("tone"):
        t = g.get("temperature", 0.0) * _TEMP_REACH
        n = g.get("tone", 0.0) * _TINT_REACH
        y0 = c @ _REC709
        out = c * np.array([(1 + t) * (1 + n * 0.5), (1 - n), (1 - t) * (1 + n * 0.5)],
                           dtype=np.float32)
        y1 = out @ _REC709
        k = np.where(y1 > 1e-4, y0 / np.maximum(y1, 1e-4), 1.0)[..., None]
        c = np.clip(out * k, 0.0, 1.0)

    return c


def apply_face_detail(rgb, g):
    """Spatial approximations of sharpen / clear / vignetting for qa numbers.

    CapCut's Adjust records list these types, but every harvested value is 0.0.
    Non-zero strength has never been seen rendered. This is a preview stand-in:
    a radial luma falloff (vignetting=0.6 → corners ~10% darker) plus unsharp
    masks for sharpen (small radius) and clear/clarity (wider local contrast).
    """
    c = np.clip(rgb.astype(np.float32), 0.0, 1.0)
    v = float(g.get("vignetting", 0.0) or 0.0)
    if v:
        h, w = c.shape[:2]
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        cy = (h - 1) / 2.0 if h > 1 else 0.0
        cx = (w - 1) / 2.0 if w > 1 else 0.0
        dy = 1.0 if cy == 0 else (yy - cy) / cy
        dx = 1.0 if cx == 0 else (xx - cx) / cx
        r2 = np.clip((dx * dx + dy * dy) / 2.0, 0.0, 1.0)
        strength = (_VIGNETTE_CORNER_AT_DEFAULT / _FACE_DETAIL_DEFAULT) * v
        c = np.clip(c * (1.0 - strength * r2)[..., None], 0.0, 1.0)

    def unsharp(amount, radius):
        src = Image.fromarray(np.round(c * 255.0).astype(np.uint8), "RGB")
        blur = np.asarray(src.filter(ImageFilter.GaussianBlur(radius=radius)),
                          dtype=np.float32) / 255.0
        return np.clip(c + amount * (c - blur), 0.0, 1.0)

    s = float(g.get("sharpen", 0.0) or 0.0)
    if s:
        c = unsharp(s, 0.8)
    cl = float(g.get("clear", 0.0) or 0.0)
    if cl:
        c = unsharp(cl * 0.6, 2.0)
    return c


def luma01(rgb):
    return np.clip(rgb.astype(np.float32), 0.0, 1.0) @ _REC709


def face_detail_metrics(im):
    """corner-vs-centre luma ratio and a simple edge-contrast number.

    Centre is the middle 20% box; corners are four 15% boxes. Edge contrast is
    the mean absolute difference from a 3px Gaussian blur. Preview approximation.
    """
    rgb = np.asarray(im.convert("RGB"), dtype=np.float32) / 255.0
    y = luma01(rgb)
    h, w = y.shape
    ch0, ch1 = int(h * 0.4), max(int(h * 0.4) + 1, int(h * 0.6))
    cw0, cw1 = int(w * 0.4), max(int(w * 0.4) + 1, int(w * 0.6))
    centre = float(np.mean(y[ch0:ch1, cw0:cw1])) if centre_ok(h, w, ch0, ch1, cw0, cw1) else float(np.mean(y))
    box = max(1, int(min(h, w) * 0.15))
    corners = [
        y[:box, :box], y[:box, w - box:], y[h - box:, :box], y[h - box:, w - box:],
    ]
    corner = float(np.mean([np.mean(part) for part in corners]))
    ratio = corner / centre if centre > 1e-6 else 0.0
    blur = np.asarray(im.convert("RGB").filter(ImageFilter.GaussianBlur(radius=1.2)),
                      dtype=np.float32) / 255.0
    edge = float(np.mean(np.abs(luma01(rgb) - luma01(blur))))
    return {
        "corner_centre_luma": round(ratio, 4),
        "edge_contrast": round(edge, 5),
        "approx": True,
    }


def centre_ok(h, w, ch0, ch1, cw0, cw1):
    return h > 4 and w > 4 and ch1 > ch0 and cw1 > cw0


def segment_grade(segment, idx):
    """The Adjust sliders CapCut would apply to this segment, or {} if it carries none."""
    if segment.get("enable_adjust") is False:
        return {}
    g = {}
    for ref in segment.get("extra_material_refs", []) or []:
        kind, m = idx.get(ref, (None, None))
        if kind == "effects" and m and m.get("type") in ADJUST_TYPES:
            value = m.get("value")
            if isinstance(value, (int, float)) and abs(value) > 1e-4:
                g[m["type"]] = float(value)
    return g


def grade_image(im, g):
    """Apply `g` to an RGBA PIL image, leaving alpha untouched."""
    if not g:
        return im
    colour = {k: v for k, v in g.items() if k not in FACE_DETAIL_TYPES}
    detail = {k: v for k, v in g.items() if k in FACE_DETAIL_TYPES}
    a = np.asarray(im.convert("RGBA"), dtype=np.uint8)
    rgb = a[..., :3].astype(np.float32) / 255.0
    if colour:
        rgb = apply_adjust(rgb, colour)
    if any(abs(float(detail.get(k, 0) or 0)) > 1e-4 for k in FACE_DETAIL_TYPES):
        rgb = apply_face_detail(rgb, detail)
    a = np.dstack([np.round(rgb * 255.0).astype(np.uint8), a[..., 3:4]])
    return Image.fromarray(a, "RGBA")


# ---------------------------------------------------------------------------
# Keyframes. `place` was always handed segment["clip"] verbatim, so every
# animated property rendered at its BASE value — a logo whose pop keyframes
# take it from 0.15 to 1.0 drew at 0.15, and one that fades in from alpha 0
# drew as nothing at all. The frame was then reported as if it were the
# picture. Anything keyframed (logo pops, face push-ins, `zoom`) was outside
# what qa could see, which is exactly the class of defect it exists to catch.
# ---------------------------------------------------------------------------

_KF_PROPERTIES = {
    "KFTypeScaleX": ("scale", "x"),
    "KFTypeScaleY": ("scale", "y"),
    "KFTypePositionX": ("transform", "x"),
    "KFTypePositionY": ("transform", "y"),
    "KFTypeAlpha": ("alpha", None),
    "KFTypeRotation": ("rotation", None),
}


def _keyframe_value(points, source_us):
    """Interpolate one keyframe_list at an absolute SOURCE position."""
    if not points:
        return None
    if source_us <= points[0]["time_offset"]:
        return points[0]["values"][0]
    if source_us >= points[-1]["time_offset"]:
        return points[-1]["values"][0]
    for a, b in pairwise(points):
        if not (a["time_offset"] <= source_us <= b["time_offset"]):
            continue
        ax, ay = float(a["time_offset"]), float(a["values"][0])
        bx, by = float(b["time_offset"]), float(b["values"][0])
        # Verified against CapCut 9.4.0: handles are offsets from their own key.
        if a.get("curveType") == "FreeCurveInOut" or b.get("curveType") == "FreeCurveInOut":
            ar, bl = a.get("right_control", {}), b.get("left_control", {})
            def cubic(u, p, q, r, s):
                return (1-u)**3*p + 3*(1-u)**2*u*q + 3*(1-u)*u*u*r + u**3*s
            lo, hi = 0.0, 1.0
            for _ in range(40):
                u = (lo + hi) / 2
                if cubic(u, ax, ax + ar.get("x", 0), bx + bl.get("x", 0), bx) < source_us:
                    lo = u
                else:
                    hi = u
            return cubic((lo + hi) / 2, ay, ay + ar.get("y", 0), by + bl.get("y", 0), by)
        span = bx - ax
        return ay if span <= 0 else ay + (by - ay) * (source_us - ax) / span
    return points[-1]["values"][0]


def effective_clip(segment, source_seconds):
    """segment["clip"] with its keyframed properties resolved at this instant."""
    clip = copy.deepcopy(segment.get("clip") or {})
    blocks = segment.get("common_keyframes") or []
    if not blocks:
        return clip
    source_us = float(source_seconds) * 1e6
    saw_scale_y = False
    for block in blocks:
        target = _KF_PROPERTIES.get(block.get("property_type"))
        if not target:
            continue
        value = _keyframe_value(block.get("keyframe_list") or [], source_us)
        if value is None:
            continue
        group, member = target
        if member is None:
            clip[group] = value
        else:
            clip.setdefault(group, {})[member] = value
            if block.get("property_type") == "KFTypeScaleY":
                saw_scale_y = True
    # CapCut aspect-locks scale by default and writes ScaleX alone (472 blocks
    # against 77 for ScaleY across the drafts here). Mirroring X onto Y is what
    # the app does; not mirroring it renders a logo squashed to its base height.
    if not saw_scale_y and any(b.get("property_type") == "KFTypeScaleX" for b in blocks):
        scale = clip.get("scale")
        if isinstance(scale, dict) and "x" in scale:
            scale["y"] = scale["x"]
    return clip


def place(canvas, im, clip, W, H, blur=False, mask=None):
    sw, sh = im.size
    k0 = min(W / sw, H / sh)
    sc = clip.get("scale", {})
    w = max(1, round(sw * k0 * sc.get("x", 1.0)))
    h = max(1, round(sh * k0 * sc.get("y", 1.0)))
    tf = clip.get("transform", {})
    cx = W / 2 + tf.get("x", 0.0) * (W / 2)
    cy = H / 2 - tf.get("y", 0.0) * (H / 2)          # y positive = UP
    if im.size != (w, h):
        im = im.resize((w, h), Image.LANCZOS)
    if blur:
        im = im.filter(ImageFilter.GaussianBlur(radius=max(2, w * 0.04)))
    if mask:
        kind, cfg = mask
        a = Image.new("L", (w, h), 0)
        d = ImageDraw.Draw(a)
        # positions: half-CLIP units, y up.  sizes: full-clip fractions.
        mcx = w / 2 + float(cfg.get("centerX", 0)) * (w / 2)
        mcy = h / 2 - float(cfg.get("centerY", 0)) * (h / 2)
        if kind == "circle":
            rx = float(cfg.get("width", .5)) * w / 2
            ry = float(cfg.get("height", .5)) * h / 2
            d.ellipse([mcx - rx, mcy - ry, mcx + rx, mcy + ry], fill=255)
        elif kind == "line":
            rot = float(cfg.get("rotation", 0)) % 360
            d.rectangle([0, mcy, w, h] if abs(rot - 180) < 1 else [0, 0, w, mcy], fill=255)
        elif kind == "rectangle":
            # Exact sharp, axis-aligned masks; other native treatments need CapCut review.
            if any(float(cfg.get(k, 0)) for k in ("rotation", "feather", "expansion", "roundCorner")) or cfg.get("invert"):
                raise ValueError("Rectangle mask treatment requires native CapCut review")
            rx = float(cfg.get("width", 1)) * w / 2
            ry = float(cfg.get("height", 1)) * h / 2
            d.rectangle([mcx - rx, mcy - ry, mcx + rx, mcy + ry], fill=255)
        else:
            a = Image.new("L", (w, h), 255)
        im.putalpha(Image.fromarray(np.minimum(np.array(im.getchannel("A")), np.array(a))))
    al = float(clip.get("alpha", 1.0))
    if al < 1.0:
        im.putalpha(im.getchannel("A").point(lambda v: int(v * al)))
    x, y = round(cx - w / 2), round(cy - h / 2)
    canvas.alpha_composite(im, (x, y))
    return x, y, w, h


def _material_path(proj, material):
    """Return ``(resolved_path, error)`` for one material record."""
    if not material:
        return None, "material record is missing"
    raw = material.get("path")
    if not isinstance(raw, str) or not raw.strip():
        return None, "path is empty"
    try:
        resolved = resolve(proj, raw)
    except (IndexError, TypeError, AttributeError):
        return None, f"path {raw!r} is malformed"
    if not os.path.isfile(resolved):
        return resolved, f"path {raw!r} (resolved {resolved!r}) does not exist"
    return resolved, None


def _media_issue(proj, segment, materials):
    """Describe a missing video material with enough identity to fix the draft."""
    sid = str(segment.get("id") or "<unnamed>")
    material_id = segment.get("material_id")
    material = materials.get(material_id)
    if material is None:
        return f"segment {sid} references missing material_id {material_id!r}"
    _path, error = _material_path(proj, material)
    if error:
        return f"segment {sid} material_id {material_id!r}: {error}"
    return None


def _media_segments_in_range(tl, start=None, end=None):
    """Yield video/audio segments whose target range intersects ``[start, end)`` seconds."""
    for track_index, track in enumerate(tl.get("tracks") or []):
        if track.get("type") not in {"video", "audio"}:
            continue
        for segment in track.get("segments") or []:
            timerange = segment.get("target_timerange") or {}
            try:
                seg_start = float(timerange["start"]) / 1e6
                seg_end = seg_start + float(timerange["duration"]) / 1e6
            except (KeyError, TypeError, ValueError):
                continue
            if seg_end <= seg_start:
                continue
            if start is not None and seg_end <= start:
                continue
            if end is not None and seg_start >= end:
                continue
            yield track_index, segment


def _missing_media(proj, tl, materials, start=None, end=None):
    issues = []
    for _track_index, segment in _media_segments_in_range(tl, start, end):
        issue = _media_issue(proj, segment, materials)
        if issue:
            issues.append(issue)
    return issues


def _missing_media_error(context, issues):
    detail = "\n".join(f"  - {issue}" for issue in issues)
    return FrameExtractionError(
        f"{context}: missing media would produce an incomplete/black render. "
        f"Restore the referenced files or pass --allow-missing for an explicit degraded render.\n"
        f"{detail}"
    )


def render(proj, tl, t, z="track", frame_reports=None, allow_missing=False, no_grade=False,
           output_size=None, frame_provider=None):
    cc = tl.get("canvas_config", {})
    native_w, native_h = cc.get("width", 1080), cc.get("height", 1920)
    W, H = tuple(output_size) if output_size else (native_w, native_h)
    idx = {}
    for k, v in (tl.get("materials") or {}).items():
        if isinstance(v, list):
            for m in v:
                if isinstance(m, dict) and "id" in m:
                    idx.setdefault(m["id"], (k, m))
    us = int(t * 1e6)
    act = [(ti, s) for ti, tr in enumerate(tl["tracks"]) if tr["type"] in ("video", "adjust")
           for s in tr.get("segments", [])
           if s.get("visible", True)
           if s["target_timerange"]["start"] <= us < s["target_timerange"]["start"] + s["target_timerange"]["duration"]]
    act.sort(key=lambda p: (p[0], p[1].get("render_index", 0)) if z == "track"
             else (p[1].get("render_index", 0), p[0]))
    materials = {material_id: material for material_id, (_kind, material) in idx.items()}
    issues = [_media_issue(proj, segment, materials) for ti, segment in act if tl["tracks"][ti]["type"] == "video"]
    issues = [issue for issue in issues if issue]
    if issues and not allow_missing:
        raise _missing_media_error(f"render t={float(t):g}s", issues)
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 255))
    rows = []
    for ti, s in act:
        if tl["tracks"][ti]["type"] == "adjust":
            adjust = {} if no_grade else segment_grade(s, idx)
            if adjust:
                canvas = grade_image(canvas, adjust)
            rows.append((ti, s["id"][:8], "adjustment layer (approximate)", None))
            continue
        material_entry = idx.get(s.get("material_id"))
        if not material_entry:
            rows.append((ti, str(s.get("id") or "<unnamed>")[:8],
                         f"MISSING:material_id={s.get('material_id')!r}", None))
            continue
        _kind, m = material_entry
        p, error = _material_path(proj, m)
        if error:
            raw = m.get("path") if isinstance(m, dict) else None
            label = os.path.basename(raw) if isinstance(raw, str) else f"material_id={s.get('material_id')!r}"
            rows.append((ti, str(s.get("id") or "<unnamed>")[:8], "MISSING:" + label, None))
            continue
        st = source_time(s, us / 1e6)
        blur, mask = False, None
        for r in s.get("extra_material_refs", []):
            kk, mm = idx.get(r, (None, None))
            if kk == "video_effects" and mm.get("name") == "Blur":
                blur = True
            if kk in ("masks", "common_mask") and s.get("enable_video_mask", True):
                mask = (mm.get("resource_type"), mm.get("config"))
        sample = (frame_provider(p, st) if frame_provider is not None
                  else grab(p, st, return_info=True, fps=tl.get("fps")))
        image = sample.image if isinstance(sample, FrameSample) else sample
        if frame_reports is not None and isinstance(sample, FrameSample):
            frame_reports.append((p, sample))
        adjust = {} if no_grade else segment_grade(s, idx)
        if adjust:
            image = grade_image(image, adjust)
        rc = place(canvas, image, effective_clip(s, st), W, H, blur, mask)
        label = os.path.basename(p)[:34]
        if adjust:
            label += " +grade(" + ",".join(sorted(adjust)) + ")"
        rows.append((ti, s["id"][:8], label, rc))
    return canvas, rows, W, H


def frame_name(t):
    """The one spelling of a sample time, shared by `tNAME.png` and the `=== t=NAME` header:
    30.0 -> "30", 12.5 -> "12.5", millisecond-exact (`:g` would round 1234.567 to 1234.57)."""
    return f"{float(t):.6f}".rstrip("0").rstrip(".")


def contact_sheet(tiles, out, tile_w=240, pad=6, bar=22, cols=None):
    """
    Every review in this project ended with a labelled grid of frames, and every one of
    them was a throwaway PIL script. It is the single most repeated thing here.

    cols=None keeps every tile on one row; otherwise the grid wraps after `cols` tiles and
    each row gets its own label bar.
    """
    ims = []
    for path, label in tiles:
        with Image.open(path) as opened:
            im = opened.convert("RGB")
        h = max(1, round(im.height * tile_w / im.width))
        ims.append((im.resize((tile_w, h), Image.LANCZOS), label))
    cols = len(ims) if not cols else max(1, min(int(cols), len(ims)))
    rows = [ims[i:i + cols] for i in range(0, len(ims), cols)]
    heights = [max(im.height for im, _ in row) for row in rows]
    sheet = Image.new("RGB", (cols * (tile_w + pad) + pad, sum(bar + pad + h for h in heights) + pad),
                      (18, 18, 18))
    d = ImageDraw.Draw(sheet)
    y = 0
    for row, row_h in zip(rows, heights, strict=True):
        for i, (im, label) in enumerate(row):
            x = pad + i * (tile_w + pad)
            sheet.paste(im, (x, y + bar + pad))
            d.text((x + 2, y + 5), str(label)[:44], fill=(255, 235, 90))
        y += bar + pad + row_h
    sheet.save(out, compress_level=1)
    return out


def qa_sheet_columns(count):
    """The qa grid: up to six frames a row, so a dozen seams stay readable on one screen."""
    return max(1, min(int(count), 6))


def print_frames_summary(tiles, out_dir):
    names = ", ".join(os.path.basename(path) for path, _label in tiles[:8])
    more = f", … {len(tiles) - 8} more" if len(tiles) > 8 else ""
    print(f"\nframes: {len(tiles)} in {out_dir} ({names}{more})")


def write_simple_targeted(proj, tl, times, out_dir, sheet=None, labels=None,
                          guides=None, tile_w=240, z="track"):
    """Export identity, single-source A-roll seam frames in one ffmpeg pass, and their sheet.

    Guides are drawn only when asked for; the sheet is built from the written PNGs, one tile
    per requested time, so its labels cannot drift when two times share a source frame."""
    if z != "track":
        return None
    content_start, content_end = content_edit_range(proj, tl)
    segments = simple_aroll_segments(proj, tl, content_start, content_end)
    if not segments:
        return None
    mapped = []
    for timeline_time in times:
        row = next((item for item in segments
                    if item["timeline_start"] <= timeline_time < item["timeline_end"]), None)
        if row is None:
            return None
        mapped.append((timeline_time, row, source_time(row["segment"], timeline_time)))
    paths = {row["path"] for _timeline_time, row, _source_time in mapped}
    source_times = [source_time_ for _timeline_time, _row, source_time_ in mapped]
    if len(paths) != 1 or source_times != sorted(source_times):
        return None

    source = paths.pop()
    info = _probe_video_info(source)
    if not info:
        return None
    try:
        period = 1.0 / float(info.get("fps") or tl.get("fps") or 30)
    except (TypeError, ValueError, ZeroDivisionError):
        period = _DEFAULT_FRAME_PERIOD
    unique = sorted({round(value, 6) for value in source_times})
    half = max(period, 1e-4) * 0.49
    seek_start = max(0.0, unique[0] - _SEEK_PREROLL)
    selector = "+".join(
        f"between(t\\,{max(0.0, value - seek_start - half):.9f}\\,{value - seek_start + half:.9f})"
        for value in unique
    )
    canvas = tl.get("canvas_config") or {}
    width, height = int(canvas.get("width") or 1080), int(canvas.get("height") or 1920)
    filters = [f"select='{selector}'", "showinfo",
               f"scale={width}:{height}:force_original_aspect_ratio=decrease:flags=fast_bilinear",
               f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black", "setsar=1"]
    for guide in guides or []:
        filters.append(f"drawbox=x=0:y={max(0, round(float(guide)) - 2)}:w=iw:h=4:color=red:t=fill")

    tmp = tempfile.mkdtemp(prefix="capcutctl-targeted-")
    try:
        pattern = os.path.join(tmp, "%06d.png")
        command = [
            "ffmpeg", "-hide_banner", "-loglevel", "info", "-nostdin", "-y",
            *_preview_decode_options(), "-ss", f"{seek_start:.9f}", "-i", source,
            "-t", f"{unique[-1] - seek_start + half + period:.9f}",
        ]
        command += ["-vf", ",".join(filters), "-an", "-fps_mode", "vfr",
                    "-compression_level", "1", pattern]
        result = _run_command(command, check=False, capture_output=True, text=True)
        if result.returncode:
            raise FrameExtractionError(f"targeted QA ffmpeg failed: {(result.stderr or '').strip()}")
        generated = sorted(Path(tmp).glob("[0-9]*.png"))
        timing = _batch_timing(result.stderr, unique, seek_start, 1 / period)
        if len(generated) != len(unique) or timing is None:
            return None  # Let the caller use timestamp-verified individual extractions.
        by_source = dict(zip(unique, generated, strict=True))
        delivered_times = dict(zip(unique, (pts for pts, _period in timing), strict=True))
        os.makedirs(out_dir, exist_ok=True)
        tiles = []
        labels = labels or []
        for index, (timeline_time, row, source_time_) in enumerate(mapped):
            name = frame_name(timeline_time)
            destination = os.path.join(out_dir, f"t{name}.png")
            shutil.copyfile(by_source[round(source_time_, 6)], destination)
            label = labels[index] if index < len(labels) else f"t={name}"
            tiles.append((destination, label))
            print(f"\n=== t={name}  z=track  canvas {width}x{height}")
            delivered = delivered_times[round(source_time_, 6)]
            print(f"  frame requested PTS {source_time_:.6f}s delivered PTS {delivered:.6f}s (targeted-batch)")
            print(f"  trk{row['track_index']:<2} {str(row['segment'].get('id') or '')[:8]} "
                  f"{os.path.basename(source)[:34]} x0..{width} y0..{height}  {width}x{height}")
            print(f"  -> {destination}")
        if sheet:
            contact_sheet(tiles, sheet, int(tile_w), cols=qa_sheet_columns(len(tiles)))
            print(f"\n  -> {sheet}")
        return tiles
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def draw_captions(proj, tl, t, path):
    """Draw the words that the text tracks have at `t` on the written frame, in their font, size and place.
    CapCut draws them itself, so its own look can differ. libass inside ffmpeg joins Arabic letters; Pillow
    and `drawtext` do not. Returns the words."""
    canvas = tl.get("canvas_config") or {}
    width, height = int(canvas.get("width") or 1080), int(canvas.get("height") or 1920)
    texts = {m["id"]: m for m in tl["materials"].get("texts") or []}
    words, lines = [], []
    with tempfile.TemporaryDirectory(prefix="fqa-captions-") as tmp:
        for s in (s for track in tl["tracks"] if track.get("type") == "text" for s in track.get("segments") or []):
            span, m, clip = s["target_timerange"], texts.get(s["material_id"]) or {}, s.get("clip") or {}
            if not span["start"] <= round(t * 1e6) < span["start"] + span["duration"] or s.get("visible") is False or clip.get("alpha") == 0:
                continue
            try:
                word = json.loads(m.get("content") or "{}").get("text")
            except (ValueError, AttributeError):
                raise FrameExtractionError(f"the captions are not drawn: the text from {span['start'] / 1e6:g} s on is saved in a form "
                                           "that this tool does not read. Look at it in CapCut") from None
            if not word:
                continue
            font, name, tall, face = resolve(proj, m.get("font_path") or ""), "Arial", 1.15, None
            if os.path.isfile(font):
                with contextlib.suppress(OSError):                # a file that is no font: Arial, as for a font that is not here
                    face = ImageFont.truetype(font, 100)
            if face:
                name, tall = " ".join(face.getname()).removesuffix(" Regular"), sum(face.getmetrics()) / 100
                shutil.copyfile(font, os.path.join(tmp, f"{len(words)}{Path(font).suffix}"))
            # CapCut's size 28 is 94 px on a 1920 px canvas; libass counts a size with the space above and below.
            size = float(m.get("font_size") or 28) / 28 * 94 * height / 1920 * float((clip.get("scale") or {}).get("x", 1))
            move = clip.get("transform") or {}
            x, y = width / 2 * (1 + move.get("x", 0)), height / 2 * (1 - move.get("y", 0))
            plain = re.sub(r"[{}\\]", "", word).replace("\n", "\\N")
            lines.append(f"Dialogue: 0:00:00.00,9:00:00.00,w,{{\\fn{name}\\fs{size * tall:.1f}\\pos({x:.0f},{y:.0f})}}{plain}")
            words.append(word)
        if not words:
            return words
        Path(tmp, "words.ass").write_text("\n".join([
            "[Script Info]", f"PlayResX: {width}", f"PlayResY: {height}", "[V4+ Styles]",
            # Encoding -1: the first letter gives the direction, so that a Latin word stands left of the Arabic before it.
            "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BorderStyle, Outline, Alignment, Encoding",
            "Style: w,Arial,94,&H00FFFFFF,&H00000000,1,4,5,-1", "[Events]", "Format: Start, End, Style, Text", *lines]), encoding="utf-8")
        result = _run_command(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", os.path.abspath(path),
                               "-vf", "ass=words.ass:fontsdir=.", "-frames:v", "1", "-update", "1", "drawn.png"],
                              cwd=tmp, check=False, capture_output=True, text=True)
        if result.returncode:
            raise FrameExtractionError("the captions are not drawn: this ffmpeg has no `ass` filter (libass). "
                                       "On a Mac: brew reinstall ffmpeg" if "No such filter" in result.stderr
                                       else f"the captions are not drawn: {result.stderr.strip()}")
        shutil.copyfile(os.path.join(tmp, "drawn.png"), path)
    return words


def ocr(path, languages="en-US,ar"):
    """Text in a rendered frame, via Apple's Vision framework.

    doctor validates structure and cannot see the picture; qa draws the picture and needs a
    human to read it. This closes the loop: the frame the viewer will actually see is read
    back and checked against what the edit claims is on screen. It is the only check that
    would have caught the sidebar-vs-file-list mistake, where the JSON was valid, the
    geometry was right, and the frame simply showed the wrong thing.
    """
    return read_text([path], languages)[0]


def normalise_text(s):
    return " ".join((s or "").lower().split())


def check_expectations(path, wanted, languages="en-US,ar"):
    """Every phrase in `wanted` present in the frame? Returns (ok, found, runs)."""
    runs = ocr(path, languages)
    haystack = normalise_text(" ".join(r["text"] for r in runs))
    found = {w: (normalise_text(w) in haystack) for w in wanted}
    return all(found.values()), found, runs


def report_frame(f, t, wanted, show_ocr, languages, failures):
    """OCR one rendered frame, print PASS/FAIL per phrase, collect the misses."""
    _, found, runs = check_expectations(f, wanted, languages)
    if show_ocr:
        for r in sorted(runs, key=lambda r: r["y"])[:20]:
            print(f"       y={r['y']:.3f} {r['text'][:64]}")
    for phrase, hit in found.items():
        print(f"       {'PASS' if hit else 'FAIL'}  expected {phrase!r}")
        if not hit:
            failures.append((t, phrase))


def report_extractions(timeline_time, frame_reports):
    """Print the requested/delivered media PTS for frames used in one QA render."""
    seen = set()
    for media, sample in frame_reports:
        key = (media, sample.requested_pts, sample.delivered_pts, sample.method)
        if key in seen:
            continue
        seen.add(key)
        retry = "  re-extracted accurately" if sample.reextracted else ""
        warning = "  DRIFT>1FRAME" if sample.drift_over_one_frame else ""
        print(
            f"  frame t={timeline_time:g}s {os.path.basename(media)} "
            f"requested PTS {sample.requested_pts:.6f}s "
            f"delivered PTS {sample.delivered_pts:.6f}s "
            f"drift {sample.drift:.6f}s ({sample.method}){retry}{warning}"
        )


def main():
    ap = argparse.ArgumentParser(allow_abbrev=False)             # `capcutctl qa` knows only the whole names
    ap.add_argument("--project")
    ap.add_argument("--times", help="comma-separated seconds")
    ap.add_argument("--at-cuts", action="store_true",
                    help="sample one native frame on each side of every visual cut")
    ap.add_argument("--at-scenes", action="store_true",
                    help="sample the midpoint of every principal-track scene")
    ap.add_argument("--at-broll", action="store_true",
                    help="sample the midpoint of every B-roll segment")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--out", default=None,
                    help="targeted QA frame directory (incompatible with --preview)")
    ap.add_argument("--z", choices=["track", "render_index"], default="track")
    ap.add_argument("--guide", type=float, action="append", default=[],
                    help="draw a horizontal guide at this y (repeatable; none by default); 960 = the half line")
    ap.add_argument("--rects-only", action="store_true")
    ap.add_argument("--no-grade", action="store_true",
                    help="render each clip ungraded — the before half of a before/after")
    ap.add_argument("--sheet", nargs="?", const="sheet.png", default=None,
                    help="also write a labelled contact sheet of every rendered frame")
    ap.add_argument("--label", action="append", default=[],
                    help="caption for the Nth frame (repeatable); defaults to the timecode")
    ap.add_argument("--expect", action="append", default=[],
                    help="SECONDS=phrase[|phrase] — assert the rendered frame contains it "
                         "(repeatable). Exit 1 if any expectation fails.")
    ap.add_argument("--captions", action="store_true",
                    help="draw the caption words where they will stand (CapCut's own look can differ)")
    ap.add_argument("--ocr", action="store_true", help="print the text found in each frame")
    ap.add_argument("--languages", default="en-US,ar")
    ap.add_argument("--width", type=int, default=None, help="tile width in the contact sheet")
    ap.add_argument("--preview", nargs="?", const="preview.mp4", default=None,
                    help="write a streamed watchable proxy (optional path; separate from targeted QA)")
    ap.add_argument("--fps", type=float, default=6, help="preview frame rate (default 6)")
    ap.add_argument("--max-minutes", dest="max_minutes", type=float, default=PREVIEW_BUDGET_MIN,
                    help=f"stop a preview projected to run longer than this, or stalled for "
                         f"{PREVIEW_STALL_S:.0f}s (default {PREVIEW_BUDGET_MIN:g}; 0 = off); exit 3")
    ap.add_argument("--allow-missing", action="store_true",
                    help="explicitly allow degraded black output for missing video media")
    ap.add_argument("--from", dest="from_time", type=float,
                    help="preview start in timeline seconds (default: content start)")
    ap.add_argument("--to", dest="to_time", type=float,
                     help="preview end in timeline seconds (default: content end)")
    ap.add_argument("--resolution", help="proxy bound such as 360x640 (default; preserves aspect ratio)")
    ap.add_argument("--native", action="store_true",
                    help="opt into native-resolution preview encoding")
    ap.add_argument("--no-cache", action="store_true",
                    help="do not read or write the fingerprinted preview cache")
    ap.add_argument("--cut-window", type=float,
                    help="distance in seconds from each cut for targeted samples (default: one frame)")
    a = ap.parse_args()
    if a.selftest:
        sys.exit(_selftest())
    if a.preview:
        if not a.project:
            ap.error("--project is required")
        conflicts = []
        if a.times:
            conflicts.append("--times")
        if a.at_cuts:
            conflicts.append("--at-cuts")
        if a.at_scenes:
            conflicts.append("--at-scenes")
        if a.at_broll:
            conflicts.append("--at-broll")
        if a.sheet is not None:
            conflicts.append("--sheet")
        if a.expect:
            conflicts.append("--expect")
        if a.out is not None:
            conflicts.append("--out")
        if a.label:
            conflicts.append("--label")
        if a.ocr:
            conflicts.append("--ocr")
        if a.captions:
            conflicts.append("--captions")
        if a.rects_only:
            conflicts.append("--rects-only")
        if a.guide:
            conflicts.append("--guide")
        if a.width is not None:
            conflicts.append("--width")
        if conflicts:
            joined = ", ".join(conflicts)
            ap.error(f"--preview cannot be combined with {joined}; run separate targeted QA and preview commands")
        proj, tl, path = load_project(a.project)
        print(f"timeline: {path}")
        try:
            render_start, render_end = resolve_preview_range(
                proj, tl, start=a.from_time, end=a.to_time
            )
            estimate = preview_estimate(
                proj, tl, fps=a.fps, start=render_start, end=render_end,
                resolution=a.resolution, native=a.native, no_grade=a.no_grade,
                allow_missing=a.allow_missing,
            )
        except (TypeError, ValueError) as exc:
            ap.error(str(exc))
        print(f"rendered range: {render_start:.3f}s -> {render_end:.3f}s")
        print(format_preview_estimate(estimate), end="")
        try:
            out = write_preview(proj, tl, a.preview, fps=a.fps, z=a.z,
                                start=render_start, end=render_end,
                                allow_missing=a.allow_missing, resolution=a.resolution,
                                native=a.native, cache=not a.no_cache, no_grade=a.no_grade,
                                announce=False, max_minutes=a.max_minutes)
        except PreviewCancelled:
            print("preview cancelled", file=sys.stderr)
            raise SystemExit(130) from None
        except PreviewTooSlow as exc:
            print(str(exc), file=sys.stderr)
            raise SystemExit(3) from None
        except FrameExtractionError as exc:
            ap.error(str(exc))
        print(f"  -> {out}")
        return
    if a.rects_only and a.captions:
        ap.error("--captions draws on the written frame, and --rects-only writes none")
    selectors = a.at_cuts or a.at_scenes or a.at_broll
    if not a.project or (not a.times and not selectors):
        ap.error("--project and --times or one of --at-cuts/--at-scenes/--at-broll are required")
    proj, tl, path = load_project(a.project)
    print(f"timeline: {path}")
    qa_out = a.out or "qa"
    os.makedirs(qa_out, exist_ok=True)
    expectations = parse_expect(a.expect)
    try:
        rendered = qa_sample_times(
            tl, proj, times=a.times, at_cuts=a.at_cuts,
            at_scenes=a.at_scenes, at_broll=a.at_broll, cut_window=a.cut_window,
        )
    except (TypeError, ValueError) as exc:
        ap.error(str(exc))
    if not rendered:
        ap.error("no QA sample times found")
    if not (a.rects_only or a.ocr or a.captions or expectations or a.allow_missing):
        sheet_path = None
        if a.sheet:
            sheet_path = a.sheet if os.path.isabs(a.sheet) else os.path.join(qa_out, a.sheet)
            os.makedirs(os.path.dirname(os.path.abspath(sheet_path)), exist_ok=True)
        with _PreviewRuntime():
            fast = write_simple_targeted(
                proj, tl, rendered, qa_out, sheet=sheet_path, labels=a.label,
                guides=a.guide, tile_w=a.width or 240, z=a.z,
            )
        if fast is not None:
            print_frames_summary(fast, qa_out)
            return
    failures = []
    tiles = []
    # An expectation whose timestamp is never rendered is a different failure from a
    # phrase that was looked for and missing. Printing it as the latter read like an
    # OCR miss and sent the last reader hunting for text that was never searched for.
    unchecked = sorted(t for t in expectations if not any(times_close(t, u) for u in rendered))
    cc = tl.get("canvas_config") or {}
    native_size = (int(cc.get("width") or 1080), int(cc.get("height") or 1920))
    with _PreviewRuntime():
        # Decode the finite set of native seam samples once per source. This keeps the
        # targeted path pixel-accurate at the timeline canvas size without launching one
        # ffmpeg process per cut; stills and unusual/VFR sources fall back to grab().
        print(f"targeted QA: preparing {len(rendered)} native samples; batched source decoding",
              flush=True)
        provider = _PreviewFrameProvider(proj, tl, rendered, native_size)
        content_start, content_end = content_edit_range(proj, tl)
        simple_target = simple_aroll_segments(proj, tl, content_start, content_end)
        simple_target = (simple_target
                         if simple_target and all(
                             any(row["timeline_start"] <= t < row["timeline_end"]
                                 for row in simple_target) for t in rendered)
                         else None)
        simple_target = (simple_target
                         if simple_target and all(row["path"] in provider.batch_paths
                                                  for row in simple_target)
                         else None)
        print(f"targeted QA: {len(rendered)} native samples ready", flush=True)
        for t in rendered:
            frame_reports = []
            if simple_target and a.z == "track":
                img, rows, reports, W, H = _render_simple_aroll_frame(
                    t, simple_target, provider, native_size)
                frame_reports.extend(reports)
            else:
                kwargs = {"frame_reports": frame_reports, "frame_provider": provider,
                          "no_grade": a.no_grade}
                if a.allow_missing:
                    kwargs["allow_missing"] = True
                img, rows, W, H = render(proj, tl, t, a.z, **kwargs)
            print(f"\n=== t={frame_name(t)}  z={a.z}  canvas {W}x{H}")
            report_extractions(t, frame_reports)
            for ti, sid, nm, rc in rows:
                if rc is None:
                    print(f"  trk{ti:<2} {sid} {nm}")
                else:
                    x, y, w, h = rc
                    print(f"  trk{ti:<2} {sid} {nm:<34} x{x}..{x+w} y{y}..{y+h}  {w}x{h}")
            if any(any(token in nm for token in FACE_DETAIL_TYPES) for _ti, _sid, nm, _rc in rows):
                metrics = face_detail_metrics(img)
                print(f"  face-detail  corner/centre {metrics['corner_centre_luma']:.3f}"
                      f"  edge {metrics['edge_contrast']:.4f}  (vignette/sharpen approx)")
            wanted = [p for et, phrases in expectations.items() if times_close(et, t) for p in phrases]
            if a.rects_only:
                # --rects-only skips the PNGs, never the assertions: this mode used to exit 0
                # with --expect on the command line having checked nothing at all. OCR needs a
                # file on disk, so give it a throwaway one rather than an output artefact.
                if wanted or a.ocr:
                    with tempfile.TemporaryDirectory(prefix="fqa-rects-") as td:
                        f = os.path.join(td, "frame.png")
                        img.convert("RGB").save(f, compress_level=1)
                        report_frame(f, t, wanted, a.ocr, a.languages, failures)
                continue
            d = ImageDraw.Draw(img)
            for g in a.guide:
                d.line([0, g, W, g], fill=(255, 0, 0, 255), width=4)
                d.text((14, g + 8), f"y={g:g}", fill=(255, 90, 90, 255))
            f = os.path.join(qa_out, f"t{frame_name(t)}.png")
            img.convert("RGB").save(f, compress_level=1)
            print(f"  -> {f}")
            if a.ocr or wanted:
                report_frame(f, t, wanted, a.ocr, a.languages, failures)
            if a.captions:                                       # after the reading: --expect asks what the picture shows
                words = draw_captions(proj, tl, t, f)
                print(f"  caption: {' '.join(words)}" if words else "  caption: none at this time")
            tiles.append((f, a.label[len(tiles)] if len(tiles) < len(a.label) else f"t={frame_name(t)}"))

    if a.sheet and tiles:
        out = a.sheet if os.path.isabs(a.sheet) else os.path.join(qa_out, a.sheet)
        print(f"\n  -> {contact_sheet(tiles, out, a.width or 240, cols=qa_sheet_columns(len(tiles)))}")
    if tiles:
        print_frames_summary(tiles, qa_out)
        if a.captions:
            print("captions: drawn by ffmpeg at their place and size; CapCut draws them itself, so its look can differ")

    if failures or unchecked:
        print(f"\n{len(failures) + len(unchecked)} expectation(s) failed:")
        for t in unchecked:
            print(f"  t={t:g}  NOT CHECKED — no such timestamp in --times")
        for t, phrase in failures:
            print(f"  t={t:g}  {phrase!r} is not on screen")
        sys.exit(1)


def preview_times(duration_s, fps=6):
    """CFR input timestamps that ffmpeg can encode without overrunning the range."""
    if duration_s <= 0 or fps <= 0:
        return []
    count = max(1, math.floor(float(duration_s) * float(fps) + 1e-9))
    return [round(index / float(fps), 6) for index in range(count)]


def atempo_chain(speed):
    """ffmpeg atempo is 0.5..100; chain for the rest. None if ~1x."""
    if speed <= 0:
        raise ValueError("speed must be positive")
    if abs(speed - 1.0) < 1e-3:
        return None
    parts, s = [], float(speed)
    while s > 100:
        parts.append("atempo=100")
        s /= 100.0
    while s < 0.5:
        parts.append("atempo=0.5")
        s /= 0.5
    parts.append(f"atempo={s:.6f}")
    return ",".join(parts)


def principal_video_track(tl):
    """Gapless video track that starts at 0 and spans most of the timeline, else the longest."""
    total = (tl.get("duration") or 0)
    scored = []
    longest = None
    for i, tr in enumerate(tl.get("tracks") or []):
        if tr.get("type") != "video":
            continue
        segs = sorted(tr.get("segments") or [], key=lambda s: s["target_timerange"]["start"])
        if not segs:
            continue
        span = (segs[-1]["target_timerange"]["start"] + segs[-1]["target_timerange"]["duration"]
                - segs[0]["target_timerange"]["start"])
        if longest is None or span > longest[0]:
            longest = (span, i, tr, segs)
        cursor = segs[0]["target_timerange"]["start"]
        gap = False
        for s in segs:
            if s["target_timerange"]["start"] - cursor > 20_000:
                gap = True
                break
            cursor = s["target_timerange"]["start"] + s["target_timerange"]["duration"]
        if gap or segs[0]["target_timerange"]["start"] > 20_000:
            continue
        if total and span < total * 0.9:
            continue
        scored.append((span, i, tr, segs))
    if scored:
        scored.sort(reverse=True)
        return scored[0][1], scored[0][2], scored[0][3]
    if longest:
        return longest[1], longest[2], longest[3]
    return None, None, []


def _read_created(project_dir):
    if not project_dir:
        return {}
    path = os.path.join(os.fspath(project_dir), ".capcutctl", "created.json")
    try:
        with open(path) as handle:
            value = json.load(handle)
        return value if isinstance(value, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _draft_seconds(value):
    """Convert a CapCut microsecond timestamp to seconds."""
    return float(value or 0) / 1e6


def _segment_seconds(segment):
    timerange = segment.get("target_timerange") or {}
    start = _draft_seconds(timerange.get("start"))
    duration = _draft_seconds(timerange.get("duration"))
    return start, max(0.0, duration), start + max(0.0, duration)


CONTENT_RANGE_ENV = "CAPCUTCTL_CONTENT_RANGE_US"
CONTENT_END_AGREEMENT_S = 0.05


def _content_range_override(parked_start, draft_end):
    """The edit range Node computed (``start,end`` in microseconds), clamped, or None."""
    raw = os.environ.get(CONTENT_RANGE_ENV)
    if not raw:
        return None
    try:
        start_us, end_us = (float(part) for part in raw.split(","))
    except ValueError:
        return None
    if not (math.isfinite(start_us) and math.isfinite(end_us)) or end_us <= 0:
        return None
    start, end = max(0.0, start_us / 1_000_000), end_us / 1_000_000
    if parked_start is not None:
        start, end = min(start, parked_start), min(end, parked_start)
    if draft_end > 0:
        end = min(end, draft_end)
    return (start, max(start, end)) if end > 0 else None


def content_edit_range(project_dir, tl):
    """Return the real ``(start, end)`` edit range, excluding parked template clips.

    Node owns the range: ``preview``, ``qa --project`` and ``xray --project`` pass the live
    ``contentEndUs`` in ``CAPCUTCTL_CONTENT_RANGE_US`` and it wins. Run standalone, the
    maximum eligible segment end before the parked start is primary. ``created.json``'s
    ``contentEnd`` is a write-time snapshot that goes stale on every later edit (cutting the
    CTA, or rendering dead parked material), so it is used only when it agrees with the scan.
    """
    created = _read_created(project_dir)
    preserved = created.get("preserved") or {}
    parked_start = None
    if preserved.get("start") is not None:
        parked_start = _draft_seconds(preserved.get("start"))
        if parked_start <= 0:
            parked_start = None
    draft_end = _draft_seconds(tl.get("duration"))
    override = _content_range_override(parked_start, draft_end)
    if override is not None:
        return override

    eligible_ends = []
    starts = []
    for track in tl.get("tracks") or []:
        if track.get("type") != "video":
            continue
        for segment in track.get("segments") or []:
            start, _duration, segment_end = _segment_seconds(segment)
            if parked_start is not None and start >= parked_start - 1e-6:
                continue
            if segment_end > start:
                starts.append(max(0.0, start))
                eligible_ends.append(min(segment_end, parked_start)
                                     if parked_start is not None else segment_end)

    # The first eligible segment is often a short intro or an overlay. Take the maximum, then
    # apply the parked and draft clamps below.
    end = max(eligible_ends, default=0.0)
    recorded_end = created.get("contentEnd")
    if recorded_end is not None:
        recorded = _draft_seconds(recorded_end)
        if recorded > 0 and abs(recorded - end) <= CONTENT_END_AGREEMENT_S:
            end = recorded

    if parked_start is not None:
        end = min(end, parked_start)
    if end <= 0:
        end = min(draft_end, parked_start) if parked_start is not None else draft_end
    if draft_end > 0:
        end = min(end, draft_end)
    recorded_start = created.get("contentStart")
    start = _draft_seconds(recorded_start) if recorded_start is not None else (min(starts) if starts else 0.0)
    if parked_start is not None:
        start = min(start, parked_start)
    return max(0.0, start), max(0.0, end)


def resolve_preview_range(project_dir, tl, start=None, end=None):
    """Resolve optional preview bounds against the content range and validate them."""
    content_start, content_end = content_edit_range(project_dir, tl)
    start = content_start if start is None else float(start)
    end = content_end if end is None else float(end)
    if not np.isfinite(start) or not np.isfinite(end) or start < 0 or end < 0:
        raise ValueError("preview range must be finite and nonnegative")
    draft_end = _draft_seconds(tl.get("duration"))
    if draft_end > 0 and end > draft_end + 1e-6:
        raise ValueError(f"preview --to {end:g}s exceeds draft duration {draft_end:g}s")
    if end <= start:
        raise ValueError(f"preview range must have --to greater than --from ({start:g}..{end:g})")
    return start, end


def _content_segments(tl, content_end):
    """Yield ``(track_index, track, segment, start, end)`` before the parts bin."""
    for track_index, track in enumerate(tl.get("tracks") or []):
        if track.get("type") != "video":
            continue
        segments = sorted(track.get("segments") or [],
                          key=lambda s: (_segment_seconds(s)[0], str(s.get("id", ""))))
        for segment in segments:
            start, duration, segment_end = _segment_seconds(segment)
            if duration <= 0 or start >= content_end - 1e-6 or segment_end <= 0:
                continue
            yield track_index, track, segment, max(0.0, start), min(content_end, segment_end)


def _content_track_index(tl, content_end):
    """Choose the principal visual track using only the actual content range."""
    candidates = []
    entries = {}
    for index, track, segment, start, end in _content_segments(tl, content_end):
        entries.setdefault(index, []).append((track, segment, start, end))
    for index, values in entries.items():
        track = values[0][0]
        covered = sum(max(0.0, end - start) for _track, _segment, start, end in values)
        segments = [segment for _track, segment, _start, _end in values]
        if not segments:
            continue
        name = str(track.get("name") or "").lower()
        hint = int(any(word in name for word in ("content", "principal", "talk", "face", "a-roll", "aroll")))
        candidates.append((covered, hint, -index, index))
    if not candidates:
        return None
    return max(candidates)[-1]


def _material_index(tl):
    return {material_id: material for material_id, (_kind, material) in _typed_material_index(tl).items()}


def _typed_material_index(tl):
    """Index material refs with their CapCut collection kind as well as their value."""
    index = {}
    for kind, values in (tl.get("materials") or {}).items():
        if not isinstance(values, list):
            continue
        for material in values:
            if isinstance(material, dict) and material.get("id"):
                index[material["id"]] = (kind, material)
    return index


def _is_broll(track, segment, material):
    """Recognise B-roll while ignoring generated plates, rings, and endcards."""
    track_name = str(track.get("name") or "").lower()
    desc = str(segment.get("desc") or "").lower()
    path = str((material or {}).get("path") or "").lower()
    # `layout.screen` makes the recording itself a visible B-roll layer. Its frame, pip,
    # ring, and blur plates use the same layout namespace but are compositor helpers.
    if desc == "layout:screen-recording":
        return True
    helper = ("layout:" in desc or "endcard" in desc or "signature" in desc
              or "polish" in desc or "background" in desc or "ring" in desc
              or "seam" in desc)
    if helper:
        return False
    if "broll" in track_name or "b-roll" in track_name:
        return True
    if desc.startswith(("broll:", "b-roll:", "screen:")):
        return True
    return any(token in path for token in ("screen_recording", "screen-recording", "gameplay"))


def parse_times(value):
    """Parse the existing comma-separated ``--times`` form."""
    if value is None:
        return []
    times = []
    for raw in str(value).split(","):
        raw = raw.strip()
        if not raw:
            continue
        try:
            time = float(raw)
        except ValueError as exc:
            raise ValueError(f"bad QA timestamp {raw!r}") from exc
        if not np.isfinite(time) or time < 0:
            raise ValueError(f"bad QA timestamp {raw!r}")
        times.append(time)
    return times


def merge_sample_times(*groups):
    """Merge sample sources, sort them, and remove only exact-time duplicates."""
    values = []
    for group in groups:
        if group is None:
            continue
        values.extend(float(value) for value in group)
    result = []
    for value in sorted(values):
        value = round(value, 6)
        if not result or abs(value - result[-1]) > 1e-6:
            result.append(value)
    return result


def qa_sample_times(tl, project_dir=None, times=None, at_cuts=False,
                    at_scenes=False, at_broll=False, cut_window=None):
    """Build deterministic QA samples from explicit times and semantic selectors.

    Cuts are every visual segment start, scenes are the midpoint of principal
    track segments, and B-roll samples are the midpoint of each B-roll segment.
    All derived samples stop at the recorded content end, so the parked template
    never appears unless a caller explicitly supplies it via ``--times`` or
    ``--to``.
    """
    explicit = parse_times(times) if isinstance(times, str) else list(times or [])
    if not (at_cuts or at_scenes or at_broll):
        return merge_sample_times(explicit)
    _content_start, content_end = content_edit_range(project_dir, tl)
    derived = []
    principal = _content_track_index(tl, content_end)
    materials = _material_index(tl)
    if at_cuts:
        try:
            frame_period = 1.0 / float(tl.get("fps") or 30)
        except (TypeError, ValueError):
            frame_period = _DEFAULT_FRAME_PERIOD
        offset = frame_period if cut_window is None else float(cut_window)
        if not np.isfinite(offset) or offset <= 0:
            raise ValueError("--cut-window must be finite and greater than zero")
        for _index, _track, _segment, start, _end in _content_segments(tl, content_end):
            if start <= _content_start + 1e-6:
                # There is no frame before t=0; retain the opening proof frame and sample
                # the first frame after it below when it is inside the edit.
                derived.append(start)
            else:
                derived.extend((max(_content_start, start - offset),
                                min(content_end - _FRAME_EPS, start + offset)))
    if at_scenes and principal is not None:
        for index, _track, _segment, start, end in _content_segments(tl, content_end):
            if index == principal:
                derived.append(start + (end - start) / 2.0)
    if at_broll:
        for index, track, segment, start, end in _content_segments(tl, content_end):
            if index != principal and _is_broll(track, segment, materials.get(segment.get("material_id"))):
                derived.append(start + (end - start) / 2.0)
    return merge_sample_times(explicit, derived)


def parse_preview_resolution(value):
    """Parse a proxy bound such as ``360x640`` without silently changing aspect ratio."""
    if value is None:
        return None
    text = str(value).strip().lower()
    match = re.fullmatch(r"(\d+)x(\d+)", text)
    if not match:
        raise ValueError(f"preview resolution must be WIDTHxHEIGHT, got {value!r}")
    width, height = (int(part) for part in match.groups())
    if width < 2 or height < 2:
        raise ValueError("preview resolution must be at least 2x2")
    return width, height


def _even(value):
    return max(2, int(value) - (int(value) % 2))


def preview_dimensions(tl, resolution=None, native=False):
    """Return the actual proxy canvas, preserving the timeline's aspect ratio."""
    canvas = tl.get("canvas_config") or {}
    native_width = int(canvas.get("width") or 1080)
    native_height = int(canvas.get("height") or 1920)
    if native:
        return _even(native_width), _even(native_height)
    bounds = parse_preview_resolution(resolution) or _DEFAULT_PREVIEW_BOUNDS
    scale = min(bounds[0] / native_width, bounds[1] / native_height, 1.0)
    return _even(round(native_width * scale)), _even(round(native_height * scale))


def _json_fingerprint(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()
    return hashlib.sha256(encoded).hexdigest()


def _media_fingerprint(project_dir, tl):
    rows = []
    seen = set()
    for values in (tl.get("materials") or {}).values():
        if not isinstance(values, list):
            continue
        for material in values:
            if not isinstance(material, dict):
                continue
            raw = material.get("path")
            if not isinstance(raw, str) or raw in seen:
                continue
            seen.add(raw)
            resolved = resolve(project_dir, raw)
            try:
                stat = os.stat(resolved)
                rows.append({"path": raw, "size": stat.st_size, "mtime_ns": stat.st_mtime_ns})
            except OSError:
                rows.append({"path": raw, "missing": True})
    return rows


def content_fingerprint(project_dir, tl):
    """Fingerprint draft JSON plus media identity, without hashing multi-GB recordings."""
    return _json_fingerprint({"timeline": tl, "media": _media_fingerprint(project_dir, tl)})


def preview_cache_key(project_dir, tl, start, end, fps, resolution, native=False, z="track",
                      no_grade=False, allow_missing=False, mode=None):
    """Stable cache key for one rendered preview request."""
    width, height = preview_dimensions(tl, resolution, native)
    return _json_fingerprint({
        "compositor": _PREVIEW_COMPOSITOR_VERSION,
        "content": content_fingerprint(project_dir, tl),
        "range": [round(float(start), 6), round(float(end), 6)],
        "fps": round(float(fps), 6),
        "resolution": [width, height],
        "z": z,
        "no_grade": bool(no_grade),
        "allow_missing": bool(allow_missing),
        "mode": mode,
    })


def preview_cache_path(project_dir, key):
    return os.path.join(project_dir, ".capcutctl", "preview-cache", f"{key}.mp4")


def _identity_clip(segment, materials=None, typed_materials=None):
    clip = segment.get("clip") or {}
    scale = clip.get("scale") or {}
    transform = clip.get("transform") or {}
    def close(value, target):
        return abs(float(value) - target) <= 1e-6
    try:
        refs = segment.get("extra_material_refs") or []
        visual_refs = []
        for ref in refs:
            kind, material = ((typed_materials or {}).get(ref, (None, (materials or {}).get(ref, {}))))
            material = material or {}
            material_type = material.get("type")
            # CapCut attaches several no-op bookkeeping records to every clip. The
            # compositor only changes pixels for the visual collections below; retaining
            # those records would incorrectly disable the fast A-roll path on real drafts.
            if kind in {"speeds", "audio_fades", "placeholder_infos", "canvases",
                        "sound_channel_mappings", "material_colors", "loudnesses",
                        "vocal_separations"} or material_type in {
                            "audio_fade", "speed", "placeholder_info", "canvas_color",
                            "none", "vocal_separation",
                        }:
                continue
            if (kind in {"video_effects", "masks", "common_mask", "effects"}
                    or material.get("name") == "Blur" or material_type in ADJUST_TYPES):
                visual_refs.append(ref)
        return (close(scale.get("x", 1), 1) and close(scale.get("y", 1), 1)
                and close(transform.get("x", 0), 0) and close(transform.get("y", 0), 0)
                and close(clip.get("rotation", 0), 0)
                and close(segment.get("alpha", clip.get("alpha", 1)), 1)
                and not any((clip.get("flip") or {}).values())
                and not segment.get("reverse", False)
                and not visual_refs
                and not segment.get("enable_video_mask", False)
                and not segment.get("common_keyframes")
                and not segment.get("keyframe_refs"))
    except (TypeError, ValueError):
        return False


def simple_aroll_segments(project_dir, tl, start, end):
    """Return a concat-safe A-roll EDL, or ``None`` for a composited timeline."""
    _content_start, content_end = content_edit_range(project_dir, tl)
    principal = _content_track_index(tl, content_end)
    if principal is None:
        return None
    entries = list(_content_segments(tl, content_end))
    principal_entries = [entry for entry in entries
                         if entry[0] == principal and entry[4] > start and entry[3] < end]
    other_video = [entry for entry in entries
                   if entry[0] != principal and entry[4] > start and entry[3] < end]
    if not principal_entries or other_video:
        return None
    if any(track.get("type") in ("audio", "adjust") and track.get("segments")
           for track in tl.get("tracks") or []):
        return None
    typed_materials = _typed_material_index(tl)
    materials = {material_id: material for material_id, (_kind, material) in typed_materials.items()}
    selected = []
    cursor = start
    for _index, _track, segment, seg_start, seg_end in sorted(principal_entries, key=lambda row: row[3]):
        overlap_start = max(start, seg_start)
        overlap_end = min(end, seg_end)
        if overlap_end <= overlap_start:
            continue
        if overlap_start > cursor + 1e-4 or not _identity_clip(segment, materials, typed_materials):
            return None
        material = materials.get(segment.get("material_id"))
        media_path, error = _material_path(project_dir, material)
        if error or not media_path or media_path.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif")):
            return None
        src_start, src_duration = source_span(segment)
        target_duration = seg_end - seg_start
        if src_duration <= 0 or target_duration <= 0:
            return None
        speed = src_duration / target_duration
        selected.append({
            "segment": segment,
            "path": media_path,
                "timeline_start": overlap_start,
                "timeline_end": overlap_end,
                "track_index": principal,
                "source_start": src_start + (overlap_start - seg_start) * speed,
            "source_duration": (overlap_end - overlap_start) * speed,
            "target_duration": overlap_end - overlap_start,
            "speed": speed,
        })
        cursor = overlap_end
    if not selected or cursor < end - 1e-4:
        return None
    return selected


def preview_mode(project_dir, tl, start, end):
    return "a-roll-concat" if simple_aroll_segments(project_dir, tl, start, end) else "compositor-stream"


def preview_estimate(project_dir, tl, fps=6, start=None, end=None, resolution=None, native=False,
                     z="track", no_grade=False, allow_missing=False):
    """Describe the bounded work before any decoder or encoder starts."""
    try:
        fps = float(fps)
    except (TypeError, ValueError) as exc:
        raise ValueError("preview FPS must be finite and greater than zero") from exc
    if not np.isfinite(fps) or fps <= 0:
        raise ValueError("preview FPS must be finite and greater than zero")
    render_start, render_end = resolve_preview_range(project_dir, tl, start, end)
    width, height = preview_dimensions(tl, resolution, native)
    duration = render_end - render_start
    frames = len(preview_times(duration, fps))
    mode = preview_mode(project_dir, tl, render_start, render_end)
    return {
        "range": {"start": render_start, "end": render_end, "duration": duration},
        "fps": fps,
        "frames": frames,
        "frameCount": frames,
        "resolution": {"width": width, "height": height},
        "mode": mode,
        "temporary": "streamed rawvideo; no per-frame PNGs; bounded audio workspace",
        "cache": "fingerprinted project preview cache" if not allow_missing else "disabled for degraded media",
        "z": z,
        "graded": not no_grade,
    }


def format_preview_estimate(estimate):
    r = estimate["range"]
    size = estimate["resolution"]
    return ("preview preflight:\n"
            f"  range: {r['start']:.3f}s -> {r['end']:.3f}s ({r['duration']:.3f}s)\n"
            f"  output: {size['width']}x{size['height']} @ {estimate['fps']:g}fps\n"
            f"  frames: {estimate['frames']} CFR frames\n"
            f"  mode: {estimate['mode']}\n"
            f"  temp: {estimate['temporary']}\n")


_PROGRESS_SAID = {}      # run -> (tenth of the way, seconds) of its last line


def _emit_preview_progress(callback, completed, total, started):
    _check_preview_budget(completed, total, started)
    elapsed = max(0.0, time.monotonic() - started)
    eta = (elapsed * (total - completed) / completed) if completed else None
    if callback is not None:
        callback(completed, total, elapsed, eta)
        return
    # A line for each tenth of the way, or after 10 s without one: a line for each frame is 33,000 letters.
    tenth = 10 if total <= 0 else completed * 10 // total
    last_tenth, last_time = _PROGRESS_SAID.get(started, (-1, 0.0))
    if tenth == last_tenth and elapsed - last_time < 10:
        return
    _PROGRESS_SAID[started] = (tenth, elapsed)
    percent = 100 if total <= 0 else round(completed * 100 / total)
    eta_text = "--" if eta is None else f"{eta:.1f}s"
    print(f"preview {completed}/{total} ({percent}%) elapsed {elapsed:.1f}s ETA {eta_text}", flush=True)


def _atomic_copy(source, destination):
    destination = os.path.abspath(destination)
    os.makedirs(os.path.dirname(destination) or ".", exist_ok=True)
    if os.path.abspath(source) == destination:
        return destination
    fd, temporary = tempfile.mkstemp(prefix=".capcutctl-copy-", dir=os.path.dirname(destination))
    try:
        with os.fdopen(fd, "wb") as output, open(source, "rb") as input_file:
            shutil.copyfileobj(input_file, output)
        os.replace(temporary, destination)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary)
    return destination


def _probe_video_info(path):
    """Return source dimensions/fps/audio presence, or ``None`` when probing fails."""
    try:
        result = _run_command([
            "ffprobe", "-v", "error", "-show_streams", "-of", "json", path,
        ], check=False, capture_output=True, text=True)
        if result.returncode:
            return None
        data = json.loads(result.stdout or "{}")
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return None
    streams = data.get("streams") or []
    video = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    if not video:
        return None
    try:
        width = int(video["width"])
        height = int(video["height"])
    except (KeyError, TypeError, ValueError):
        return None
    fps = None
    rate = str(video.get("avg_frame_rate") or video.get("r_frame_rate") or "")
    if "/" in rate:
        numerator, denominator = rate.split("/", 1)
        try:
            fps = float(numerator) / float(denominator)
        except (TypeError, ValueError, ZeroDivisionError):
            fps = None
    # Rendered mograph graphics are ProRes 4444 with alpha; decoding them as rgb24 would
    # composite a black box over the picture instead of the graphic.
    pix_fmt = str(video.get("pix_fmt") or "")
    return {"width": width, "height": height, "fps": fps, "audio": any(
        stream.get("codec_type") == "audio" for stream in streams
    ), "alpha": pix_fmt.startswith(("yuva", "rgba", "argb", "bgra", "abgr", "gbrap", "ya")),
        "premultiplied": video.get("codec_name") == "prores" and pix_fmt.startswith("yuva")}


def _preview_decode_options():
    """Use Apple's decoder when this ffmpeg build exposes it; return [] elsewhere."""
    global _PREVIEW_HWACCEL
    if _PREVIEW_HWACCEL is not None:
        return _PREVIEW_HWACCEL
    _PREVIEW_HWACCEL = []
    if sys.platform != "darwin":
        return _PREVIEW_HWACCEL
    try:
        result = _run_command(
            ["ffmpeg", "-hide_banner", "-hwaccels"],
            check=False, capture_output=True, text=True,
        )
        available = f"{result.stdout or ''}\n{result.stderr or ''}"
        if "videotoolbox" in available:
            _PREVIEW_HWACCEL = ["-hwaccel", "videotoolbox"]
    except OSError:
        pass
    return _PREVIEW_HWACCEL


def _source_preview_dimensions(info, output_size):
    """Keep batch-decoded source frames small while retaining their original aspect ratio."""
    if not info or not info.get("width") or not info.get("height"):
        return None
    width, height = info["width"], info["height"]
    max_width, max_height = output_size
    scale = min(max_width / width, max_height / height, 1.0)
    return _even(round(width * scale)), _even(round(height * scale))


def _preview_requests(project_dir, tl, times):
    """Collect unique source timestamps needed by a compositor preview."""
    materials = _material_index(tl)
    requests = OrderedDict()
    for timeline_time in times:
        us = int(float(timeline_time) * 1e6)
        for track in tl.get("tracks") or []:
            if track.get("type") != "video":
                continue
            for segment in track.get("segments") or []:
                timerange = segment.get("target_timerange") or {}
                try:
                    seg_start = int(timerange["start"])
                    seg_end = seg_start + int(timerange["duration"])
                except (KeyError, TypeError, ValueError):
                    continue
                if not seg_start <= us < seg_end:
                    continue
                media, error = _material_path(project_dir, materials.get(segment.get("material_id")))
                if error or not media or media.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
                    continue
                requested = round(source_time(segment, float(timeline_time)), 6)
                requests.setdefault(media, [])
                if requested not in requests[media]:
                    requests[media].append(requested)
    return requests


def _decode_batch(path, requests, output_size, timeline_fps):
    """Decode requested source frames through one ffmpeg process and no frame files."""
    if not requests:
        return {}
    ordered = sorted({float(value) for value in requests})
    info = _probe_video_info(path)
    source_size = _source_preview_dimensions(info, output_size)
    if source_size is None:
        return {}
    source_fps = info.get("fps") or timeline_fps or 30
    try:
        period = 1.0 / float(source_fps)
    except (TypeError, ValueError, ZeroDivisionError):
        period = _DEFAULT_FRAME_PERIOD
    period = max(period, 1e-4)
    # The windows are half-open and narrower than one source frame. For ordinary CFR media
    # that yields exactly one output per requested timestamp while still tolerating a request
    # between two source frames. If a VFR source violates that contract, the caller falls back
    # to the accurate single-frame path rather than silently shifting all later requests.
    seek_start = max(0.0, ordered[0] - _SEEK_PREROLL)
    windows = []
    half = period * 0.49
    for requested in ordered:
        lo = max(0.0, requested - seek_start - half)
        hi = requested - seek_start + half
        windows.append(f"between(t\\,{lo:.9f}\\,{hi:.9f})")
    selector = "+".join(windows)
    vf = f"select='{selector}',showinfo,scale={source_size[0]}:{source_size[1]}:flags=fast_bilinear"
    decode_options = _preview_decode_options()
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "info", "-nostdin", *decode_options,
        "-ss", f"{seek_start:.9f}", "-i", path, "-t",
        f"{ordered[-1] - seek_start + half + period:.9f}",
        "-vf", vf, "-an", "-sn", "-fps_mode", "vfr", "-f", "rawvideo",
        "-pix_fmt", "rgba" if info.get("alpha") else "rgb24", "-",
    ]
    mode, channels = ("RGBA", 4) if info.get("alpha") else ("RGB", 3)
    # A file keeps showinfo from filling a stderr pipe while stdout streams raw frames.
    frame_bytes = source_size[0] * source_size[1] * channels
    images = []
    with tempfile.TemporaryFile() as log:
        process = _start_process(command, stdout=subprocess.PIPE, stderr=log)
        try:
            while True:
                _check_preview_cancelled()
                data = process.stdout.read(frame_bytes)
                if not data:
                    break
                while len(data) < frame_bytes:
                    rest = process.stdout.read(frame_bytes - len(data))
                    if not rest:
                        break
                    data += rest
                if len(data) != frame_bytes:
                    break
                images.append(_capcut_alpha(Image.frombytes(mode, source_size, data).convert("RGBA"), path))
            return_code = process.wait()
            log.seek(0)
            timing = _batch_timing(log.read().decode(errors="replace"), ordered, seek_start, source_fps)
        finally:
            if process.stdout is not None:
                process.stdout.close()
            if _ACTIVE_PREVIEW is not None:
                _ACTIVE_PREVIEW.discard(process)
    _check_preview_cancelled()
    if return_code != 0 or len(images) != len(ordered) or timing is None:
        if decode_options:
            # VideoToolbox can legally drop a frame at a seek boundary on some HEVC
            # builds. Retry the same bounded window in software rather than falling all
            # the way back to one ffmpeg process per sample.
            global _PREVIEW_HWACCEL
            _PREVIEW_HWACCEL = []
            return _decode_batch(path, requests, output_size, timeline_fps)
        return {}
    return {
        (path, round(requested, 6)): FrameSample(
            image=image,
            requested_pts=requested,
            delivered_pts=delivered,
            frame_period=actual_period,
            method="preview-batch",
        )
        for requested, image, (delivered, actual_period) in zip(ordered, images, timing, strict=True)
    }


class _PreviewFrameProvider:
    """Serve low-resolution batch frames to the compositor, with an accurate fallback."""

    def __init__(self, project_dir, tl, times, output_size):
        self.project_dir = project_dir
        self.tl = tl
        self.output_size = output_size
        self.frames = {}
        self.source_sizes = {}
        self.batch_paths = set()
        self.fallbacks = 0     # pictures served by the slow path: one ffmpeg each, in grab()
        self.slow_files = set()
        for path, requests in _preview_requests(project_dir, tl, times).items():
            info = _probe_video_info(path)
            self.source_sizes[path] = _source_preview_dimensions(info, output_size)
            decoded = _decode_batch(path, requests, output_size, tl.get("fps"))
            if decoded:
                self.frames.update(decoded)
                self.batch_paths.add(path)

    def __call__(self, path, timeline_time):
        key = (path, round(float(timeline_time), 6))
        sample = self.frames.get(key)
        if sample is not None:
            return _copy_sample(sample)
        size = self.source_sizes.get(path)
        self.fallbacks += 1
        self.slow_files.add(os.path.basename(path))
        return grab(path, timeline_time, return_info=True, fps=self.tl.get("fps"), size=size)


def _render_simple_aroll_frame(t, segments, provider, output_size):
    """Render an identity A-roll sample without rescanning the whole timeline."""
    row = next((item for item in segments
                if item["timeline_start"] <= t < item["timeline_end"]), None)
    if row is None:
        raise FrameExtractionError(f"render t={float(t):g}s: no A-roll segment covers the sample")
    sample = provider(row["path"], source_time(row["segment"], t))
    image = sample.image if isinstance(sample, FrameSample) else sample
    report = [(row["path"], sample)] if isinstance(sample, FrameSample) else []
    width, height = output_size
    clip = row["segment"].get("clip") or {}
    if image.size == output_size:
        canvas = image.copy().convert("RGBA")
        rect = (0, 0, width, height)
    else:
        canvas = Image.new("RGBA", output_size, (0, 0, 0, 255))
        rect = place(canvas, image, clip, width, height)
    segment_id = str(row["segment"].get("id") or "<unnamed>")[:8]
    label = os.path.basename(row["path"])[:34]
    return canvas, [(row["track_index"], segment_id, label, rect)], report, width, height


def _encoder_failed(return_code, said):
    """ffmpeg's own last words. A traceback with its command line says nothing."""
    words = [line.strip() for line in said if line.strip()][-3:]
    return FrameExtractionError(f"preview: ffmpeg failed (exit {return_code}): {' | '.join(words) or 'it gave no reason'}")


def _run_progress_encoder(command, total_frames, fps, started, callback):
    """Run a filter-graph encoder while translating ffmpeg progress into preview progress."""
    process = _start_process(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    last = 0
    said = deque(maxlen=20)
    heartbeat = time.monotonic()
    if _ACTIVE_PREVIEW is not None:
        _ACTIVE_PREVIEW.begin_frames()

    def note(raw_line):
        nonlocal last
        line = raw_line.decode(errors="replace") if isinstance(raw_line, bytes) else raw_line
        if not line.startswith(("out_time_us=", "out_time_ms=")):
            if not re.match(r"\w+=", line):            # ffmpeg's report is NAME=value; the rest is a complaint
                said.append(line)
            return
        try:
            seconds = float(line.split("=", 1)[1]) / 1e6      # its legacy out_time_ms is also microseconds
        except ValueError:                                      # "N/A" before the first frame
            return
        completed = min(total_frames, max(last, math.floor(seconds * float(fps) + 1e-6)))
        if completed > last:
            last = completed
            _emit_preview_progress(callback, completed, total_frames, started)

    try:
        while process.poll() is None:
            _check_preview_cancelled()
            _check_preview_budget(last, total_frames, started)
            try:
                ready, _writeable, _exceptional = select.select([process.stderr], [], [], 0.5)
            except (OSError, ValueError):
                ready = [process.stderr]
            if ready and (raw_line := process.stderr.readline()):
                note(raw_line)
            now = time.monotonic()
            if now - heartbeat >= 1.0 and process.poll() is None:
                _emit_preview_progress(callback, last, total_frames, started)
                heartbeat = now
        for raw_line in process.stderr:
            note(raw_line)
        process.stderr.close()
        return_code = process.wait()
    except BaseException:
        _terminate_process(process)
        raise
    finally:
        if _ACTIVE_PREVIEW is not None:
            _ACTIVE_PREVIEW.discard(process)
    _check_preview_cancelled()
    if return_code != 0:
        raise _encoder_failed(return_code, said)
    _emit_preview_progress(callback, total_frames, total_frames, started)


def _volume_keys(segment, strict=True):
    """[(source_us, gain)] of a segment's KFTypeVolume keys, or None when it has none.

    CapCut's volume keys are absolute gain that REPLACE the static volume (preset
    volume-keyframes.json), in absolute source microseconds. Only straight 'Line'
    segments are rendered exactly; a strict caller refuses any other curve, a preview
    draws it as straight lines.
    """
    keys = []
    for block in segment.get("common_keyframes") or []:
        if block.get("property_type") != "KFTypeVolume":
            continue
        for key in block.get("keyframe_list") or []:
            curve = key.get("curveType", "Line")
            if curve not in ("Line", 0, None) and strict:
                raise FrameExtractionError(
                    f"volume keyframe curve {curve!r} on {segment.get('id')} needs native playback measurement")
            keys.append((float(key["time_offset"]), float((key.get("values") or [0])[0])))
    # By time only: two keys on one instant are a step, in the order they were written.
    return sorted(keys, key=lambda k: k[0]) or None


def _volume_expr(keys, source_start):
    """ffmpeg `volume` for piecewise-linear keys, with t in seconds from `source_start`.

    A flat sum of clipped ramps rather than nested ifs, so a long duck stays one level deep.
    """
    if len({value for _, value in keys}) == 1:
        return f"volume={keys[0][1]:.9g}"
    points = [(us / 1e6 - source_start, value) for us, value in keys]
    terms = [f"{points[0][1]:.9g}"]
    for (ta, va), (tb, vb) in pairwise(points):
        if vb == va:
            continue
        ramp = f"gte(t,{ta:.9f})" if tb <= ta else f"clip((t{-ta:+.9f})/{tb - ta:.9f},0,1)"
        terms.append(f"{vb - va:+.9g}*{ramp}")
    return f"volume='{''.join(terms)}':eval=frame"


def _audio_filters(segment, materials, speed, offset=0.0, strict=True):
    """Shared gain/fades in clip time, after speed and before preview-range placement.

    `offset` is clip time (seconds after the segment's target start) where the slice
    begins; volume keys are evaluated before atempo, while t is still source time.
    """
    keys = _volume_keys(segment, strict)
    filters = []
    if keys:
        filters.append(_volume_expr(keys, source_span(segment)[0] + offset * speed))
    filters += [value for value in (atempo_chain(speed),) if value]
    volume = segment.get("volume")
    if volume is not None and not keys:
        filters.append(f"volume={float(volume):.6f}")
    fade = next((materials[ref] for ref in segment.get("extra_material_refs") or []
                 if materials.get(ref, {}).get("type") == "audio_fade"), None)
    if fade:
        duration = segment["target_timerange"]["duration"] / 1e6
        # A bounded preview can begin inside a fade. Evaluate at the original clip
        # offset, then restore zero-based timestamps for concat/delay placement.
        filters.append(f"asetpts=PTS-STARTPTS+{offset:.9f}/TB")
        for kind in ("in", "out"):
            length = min(duration, max(0.0, float(fade.get(f"fade_{kind}_duration") or 0) / 1e6))
            if length > 0:
                start = 0.0 if kind == "in" else duration - length
                filters.append(f"afade=t={kind}:st={start:.9f}:d={length:.9f}")
        filters.append("asetpts=PTS-STARTPTS")
    return filters


def _write_simple_preview(project_dir, tl, segments, output, fps, duration, output_size,
                          total_frames, started, callback):
    """Encode a plain A-roll from one filter graph, including its original speech audio."""
    infos = {row["path"]: _probe_video_info(row["path"]) for row in segments}
    materials = _material_index(tl)
    filters = []
    video_labels = []
    audio_labels = []
    # Seek offsets, in segment order, so the input list below reads the value the filter
    # graph was built from rather than recomputing the same expression.
    source_starts = []
    for index, row in enumerate(segments):
        source_start = max(0.0, row["source_start"])
        source_starts.append(source_start)
        source_duration = max(0.001, row["source_duration"])
        speed = max(1e-6, row["speed"])
        video_label = f"v{index}"
        video_filter = (
            f"[{index}:v]trim=duration={source_duration:.9f},"
            f"setpts=(PTS-STARTPTS)/{speed:.9f},"
            f"scale={output_size[0]}:{output_size[1]}:force_original_aspect_ratio=decrease,"
            f"pad={output_size[0]}:{output_size[1]}:(ow-iw)/2:(oh-ih)/2:color=black,"
            f"setsar=1[{video_label}]"
        )
        filters.append(video_filter)
        video_labels.append(f"[{video_label}]")
        audio_label = f"a{index}"
        if (infos.get(row["path"]) or {}).get("audio", True):
            audio_filter = (
                f"[{index}:a]atrim=duration={source_duration:.9f},"
                f"asetpts=PTS-STARTPTS"
            )
            offset = row["timeline_start"] - row["segment"]["target_timerange"]["start"] / 1e6
            for value in _audio_filters(row["segment"], materials, speed, offset):
                audio_filter += f",{value}"
            audio_filter += f"[{audio_label}]"
        else:
            audio_filter = (
                f"anullsrc=r=44100:cl=stereo,atrim=duration={row['target_duration']:.9f},"
                f"asetpts=PTS-STARTPTS[{audio_label}]"
            )
        filters.append(audio_filter)
        audio_labels.append(f"[{audio_label}]")
    count = len(segments)
    filters.append("".join(video_labels) + f"concat=n={count}:v=1:a=0[vcat]")
    filters.append("".join(audio_labels) + f"concat=n={count}:v=0:a=1[acat]")
    filters.append(
        f"[vcat]fps={float(fps):.9f},trim=end_frame={total_frames}[vout]"
    )
    command = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
    # Open one bounded input per edit. A single full-source input makes every atrim branch
    # wait while ffmpeg decodes the entire 225s take, even though the EDL keeps only 67.8s.
    for index, row in enumerate(segments):
        command += ["-ss", f"{source_starts[index]:.9f}",
                    "-t", f"{max(0.001, row['source_duration']):.9f}", "-i", row["path"]]
    command += [
        "-filter_complex", ";".join(filters), "-map", "[vout]", "-map", "[acat]",
        "-t", f"{duration:.9f}", "-r", f"{float(fps):.9f}", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-crf", "23", "-c:a", "aac", "-ar", "44100",
        "-movflags", "+faststart", "-progress", "pipe:2", "-stats_period", "0.5", output,
    ]
    return _run_progress_encoder(command, total_frames, fps, started, callback)


def _encode_compositor_stream(project_dir, tl, times, output, fps, z, output_size, provider,
                              allow_missing, no_grade, audio, duration, started, callback):
    """Render compositor frames into one long-lived ffmpeg rawvideo encoder."""
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s:v", f"{output_size[0]}x{output_size[1]}",
        "-framerate", f"{float(fps):.9f}", "-i", "-",
    ]
    if audio:
        command += ["-i", audio, "-map", "0:v:0", "-map", "1:a:0"]
    else:
        command += ["-map", "0:v:0"]
    command += [
        "-t", f"{duration:.9f}", "-r", f"{float(fps):.9f}", "-c:v", "libx264",
        "-pix_fmt", "yuv420p", "-crf", "23",
    ]
    if audio:
        command += ["-c:a", "aac", "-shortest"]
    command += ["-movflags", "+faststart", output]
    rendered_at_low_resolution = provider is not None and bool(provider.batch_paths)
    slow = 0
    # ffmpeg's complaints go to a file: a pipe that nobody reads would fill up and stop both sides.
    with tempfile.TemporaryFile() as log:
        process = _start_process(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=log)
        if _ACTIVE_PREVIEW is not None:
            _ACTIVE_PREVIEW.begin_frames()
        try:
            for index, timeline_time in enumerate(times, start=1):
                _check_preview_cancelled()
                _check_preview_budget(index - 1, len(times), started)
                kwargs = {}
                if allow_missing:
                    kwargs["allow_missing"] = True
                if no_grade:
                    kwargs["no_grade"] = True
                if rendered_at_low_resolution:
                    kwargs.update({"output_size": output_size, "frame_provider": provider})
                before = provider.fallbacks if provider is not None else 0
                image, _rows, _width, _height = render(project_dir, tl, timeline_time, z, **kwargs)
                slow += provider is not None and provider.fallbacks > before
                if image.size != output_size:
                    image = image.resize(output_size, Image.LANCZOS)
                try:
                    process.stdin.write(image.convert("RGB").tobytes())
                except BrokenPipeError:      # ffmpeg ended first: what it said is the reason
                    break
                _emit_preview_progress(callback, index, len(times), started)
            else:
                if slow:
                    print(f"preview: {slow} of {len(times)} frames were slow to draw: "
                          f"{', '.join(sorted(provider.slow_files))} could not be read in one go", flush=True)
            with suppress(BrokenPipeError):
                process.stdin.close()
            return_code = process.wait()
        except BaseException:                # also the reader of our own output that went away (`| head`)
            _terminate_process(process)
            raise
        finally:
            if _ACTIVE_PREVIEW is not None:
                _ACTIVE_PREVIEW.discard(process)
        _check_preview_cancelled()
        if return_code != 0:
            log.seek(0)
            raise _encoder_failed(return_code, log.read().decode(errors="replace").splitlines())


def write_preview(proj, tl, out_path, fps=6, z="track", start=None, end=None,
                  allow_missing=False, resolution=None, native=False, cache=True,
                  no_grade=False, progress=None, announce=True, max_minutes=PREVIEW_BUDGET_MIN):
    """Write a bounded preview without materialising full-resolution frame files.

    max_minutes bounds the run (PreviewTooSlow); 0 or None turns the budget and stall guard off.
    """
    try:
        estimate = preview_estimate(
            proj, tl, fps=fps, start=start, end=end, resolution=resolution, native=native,
            z=z, no_grade=no_grade, allow_missing=allow_missing,
        )
    except (TypeError, ValueError) as exc:
        raise FrameExtractionError(str(exc)) from exc
    render_start = estimate["range"]["start"]
    render_end = estimate["range"]["end"]
    duration_s = estimate["range"]["duration"]
    total_frames = estimate["frames"]
    if total_frames <= 0:
        raise FrameExtractionError("preview: rendered range is empty")
    output_size = (estimate["resolution"]["width"], estimate["resolution"]["height"])
    mode = estimate["mode"]
    if announce:
        print(format_preview_estimate(estimate), end="")
    materials = _material_index(tl)
    issues = _missing_media(proj, tl, materials, render_start, render_end)
    if issues and not allow_missing:
        raise _missing_media_error(
            f"preview {render_start:g}-{render_end:g}s", issues)
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    cache_enabled = bool(cache and not allow_missing)
    key = preview_cache_key(
        proj, tl, render_start, render_end, fps, resolution, native=native, z=z,
        no_grade=no_grade, allow_missing=allow_missing, mode=mode,
    )
    cached = preview_cache_path(proj, key)
    if cache_enabled and os.path.isfile(cached) and os.path.getsize(cached) > 0:
        _atomic_copy(cached, out_path)
        print(f"preview cache hit: {cached}")
        return out_path

    times = [round(render_start + offset, 6) for offset in preview_times(duration_s, fps)]
    started = time.monotonic()
    tmp = tempfile.mkdtemp(prefix="capcutctl-preview-")
    encoded = os.path.join(tmp, "preview.mp4")
    try:
        with _PreviewRuntime(budget_s=(max_minutes or 0) * 60):
            _emit_preview_progress(progress, 0, total_frames, started)
            if mode == "a-roll-concat":
                segments = simple_aroll_segments(proj, tl, render_start, render_end)
                _write_simple_preview(
                    proj, tl, segments, encoded, fps, duration_s, output_size,
                    total_frames, started, progress,
                )
            else:
                provider = None if native else _PreviewFrameProvider(proj, tl, times, output_size)
                audio = _timeline_audio(proj, tl, tmp, duration_s, render_start)
                _encode_compositor_stream(
                    proj, tl, times, encoded, fps, z, output_size, provider,
                    allow_missing, no_grade, audio, duration_s, started, progress,
                )
            if not os.path.isfile(encoded) or os.path.getsize(encoded) <= 0:
                raise FrameExtractionError("preview encoder produced no output")
            if cache_enabled:
                try:
                    os.makedirs(os.path.dirname(cached), exist_ok=True)
                    _atomic_copy(encoded, cached)
                except OSError as exc:
                    print(f"note: preview cache unavailable: {exc}", file=sys.stderr)
            _atomic_copy(encoded, out_path)
    except PreviewCancelled:
        raise
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return out_path


def _timeline_audio(proj, tl, tmp, duration_s, range_start=0.0, *, sources=None,
                    strict=False, slices_out=None):
    """Principal-video-track audio PLUS every `audio` track, mixed onto silence.

    The whole point of --preview is hearing the seams, and the music and SFX live on
    the audio tracks — reading only the principal video track dropped 28 segments and
    13.5s of sound in one edit and made the seams silent.
    """
    idx = _material_index(tl)
    if sources is None:
        _content_start, content_end = content_edit_range(proj, tl)
        principal_index = _content_track_index(tl, content_end)
        if principal_index is not None:
            sources = list((tl.get("tracks") or [])[principal_index].get("segments") or [])
        else:
            _, _track, segs = principal_video_track(tl)
            sources = list(segs)
        for tr in tl.get("tracks") or []:
            if tr.get("type") == "audio":
                sources += tr.get("segments") or []
    if not sources:
        return None
    slices = []
    range_end = range_start + duration_s
    for n, s in enumerate(sources):
        mat = idx.get(s.get("material_id"))
        if not mat:
            if strict:
                raise FrameExtractionError(f"missing audio material: {s.get('material_id')}")
            continue
        p = resolve(proj, mat.get("path", ""))
        if not p or not os.path.exists(p):
            if strict:
                raise FrameExtractionError(f"missing audio source: {p}")
            continue
        tt = s["target_timerange"]
        target_start = tt["start"] / 1e6
        target_duration = tt["duration"] / 1e6
        target_end = target_start + target_duration
        overlap_start = max(target_start, range_start)
        overlap_end = min(target_end, range_end)
        if overlap_end <= overlap_start:
            continue
        # Same span/speed math as source_time — a second copy of it is how the
        # original speed bug survived, and how the null fallback drifted apart.
        src0, src_d = source_span(s)
        speed = src_d / target_duration if target_duration > 0 else 1.0
        source_start = src0 + (overlap_start - target_start) * speed
        source_duration = (overlap_end - overlap_start) * speed
        vol = s.get("volume")
        vol = 1.0 if vol is None else float(vol)      # a muted segment is not a silent slice, it is no slice
        if speed <= 0 or source_duration <= 0 or vol <= 0:
            continue
        wav = os.path.join(tmp, f"a{n:03d}.wav")
        cmd = ["ffmpeg", "-y", "-loglevel", "error", "-ss", str(max(0, source_start)),
               "-t", str(max(0.01, source_duration)),
               "-i", p]
        af = _audio_filters(s, idx, speed, overlap_start - target_start, strict)
        if af:
            cmd += ["-af", ",".join(af)]
        cmd += ["-ac", "2", "-ar", "44100", "-c:a", "pcm_f32le", wav]
        try:
            _run_command(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            slices.append((overlap_start - range_start, wav))
            if slices_out is not None:
                slices_out.append((s, wav))
        except subprocess.CalledProcessError:
            if strict:
                raise
            continue
    if not slices:
        return None
    # Mix onto a silent bed so gaps stay gaps.
    bed = os.path.join(tmp, "bed.wav")
    _run_command(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi",
                  "-i", "anullsrc=r=44100:cl=stereo", "-t", str(max(0.05, duration_s)), bed], check=True)
    inputs = ["-i", bed]
    filters = []
    mix = ["[0:a]"]
    for i, (start, wav) in enumerate(slices, start=1):
        inputs += ["-i", wav]
        delay_ms = max(0, round(start * 1000))
        filters.append(f"[{i}:a]adelay={delay_ms}|{delay_ms}[d{i}]")
        mix.append(f"[d{i}]")
    n = 1 + len(slices)
    filters.append("".join(mix) + f"amix=inputs={n}:dropout_transition=0:normalize=0[aout]")
    mixed = os.path.join(tmp, "mix.wav")
    _run_command(["ffmpeg", "-y", "-loglevel", "error", *inputs,
                  "-filter_complex", ";".join(filters), "-map", "[aout]",
                  "-c:a", "pcm_f32le", mixed], check=True)
    return mixed


def _selftest():
    global _CACHE_BUDGET
    ok = []
    def check(name, cond):
        ok.append(cond)
        print(f"  {'PASS' if cond else 'FAIL'}  {name}")

    def rejects(spec):
        try:
            parse_expect([spec])
        except SystemExit:
            return True
        return False

    seg = {
        "target_timerange": {"start": 59_333_000, "duration": 8_634_000},
        "source_timerange": {"start": 1_798_000_000, "duration": 3_801_761},
    }
    # 0.44× usage clip: 3.667s into the slot is still on the 10% page (~1800s),
    # not 1798+3.667 = 1801.7 (the no-speed formula that showed the sidebar).
    got = source_time(seg, 63.0)
    check("speed-aware source time", abs(got - 1799.614) < 0.01)
    duck = {"id": "bed", "source_timerange": {"start": 2_000_000, "duration": 4_000_000},
            "target_timerange": {"start": 0, "duration": 4_000_000},
            "common_keyframes": [{"property_type": "KFTypeVolume", "keyframe_list": [
                {"time_offset": 2_000_000, "values": [0.5], "curveType": "Line"},
                {"time_offset": 3_000_000, "values": [0.125], "curveType": "Line"}]}]}
    check("volume keys become a ramp in slice time, before atempo",
          _audio_filters(duck, {}, 1.0, 0.5) == [
              "volume='0.5-0.375*clip((t+0.500000000)/1.000000000,0,1)':eval=frame"])
    flat = copy.deepcopy(duck)
    flat["common_keyframes"][0]["keyframe_list"][1]["values"] = [0.5]
    check("equal volume keys are a constant gain", _audio_filters(flat, {}, 1.0) == ["volume=0.5"])
    curved = copy.deepcopy(duck)
    curved["common_keyframes"][0]["keyframe_list"][0]["curveType"] = "FreeCurveInOut"
    try:
        _audio_filters(curved, {}, 1.0)
        check("a curved volume key refuses a strict measurement", False)
    except FrameExtractionError:
        check("a curved volume key refuses a strict measurement", True)
    check("1x is just an offset", abs(source_time(
        {"target_timerange": {"start": 0, "duration": 5_000_000},
         "source_timerange": {"start": 90_000_000, "duration": 5_000_000}}, 2.0) - 92.0) < 1e-9)

    exp = parse_expect(["9.2=Build|45.5=Publish", "61=10%"])
    check("second SECONDS= starts a new group", sorted(exp) == [9.2, 45.5, 61.0])
    check("phrases stay with their timestamp", exp[9.2] == ["Build"] and exp[45.5] == ["Publish"])
    check("pipe still joins phrases on one timestamp", parse_expect(["18=Read file|tower-defense"])[18.0] == ["Read file", "tower-defense"])
    check("a marker mid-phrase is part of the phrase",
          parse_expect(["5=Claude 3.5=Sonnet"]) == {5.0: ["Claude 3.5=Sonnet"]})
    check("an expectation with no phrase is rejected", rejects("45.5=") and rejects("45.5=|"))
    check("comma-joined timestamp checks explain repeated --expect", rejects("9.2=Build,45.5=Publish"))
    check("bad timestamps stay rejected",
          all(rejects(x) for x in ("-5=Build", "1e3=Build", "9.2 = Build", "Build")))

    # A null source_timerange is elapsed time, not timeline time.
    check("null source range plays from the material start",
          abs(source_time({"target_timerange": {"start": 40_000_000, "duration": 2_000_000}}, 41.0) - 1.0) < 1e-9)
    # The end-of-source clamp stops a frame short, and never before the segment starts.
    full = {"target_timerange": {"start": 0, "duration": 1_000_000},
            "source_timerange": {"start": 0, "duration": 1_000_000}}
    check("end-of-source clamp backs off a frame", abs(source_time(full, 1.0) - (1.0 - _FRAME_EPS)) < 1e-9)
    tiny = {"target_timerange": {"start": 0, "duration": 500},
            "source_timerange": {"start": 10_000_000, "duration": 500}}
    check("sub-frame segment never seeks before its own start", source_time(tiny, 0.0005) >= 10.0)

    saved, _CACHE_BUDGET = _CACHE_BUDGET, 1 << 20
    _cache_reset()
    for i in range(64):
        _cache_put(("fake", i), Image.new("RGBA", (256, 256)))      # 256KB each, budget is 1MB
    check("the frame cache evicts to stay inside its budget",
          _CACHE_BYTES <= _CACHE_BUDGET and len(_CACHE) == 4)
    _CACHE_BUDGET = saved
    _cache_reset()

    times = preview_times(1.0, fps=6)
    check("preview starts at 0", times[0] == 0.0)
    check("preview has ~6 fps for 1s", 6 <= len(times) <= 8)
    check("1x atempo is a no-op", atempo_chain(1.0) is None)
    check("slow atempo chains below 0.5", atempo_chain(0.44) == "atempo=0.5,atempo=0.880000")
    check("very fast atempo chains", atempo_chain(250).startswith("atempo=100"))

    gray = Image.new("RGB", (64, 64), (160, 160, 160))
    vig = grade_image(gray.convert("RGBA"), {"vignetting": 0.6})
    vm = face_detail_metrics(vig)
    check("vignette 0.6 darkens corners ~10% (approx)", 0.86 <= vm["corner_centre_luma"] <= 0.94)
    check("flat gray has near-zero edge contrast",
          face_detail_metrics(gray)["edge_contrast"] < 0.01)
    soft = Image.new("RGB", (64, 64), (80, 80, 80))
    ImageDraw.Draw(soft).ellipse([12, 12, 52, 52], fill=(200, 200, 200))
    soft = soft.filter(ImageFilter.GaussianBlur(radius=2.5))
    before_edge = face_detail_metrics(soft)["edge_contrast"]
    sharp = grade_image(soft.convert("RGBA"), {"sharpen": 0.6})
    check("sharpen raises edge contrast on a soft edge (approx)",
          face_detail_metrics(sharp)["edge_contrast"] > before_edge)

    _selftest_preview_budget(check)

    print("selftest:", "all passed" if all(ok) else "FAILURES")
    return 0 if all(ok) else 1


def _selftest_preview_budget(check):
    """The preview budget on a fake clock and a runtime that owns no children or signals."""
    global _ACTIVE_PREVIEW
    clock = [1000.0]
    real_monotonic, saved_runtime = time.monotonic, _ACTIVE_PREVIEW

    def outcome(steps, budget_s=900):
        """steps: [(seconds since start, frames done)] of 1000 frames; -> the raised message or None."""
        global _ACTIVE_PREVIEW
        clock[0] = 1000.0
        _ACTIVE_PREVIEW = _PreviewRuntime(budget_s=budget_s)
        try:
            for at, done in steps:
                clock[0] = 1000.0 + at
                _check_preview_budget(done, 1000, 1000.0)
        except PreviewTooSlow as exc:
            return str(exc)
        finally:
            _ACTIVE_PREVIEW = None
        return None

    time.monotonic = lambda: clock[0]
    try:
        slow = outcome([(30, 10), (61, 25)])            # 25 frames a minute -> 40 min
        check("a preview projected past its budget stops", slow is not None and "too slow" in slow
              and "--fps 6" in slow and "--from/--to" in slow and "--no-gate" in slow)
        check("under the grace minute nothing is judged", outcome([(30, 10), (59, 20)]) is None)
        check("under the budget nothing is raised", outcome([(61, 100), (300, 500), (590, 1000)]) is None)
        stalled = outcome([(10, 300), (100, 310), (289, 310), (291, 310)], budget_s=10 ** 6)
        check("no frame advancing for 180s stops", stalled is not None and "stalled" in stalled)
        check("179s without a frame is not yet a stall",
              outcome([(10, 300), (100, 310), (279, 310)], budget_s=10 ** 6) is None)
        check("--max-minutes 0 turns the guard off", outcome([(61, 25), (400, 25)], budget_s=0) is None)
    finally:
        time.monotonic = real_monotonic
        _ACTIVE_PREVIEW = saved_runtime


if __name__ == "__main__":
    main()

"""Caption positions for a finished picture: sample frames, find faces (Apple Vision), place each shot."""

from __future__ import annotations

import json
import math
import os
import re
from bisect import bisect_right
from statistics import median
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Iterable

DEFAULT_LAYOUT_POSITION = 34
# 26 is the lowest line that stays above the platforms' own text (y 1500), 81 the highest under the top bar.
ALLOWED_LAYOUT_POSITIONS = (27, 28, 34, 42, 50, 55, 60, 67, 81)
MIN_LAYOUT_POSITION = 5
MAX_LAYOUT_POSITION = 85
DEFAULT_GRID_FRAMES = 32
CAPTION_FACE_GUARD_HALF_HEIGHT = 0.035
# Vision's face rectangle excludes much of the forehead/hair. Expand it into a
# conservative head-safety rectangle before accepting a caption anchor.
CAPTION_FACE_GUARD_HEAD_MARGIN = 0.20
# Keep a real chin/neck buffer without treating the subject's entire torso as
# face geometry. A 20% fixed-frame margin forced otherwise-safe captions into
# the bottom 5% social-UI zone.
CAPTION_FACE_GUARD_CHIN_MARGIN = 0.07
FULL_SCREEN_CAPTION_POSITION = 27
SPLIT_SCREEN_CAPTION_POSITION = 67
SPLIT_SCREEN_FACE_BOTTOM_THRESHOLD = 0.15


def choose_face_safe_position(
    faces: list[dict],
    *,
    preferred_position: int = DEFAULT_LAYOUT_POSITION,
    allowed_positions: Iterable[int] | None = None,
    caption_half_height: float = CAPTION_FACE_GUARD_HALF_HEIGHT,
    head_margin: float = CAPTION_FACE_GUARD_HEAD_MARGIN,
    chin_margin: float = CAPTION_FACE_GUARD_CHIN_MARGIN,
) -> int:
    """Choose the nearest vertical anchor whose caption band misses every face."""
    candidates = tuple(sorted({int(item) for item in (allowed_positions or ALLOWED_LAYOUT_POSITIONS)}))
    preferred = min(candidates, key=lambda item: abs(item - int(preferred_position)))
    if not faces:
        return preferred

    face_ranges: list[tuple[float, float]] = []
    for face in faces:
        y = _finite_float(face.get("y"))
        h = _finite_float(face.get("h"))
        if y is None or h is None or h <= 0:
            continue
        face_ranges.append(
            (
                max(0.0, y - chin_margin),
                min(1.0, y + h + head_margin),
            )
        )
    if not face_ranges:
        return preferred

    def caption_range(position: int) -> tuple[float, float]:
        return (
            (position / 100.0) - caption_half_height,
            (position / 100.0) + caption_half_height,
        )

    def is_safe(position: int) -> bool:
        caption_low, caption_high = caption_range(position)
        return all(
            not (caption_high > face_low and caption_low < face_high)
            for face_low, face_high in face_ranges
        )

    safe = [item for item in candidates if is_safe(item)]
    if preferred in safe:
        return preferred
    if safe:
        lowest_face = min(item[0] for item in face_ranges)
        highest_face = max(item[1] for item in face_ranges)
        above = [item for item in safe if caption_range(item)[0] >= highest_face]
        below = [item for item in safe if caption_range(item)[1] <= lowest_face]
        if above and not below:
            return min(above)
        if below and not above:
            return max(below)
        if above and below:
            nearest_edges = (min(above), max(below))
            return min(nearest_edges, key=lambda item: (abs(item - preferred), item))
        return min(safe, key=lambda item: (abs(item - preferred), item < 20, item))
    raw_centers = []
    for face in faces:
        y = _finite_float(face.get("y"))
        h = _finite_float(face.get("h"))
        if y is not None and h is not None and h > 0:
            raw_centers.append(y + (h / 2.0))
    if raw_centers:
        # When the conservative head rectangle spans every anchor, use the edge
        # opposite the face's vertical center instead of falling back onto it.
        return max(candidates) if (sum(raw_centers) / len(raw_centers)) <= 0.35 else min(candidates)
    return preferred


def build_face_safe_overrides(
    frame_entries: list[dict],
    faces_by_path: dict[str, list[dict]],
    *,
    duration: float,
    preferred_position: int = DEFAULT_LAYOUT_POSITION,
    allowed_positions: Iterable[int] | None = None,
) -> list[dict]:
    """Convert sampled Apple Vision face boxes into sparse scene intervals."""
    entries = sorted(frame_entries, key=lambda item: float(item["timestamp"]))
    if not entries:
        return []
    dur = max(0.0, float(duration))
    timestamps = [max(0.0, min(dur, float(item["timestamp"]))) for item in entries]
    boundaries = [0.0]
    boundaries.extend((timestamps[idx - 1] + timestamps[idx]) / 2.0 for idx in range(1, len(timestamps)))
    boundaries.append(dur)

    targets: list[int | None] = []
    for entry in entries:
        path = str(entry["path"])
        faces = faces_by_path.get(path)
        if faces is None:
            faces = faces_by_path.get(str(Path(path).resolve()))
        if faces is None:
            faces = faces_by_path.get(Path(path).name, [])
        if not faces:
            targets.append(None)
            continue
        target = choose_face_safe_position(
            faces,
            preferred_position=preferred_position,
            allowed_positions=allowed_positions,
        )
        targets.append(None if target == preferred_position else target)

    for idx in range(1, len(targets) - 1):
        if targets[idx] is None and targets[idx - 1] is not None and targets[idx - 1] == targets[idx + 1]:
            targets[idx] = targets[idx - 1]

    intervals: list[dict] = []
    for idx, target in enumerate(targets):
        if target is None:
            continue
        start = round(boundaries[idx], 3)
        end = round(boundaries[idx + 1], 3)
        if intervals and intervals[-1]["position"] == target and abs(intervals[-1]["end"] - start) <= 0.002:
            intervals[-1]["end"] = end
            continue
        intervals.append(
            {
                "start": start,
                "end": end,
                "position": target,
                "reason": "deterministic_face_guard",
                "confidence": 1.0,
                "position_source": "auto",
            }
        )
    return intervals


def _faces_for_entry(entry: dict, faces_by_path: dict[str, list[dict]]) -> list[dict]:
    path = str(entry["path"])
    faces = faces_by_path.get(path)
    if faces is None:
        faces = faces_by_path.get(str(Path(path).resolve()))
    if faces is None:
        faces = faces_by_path.get(Path(path).name, [])
    return faces


def detect_scene_boundaries(video_path: str | Path) -> list[float]:
    """Find visual cuts independently of face detection and spoken words."""
    result = subprocess.run(
        [_ffmpeg_bin(), "-hide_banner", "-i", str(video_path), "-vf",
         "scale=160:-2,select='gt(scene,0.3)',showinfo", "-an", "-f", "null", "-"],
        capture_output=True, text=True, timeout=120, check=True,
    )
    cuts: list[float] = []
    for raw in re.findall(r"pts_time:([0-9.]+)", result.stderr):
        value = float(raw)
        # Flashes/fades generate adjacent detections, not new caption scenes.
        if value > 0.25 and (not cuts or value - cuts[-1] >= 0.25):
            cuts.append(value)
    return cuts


def build_cue_preset_overrides(
    cues: list[dict],
    frame_entries: list[dict],
    faces_by_path: dict[str, list[dict]],
    *,
    scene_boundaries: list[float] | None = None,
) -> list[dict]:
    """Vote once per visual shot. A missing face is unknown, never split."""
    if len(cues) != len(frame_entries):
        raise ValueError("cue preset layout requires exactly one frame per cue")
    if not cues:
        return []
    primary = []
    for entry in frame_entries:
        faces = _faces_for_entry(entry, faces_by_path)
        primary.append(max(faces, key=lambda f: float(f.get("w", 1)) * float(f.get("h", 0))) if faces else None)
    cuts = sorted(set(scene_boundaries or []))
    if scene_boundaries is None:
        # Compatibility/failure fallback: only a large geometry change opens a
        # new composition. Missing detections and threshold jitter do not.
        previous = None
        for cue, face in zip(cues, primary):
            if face is None:
                continue
            if previous is not None and abs(float(face.get("y", 0)) - float(previous.get("y", 0))) > 0.12:
                cuts.append(float(cue["start"]))
            previous = face
    groups: dict[int, list[int]] = {}
    for idx, cue in enumerate(cues):
        midpoint = (float(cue["start"]) + float(cue["end"])) / 2
        groups.setdefault(bisect_right(cuts, midpoint), []).append(idx)
    intervals = []
    for scene_id, indices in groups.items():
        bottoms = [float(primary[i].get("y", 0)) for i in indices if primary[i] is not None]
        target = (SPLIT_SCREEN_CAPTION_POSITION if bottoms and median(bottoms) <= SPLIT_SCREEN_FACE_BOTTOM_THRESHOLD
                  else FULL_SCREEN_CAPTION_POSITION)
        start = cuts[scene_id - 1] if scene_id else 0.0
        end = cuts[scene_id] if scene_id < len(cuts) else max(float(c["end"]) for c in cues)
        intervals.append(dict(start=start, end=end, position=target,
                              reason="shot_locked_scene_layout", confidence=1.0 if bottoms else 0.0,
                              position_source="auto", scene_id=scene_id,
                              scene_start=start, scene_end=end))
    return intervals


def _finite_float(value: object) -> float | None:
    try:
        parsed = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


def uniform_sample_times(
    duration: float,
    *,
    max_frames: int = DEFAULT_GRID_FRAMES,
    opening_offset: float = 0.12,
    tail_offset: float = 0.15,
) -> list[float]:
    """Return evenly distributed storyboard timestamps across the video."""
    dur = _finite_float(duration)
    if dur is None or dur <= 0:
        raise ValueError("duration must be a positive number")
    count = max(1, int(max_frames))
    first = min(max(0.0, float(opening_offset)), max(0.0, dur - 0.02))
    last = max(first, dur - max(0.0, float(tail_offset)))
    if count == 1 or last <= first:
        return [round(first, 3)]
    step = (last - first) / (count - 1)
    return [round(first + (step * idx), 3) for idx in range(count)]


def _ffmpeg_bin() -> str:
    configured = (os.environ.get("FFMPEG_BIN") or "").strip()
    if configured and Path(configured).exists():
        return configured
    return shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"


def _ffprobe_bin() -> str:
    configured = (os.environ.get("FFPROBE_BIN") or "").strip()
    if configured and Path(configured).exists():
        return configured
    found = shutil.which("ffprobe")
    if found:
        return found
    ffmpeg = _ffmpeg_bin()
    if ffmpeg.endswith("ffmpeg"):
        sibling = ffmpeg[: -len("ffmpeg")] + "ffprobe"
        if Path(sibling).exists():
            return sibling
    return "ffprobe"


def _probe_video_timing(video_path: Path) -> tuple[float, float | None] | None:
    """Return the video stream duration and frame rate for EOF recovery."""
    try:
        completed = subprocess.run(
            [
                _ffprobe_bin(),
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=duration,avg_frame_rate,r_frame_rate:format=duration",
                "-of",
                "json",
                str(video_path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        payload = json.loads(completed.stdout or "{}")
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    streams = payload.get("streams") or []
    stream = streams[0] if streams and isinstance(streams[0], dict) else {}
    fmt = payload.get("format") or {}
    duration = _finite_float(stream.get("duration")) or _finite_float(fmt.get("duration"))
    if duration is None or duration <= 0:
        return None
    frame_rate = None
    raw_rate = stream.get("avg_frame_rate") or stream.get("r_frame_rate")
    if isinstance(raw_rate, str) and "/" in raw_rate:
        numerator, denominator = raw_rate.split("/", 1)
        numerator_value = _finite_float(numerator)
        denominator_value = _finite_float(denominator)
        if numerator_value is not None and denominator_value not in (None, 0):
            frame_rate = numerator_value / denominator_value
    else:
        frame_rate = _finite_float(raw_rate)
    if frame_rate is not None and (not math.isfinite(frame_rate) or frame_rate <= 0):
        frame_rate = None
    return duration, frame_rate


def _is_no_frame_extraction_error(exc: subprocess.CalledProcessError) -> bool:
    stderr = str(getattr(exc, "stderr", "") or "").lower()
    return any(
        marker in stderr
        for marker in (
            "before eof",
            "nothing was written into output file",
            "received no packets",
        )
    )


def _safe_eof_timestamp(duration: float, frame_rate: float | None) -> float:
    """Keep a seek one frame before EOF so FFmpeg can emit a JPEG."""
    frame_step = (1.0 / frame_rate) if frame_rate and frame_rate > 0 else 0.05
    margin = max(0.05, frame_step + 0.01)
    return max(0.0, duration - margin)


def extract_storyboard_frames(
    video_path: str | Path,
    timestamps: Iterable[float],
    output_dir: str | Path,
    *,
    exact: bool = False,
) -> list[dict]:
    """Extract a small set of frames in one FFmpeg pass when possible."""
    source = Path(video_path)
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    times = [float(t) for t in timestamps]
    if not times:
        return []
    if not source.exists():
        raise FileNotFoundError(source)

    if exact:
        entries: list[dict] = []
        for idx, timestamp in enumerate(times, 1):
            frame_path = out_dir / f"frame-{idx:03d}.jpg"
            def exact_command(seek_timestamp: float, output_path: Path = frame_path) -> list[str]:
                return [
                    _ffmpeg_bin(),
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-ss",
                    f"{seek_timestamp:.3f}",
                    "-i",
                    str(source),
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=240:-2:flags=lanczos",
                    "-q:v",
                    "5",
                    str(output_path),
                ]

            actual_timestamp = float(timestamp)
            try:
                subprocess.run(
                    exact_command(actual_timestamp),
                    capture_output=True,
                    text=True,
                    timeout=30,
                    check=True,
                )
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
                if not isinstance(exc, subprocess.CalledProcessError) or not _is_no_frame_extraction_error(exc):
                    stderr = getattr(exc, "stderr", "") or ""
                    raise RuntimeError(f"exact storyboard extraction failed: {stderr[-500:]}") from exc
                timing = _probe_video_timing(source)
                if timing is None:
                    stderr = getattr(exc, "stderr", "") or ""
                    raise RuntimeError(f"exact storyboard extraction failed: {stderr[-500:]}") from exc
                duration, frame_rate = timing
                actual_timestamp = min(actual_timestamp, _safe_eof_timestamp(duration, frame_rate))
                if actual_timestamp >= float(timestamp) - 0.0005:
                    stderr = getattr(exc, "stderr", "") or ""
                    raise RuntimeError(f"exact storyboard extraction failed: {stderr[-500:]}") from exc
                frame_path.unlink(missing_ok=True)
                try:
                    subprocess.run(
                        exact_command(actual_timestamp),
                        capture_output=True,
                        text=True,
                        timeout=30,
                        check=True,
                    )
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as retry_exc:
                    stderr = getattr(retry_exc, "stderr", "") or ""
                    raise RuntimeError(f"exact storyboard extraction failed after EOF recovery: {stderr[-500:]}") from retry_exc
            if frame_path.exists() and frame_path.stat().st_size > 512:
                entry = {"timestamp": round(actual_timestamp, 3), "path": frame_path}
                if abs(actual_timestamp - float(timestamp)) > 0.0005:
                    entry["requested_timestamp"] = round(float(timestamp), 3)
                entries.append(entry)
        if not entries:
            raise RuntimeError("exact storyboard extraction produced no frames")
        return entries

    # Uniform timestamps let one fps filter replace dozens of ffmpeg launches.
    # The labels remain the requested timestamps; exact pixel timing is not needed
    # for layout review, only a representative storyboard of the full video.
    start = times[0]
    interval = (times[-1] - times[0]) / max(1, len(times) - 1)
    fps = 1.0 / interval if interval > 0 else 1.0
    pattern = out_dir / "frame-%03d.jpg"
    cmd = [
        _ffmpeg_bin(),
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{start:.3f}",
        "-i",
        str(source),
        "-vf",
        f"fps={fps:.8f},scale=240:-2:flags=lanczos",
        "-frames:v",
        str(len(times)),
        "-q:v",
        "5",
        str(pattern),
    ]
    try:
        subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=True)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        stderr = getattr(exc, "stderr", "") or ""
        raise RuntimeError(f"storyboard frame extraction failed: {stderr[-500:]}") from exc

    entries: list[dict] = []
    for idx, timestamp in enumerate(times, 1):
        frame_path = out_dir / f"frame-{idx:03d}.jpg"
        if frame_path.exists() and frame_path.stat().st_size > 512:
            entries.append({"timestamp": round(timestamp, 3), "path": frame_path})
    if not entries:
        raise RuntimeError("storyboard extraction produced no frames")
    return entries


def detect_faces_in_frames(frame_entries: list[dict]) -> dict[str, list[dict]]:
    """Detect normalized face rectangles with Apple's local Vision framework."""
    swift = Path("/usr/bin/swift")
    helper = Path(__file__).with_name("apple_face_detect.swift")
    paths = [str(Path(item["path"]).resolve()) for item in frame_entries]
    if not paths or not swift.exists() or not helper.exists():
        return {}
    try:
        completed = subprocess.run(
            [str(swift), str(helper), *paths],
            capture_output=True,
            text=True,
            timeout=120,
            check=True,
        )
        payload = json.loads(completed.stdout or "{}")
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return {}
    if not isinstance(payload, dict):
        return {}
    return {
        str(path): [face for face in faces if isinstance(face, dict)]
        for path, faces in payload.items()
        if isinstance(faces, list)
    }


def build_video_face_guard_overrides(
    *,
    video_path: str | Path,
    duration: float,
    allowed_positions: Iterable[int] | None = None,
    frame_entries: list[dict] | None = None,
    cues: list[dict] | None = None,
) -> tuple[list[dict], dict]:
    """Build deterministic face-safe intervals from local exact video frames."""
    sampling_mode = "cue_midpoints" if cues else "uniform"
    cuts = None
    cut_error = ""
    if cues:
        try:
            cuts = detect_scene_boundaries(video_path)
        except (OSError, subprocess.SubprocessError) as exc:
            cut_error = str(exc)[:200]

    def build(entries: list[dict]) -> tuple[list[dict], dict]:
        faces = detect_faces_in_frames(entries)
        if cues:
            overrides = build_cue_preset_overrides(
                cues,
                entries,
                faces,
                scene_boundaries=cuts,
            )
        else:
            overrides = build_face_safe_overrides(
                entries,
                faces,
                duration=duration,
                preferred_position=DEFAULT_LAYOUT_POSITION,
                allowed_positions=allowed_positions,
            )
        return overrides, {
            "frame_count": len(entries),
            "frames_with_faces": sum(1 for item in entries if _faces_for_entry(item, faces)),
            "override_count": len(overrides),
            "backend": "apple-vision" if faces else "unavailable",
            "sampling_mode": sampling_mode,
            "placement_mode": "shot_locked" if cuts is not None else "geometry_fallback",
            "scene_boundaries": cuts,
            "scene_detection_error": cut_error,
        }

    if frame_entries:
        normalized = [
            {**item, "path": Path(item["path"]).resolve()}
            for item in frame_entries
        ]
        return build(normalized)
    timestamps = (
        [round((float(cue["start"]) + float(cue["end"])) / 2.0, 3) for cue in cues]
        if cues
        else uniform_sample_times(duration)
    )
    with tempfile.TemporaryDirectory(prefix="caption-face-guard-") as temp_dir:
        entries = extract_storyboard_frames(
            video_path,
            timestamps,
            temp_dir,
            exact=True,
        )
        return build(entries)


def parse_layout_agent_output(output: str) -> object:
    """Parse JSON from a bounded Hermes response, tolerating code fences."""
    cleaned = str(output or "").strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.split("\n", 1)[1] if "\n" in cleaned else cleaned
        if cleaned.endswith("```"):
            cleaned = cleaned[:-3].rstrip()
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        decoder = json.JSONDecoder()
        for idx, char in enumerate(cleaned):
            if char not in "[{":
                continue
            try:
                payload, _ = decoder.raw_decode(cleaned[idx:])
            except json.JSONDecodeError:
                continue
            if isinstance(payload, (dict, list)):
                return payload
    raise ValueError("No JSON layout payload found")


def apply_layout_overrides(
    cues: list[dict],
    overrides: list[dict],
    *,
    default_position: int = DEFAULT_LAYOUT_POSITION,
) -> list[dict]:
    """Apply auto positions by cue midpoint without overwriting manual edits."""
    fallback = max(MIN_LAYOUT_POSITION, min(MAX_LAYOUT_POSITION, int(default_position)))
    output: list[dict] = []
    for cue in cues:
        updated = dict(cue)
        updated.setdefault("position", fallback)
        source = str(updated.get("position_source") or "").lower()
        if source != "manual":
            start = _finite_float(updated.get("start")) or 0.0
            end = _finite_float(updated.get("end")) or start
            midpoint = (start + max(start, end)) / 2.0
            matching = [
                override
                for override in overrides
                if (float(override["start"]) <= midpoint < float(override["end"]))
                or ("scene_id" in updated and "scene_id" not in override
                    and float(override["start"]) < float(updated["scene_end"])
                    and float(override["end"]) > float(updated["scene_start"]))
            ]
            if matching:
                selected = max(matching, key=lambda item: float(item.get("confidence", 0)))
                updated["position"] = int(selected["position"])
                updated["position_source"] = "auto"
                updated["position_confidence"] = float(selected.get("confidence", 0))
                updated["position_reason"] = str(selected.get("reason") or "agent_override")
                for key in ("scene_id", "scene_start", "scene_end"):
                    if key in selected:
                        updated[key] = selected[key]
        output.append(updated)
    return output

"""Whisper words → caption cues. CapCut draws the text, so nothing is rendered here.

Adapted from ai-video-captions (MIT). Arabic-safe (no forced uppercase).
"""

from __future__ import annotations

import os
import re

from .styles import default_caption_position, default_style_id, get_style
from .subtitle_utils import get_subtitle_layout, is_rtl_language, strip_emojis


_TATWEEL = "\u0640"
_DIACRITIC_RE = re.compile(r"[\u064B-\u065F\u0670]")
_PUNCT_STRIP = ".,!?؟،:؛\"'()[]{}"
# True clitics: optional و/ف/ب/ل/ك + optional ال. Matching uses tatweel-stripped text.
_PREFIX_RE = re.compile(r"^(?:و|ف|ب|ل|ك)?(?:ال)?$")
_FUNCTION_WORDS = frozenset(
    {
        "في",
        "من",
        "على",
        "إلى",
        "الى",
        "عن",
        "مع",
        "أو",
        "او",
        "ثم",
        "قد",
        "لا",
        "ما",
        "هذا",
        "هذه",
        "ذلك",
        "ان",
        "أن",
        "إن",
        "يا",
        "هو",
        "هي",
        "هم",
        "أنا",
        "انا",
        "أنت",
        "انت",
        "يعني",
        "هون",
    }
)
_LATIN_AL = frozenset({"al", "Al", "AL"})


def _norm_tok(token: str) -> str:
    text = _DIACRITIC_RE.sub("", token or "")
    text = text.replace(_TATWEEL, "")
    return text.strip(_PUNCT_STRIP).strip()


def _has_arabic(token: str) -> bool:
    return any("\u0600" <= ch <= "\u06FF" for ch in token or "")


def _is_prefix_token(token: str) -> bool:
    """Orthographic prefix: و/ب/ل/ف/ك/ال/الـ/والـ and Latin AL."""
    if (token or "").strip() in _LATIN_AL:
        return True
    normalized = _norm_tok(token)
    return bool(normalized and _PREFIX_RE.match(normalized))


def _is_glue_particle(token: str) -> bool:
    """Orphan prefixes / particles that must not occupy a full-screen cue alone."""
    if _is_prefix_token(token):
        return True
    return _norm_tok(token) in _FUNCTION_WORDS


def _token_count(text: str) -> int:
    return len([part for part in str(text).split() if part])


def join_particle_display(particle: str, neighbor: str) -> str:
    """Keep the particle on screen. Max two tokens. الـ sits with the noun.

    Prefix + Arabic noun concatenates (الكتاب / وكتاب) so the default stays
    one visual word. Prefix + Latin keeps a space (الـ CV). Function words
    join with a space (يعني فراطة). Latin AL is rewritten to Arabic الـ.
    """
    raw_particle = str(particle or "").strip()
    raw_neighbor = str(neighbor or "").strip()
    if not raw_particle:
        return raw_neighbor
    if not raw_neighbor:
        return raw_particle

    normalized = _norm_tok(raw_particle)
    is_latin_al = raw_particle in _LATIN_AL
    is_prefix = is_latin_al or bool(normalized and _PREFIX_RE.match(normalized))

    if is_prefix and not _has_arabic(raw_neighbor):
        prefix = raw_particle
        if is_latin_al or normalized == "ال":
            prefix = f"ال{_TATWEEL}"
        elif normalized.endswith("ال") and not raw_particle.endswith(_TATWEEL):
            prefix = f"{raw_particle}{_TATWEEL}"
        return f"{prefix} {raw_neighbor}"

    if is_prefix and _has_arabic(raw_neighbor):
        prefix = "ال" if is_latin_al else raw_particle.replace(_TATWEEL, "")
        neighbor_norm = _norm_tok(raw_neighbor)
        if prefix.endswith("ال") and neighbor_norm.startswith("ال"):
            return raw_neighbor
        return f"{prefix}{raw_neighbor}"

    return f"{raw_particle} {raw_neighbor}"


def generate_cues_from_transcript(
    transcript: dict,
    *,
    language: str | None = None,
    style_id: str | None = None,
    max_lines: int = 2,
    mode: str | None = None,
    default_position: int | None = None,
) -> list[dict]:
    """Group word timestamps into editable cues.

    mode:
      - single (default): one on-screen word at a time (Suheil CapCut style)
      - phrase: short 2–3 word chunks
    Single-word mode may emit one 2-word cue when a particle/prefix would
    otherwise appear alone. Particles are shown, never dropped.
    Each cue may include position (% from bottom); None means track default.
    """
    lang = language or transcript.get("language") or "ar"
    style = get_style(style_id or default_style_id())
    max_chars, _ = get_subtitle_layout(lang, style.font_size)
    cue_mode = (mode or os.environ.get("CAPTION_CUE_MODE") or "single").strip().lower()
    if cue_mode in ("word", "single_word", "words"):
        cue_mode = "single"
    if cue_mode not in ("single", "phrase"):
        cue_mode = "single"
    base_pos = int(
        default_position
        if default_position is not None
        else default_caption_position()
    )
    base_pos = max(5, min(85, base_pos))

    words: list[dict] = []
    for seg in transcript.get("segments") or []:
        if seg.get("words"):
            for w in seg["words"]:
                token = strip_emojis(str(w.get("word", "")).strip())
                if not token:
                    continue
                words.append(
                    {
                        "word": token,
                        "start": float(w["start"]),
                        "end": float(w["end"]),
                    }
                )
        else:
            text = strip_emojis(str(seg.get("text", "")).strip())
            if text:
                words.append(
                    {
                        "word": text,
                        "start": float(seg["start"]),
                        "end": float(seg["end"]),
                    }
                )

    if not words:
        return []

    # Glue orphan particles onto a neighbor (single-word mode). Show both.
    if cue_mode == "single":
        merged: list[dict] = []
        i = 0
        while i < len(words):
            w = words[i]
            if _is_glue_particle(w["word"]) and i + 1 < len(words):
                nxt = words[i + 1]
                nxt2 = words[i + 2] if i + 2 < len(words) else None
                # على + الـ + Gmail: do not pair the function word with الـ.
                # Keep الـ for the noun; park this particle on the previous cue.
                if (
                    nxt2 is not None
                    and _is_prefix_token(nxt["word"])
                    and not _is_glue_particle(nxt2["word"])
                ):
                    if merged and _token_count(merged[-1]["word"]) < 2:
                        prev = merged[-1]
                        prev["word"] = f"{prev['word']} {w['word']}".strip()
                        prev["end"] = max(float(prev["end"]), float(w["end"]))
                        prev["_src_words"] = list(prev.get("_src_words") or []) + [w]
                    else:
                        merged.append({**w, "_src_words": [w]})
                    i += 1
                    continue
                merged.append(
                    {
                        "word": join_particle_display(w["word"], nxt["word"]),
                        "start": w["start"],
                        "end": max(float(nxt["end"]), float(w["start"]) + 0.18),
                        "_src_words": [w, nxt],
                    }
                )
                i += 2
                continue
            if _is_glue_particle(w["word"]) and merged and _token_count(merged[-1]["word"]) < 2:
                # Last-token fallback only. Prefer the next noun when it exists.
                prev = merged[-1]
                if not _has_arabic(prev["word"]):
                    prev["word"] = join_particle_display(w["word"], prev["word"])
                else:
                    prev["word"] = f"{prev['word']} {w['word']}".strip()
                    if _token_count(prev["word"]) > 2:
                        prev["word"] = " ".join(prev["word"].split()[:2])
                prev["end"] = max(float(prev["end"]), float(w["end"]))
                prev["_src_words"] = list(prev.get("_src_words") or []) + [w]
                i += 1
                continue
            merged.append({**w, "_src_words": [w]})
            i += 1
        words = merged

        cues: list[dict] = []
        for w in words:
            text = re.sub(r"\s+", " ", str(w["word"]).strip())
            if not text:
                continue
            start = round(float(w["start"]), 3)
            end = round(float(w["end"]), 3)
            if end <= start:
                end = round(start + 0.28, 3)
            # slight pad for readability on single flashes
            if end - start < 0.22:
                end = round(start + 0.22, 3)
            src = w.get("_src_words") or [w]
            cues.append(
                {
                    "id": len(cues) + 1,
                    "start": start,
                    "end": end,
                    "text": text,
                    "position": base_pos,
                    "mode": "single",
                    "words": [
                        {
                            "word": sw["word"],
                            "start": round(float(sw["start"]), 3),
                            "end": round(float(sw["end"]), 3),
                        }
                        for sw in src
                    ],
                }
            )
        return cues

    # --- phrase mode (legacy) ---
    cues = []
    current: list[dict] = []
    current_chars = 0
    current_lines = 1

    def flush():
        nonlocal current, current_chars, current_lines
        if not current:
            return
        text = " ".join(w["word"] for w in current).strip()
        text = re.sub(r"\s+", " ", text)
        cues.append(
            {
                "id": len(cues) + 1,
                "start": round(current[0]["start"], 3),
                "end": round(current[-1]["end"], 3),
                "text": text,
                "position": base_pos,
                "mode": "phrase",
                "words": [
                    {
                        "word": w["word"],
                        "start": round(w["start"], 3),
                        "end": round(w["end"], 3),
                    }
                    for w in current
                ],
            }
        )
        current = []
        current_chars = 0
        current_lines = 1

    for w in words:
        token = w["word"]
        add = len(token) + (1 if current else 0)
        if current and re.search(r"[.!?؟،]$", current[-1]["word"]):
            flush()
        if current and (w["start"] - current[-1]["end"]) > 0.45:
            flush()
        if current and current_chars + add > max_chars:
            if current_lines < max_lines:
                current_lines += 1
                current_chars = len(token)
                current.append(w)
            else:
                flush()
                current = [w]
                current_chars = len(token)
                current_lines = 1
        else:
            current.append(w)
            current_chars += add
            if is_rtl_language(lang) and len(current) >= 3:
                flush()
            elif not is_rtl_language(lang) and len(current) >= 4:
                flush()

    flush()
    for c in cues:
        if c["end"] <= c["start"]:
            c["end"] = round(c["start"] + 0.35, 3)
    return cues

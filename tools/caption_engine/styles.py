"""Caption defaults and type size, from styles.json (adapted from ai-video-captions)."""

from __future__ import annotations

import json
from pathlib import Path

_CONFIG_PATH = Path(__file__).parent / "styles.json"


def _load() -> dict:
    return json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))


def default_style_id() -> str:
    return _load().get("defaults", {}).get("styleId", "suheil")


def default_caption_position() -> int:
    # 27% from the bottom is the full-screen-face preset.
    return int(_load().get("defaults", {}).get("captionPosition", 27))


def style_font_size(style_id: str) -> int:
    styles = _load()["styles"]
    if style_id not in styles:
        raise ValueError(f"Unknown caption style: {style_id}")
    return int(styles[style_id]["fontSize"])

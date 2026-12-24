"""One helper process for many files: it reads one path per line and answers one line per path.

The list goes in as a file, never through `input=`. With more than about 16 KB of paths (200
frames) both pipes fill up: the helper waits for us to read its answers while our write of the
list waits for the helper, and Python's `timeout=` cannot end that. On 24 Dec 2026 it held every
check of a video over 30 s for good.
"""
import subprocess
import tempfile


def run_on_paths(args, paths, **options):
    with tempfile.TemporaryFile("w+", encoding="utf-8") as listing:
        listing.writelines(f"{path}\n" for path in paths)
        listing.seek(0)
        return subprocess.run(args, stdin=listing, capture_output=True, text=True, **options)

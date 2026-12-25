"""One helper process for many files: it reads one path per line and answers one line per path.

The list goes in as a file, never through `input=`. All pipes on a Mac share about 16 MB; once
that is used up a new pipe holds 512 bytes and still reports room. Python then blocks inside its
write while the helper blocks inside its answer, and `timeout=` cannot end that. On 24 Dec 2026,
with many programs open, it held every check of a longer video for good.
"""
import subprocess
import tempfile


def run_on_paths(args, paths, **options):
    with tempfile.TemporaryFile("w+", encoding="utf-8") as listing:
        listing.writelines(f"{path}\n" for path in paths)
        listing.seek(0)
        return subprocess.run(args, stdin=listing, capture_output=True, text=True, **options)

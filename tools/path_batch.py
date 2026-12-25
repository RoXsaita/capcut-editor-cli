"""Helper processes for many files: each reads one path per line and answers one line per path.

The list goes in as a file, never through `input=`. All pipes on a Mac share about 16 MB; once
that is used up a new pipe holds 512 bytes and still reports room. Python then blocks inside its
write while the helper blocks inside its answer, and `timeout=` cannot end that. On 24 Dec 2026,
with many programs open, it held every check of a longer video for good.

Several helpers share the list. For 327 pictures of a real video, one helper took 42 s, four 19 s, six 15 s.
"""
import os
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

HELPERS = max(1, min(6, (os.cpu_count() or 2) // 2))
FEW = 8    # a helper needs about half a second to start: fewer pictures than this stay with one


def _run(args, paths, options):
    with tempfile.TemporaryFile("w+", encoding="utf-8") as listing:
        listing.writelines(f"{path}\n" for path in paths)
        listing.seek(0)
        return subprocess.run(args, stdin=listing, capture_output=True, text=True, **options)


def run_on_paths(args, paths, helpers=HELPERS, **options):
    """The answers in the order of `paths`, as if one helper had run. A helper that failed is returned as it is."""
    paths = list(paths)
    count = max(1, min(helpers, len(paths) // FEW))
    parts = [paths[k::count] for k in range(count)]
    with ThreadPoolExecutor(count) as pool:
        done = list(pool.map(lambda part: _run(args, part, options), parts))
    failed = next((r for r in done if r.returncode), None)
    if failed or count == 1:
        return failed or done[0]
    answers = [r.stdout.split("\n")[:-1] for r in done]
    if [len(a) for a in answers] == [len(p) for p in parts]:
        lines = [answers[i % count][i // count] for i in range(len(paths))]
    else:       # not one line per path: the caller finds that out from the number of lines
        lines = [line for a in answers for line in a]
    return subprocess.CompletedProcess(args, 0, "".join(f"{line}\n" for line in lines), "".join(r.stderr for r in done))

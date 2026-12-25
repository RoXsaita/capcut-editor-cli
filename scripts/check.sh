#!/usr/bin/env bash
# Everything CI runs, in the order that fails fastest.
#
# This is the local mirror of .github/workflows/ci.yml. The two must not be able to
# disagree about whether the tree is good: every gate CI runs is a stage here, and a gate
# this script could not run is reported as SKIPPED rather than folded into "all passed".
# The two vision helpers are the exception: only a Mac can check them, so CI does not.
# A green local run with three missing linters is not the same result as a green CI run,
# and saying so is the whole point.
#
#   scripts/check.sh            run what this machine can
#   scripts/check.sh --strict   require every gate; a missing tool is a failure (what CI does)
set -uo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)" || exit 1

strict=0
for arg in "$@"; do
    case "$arg" in
        --strict) strict=1 ;;
        -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
        *) printf 'unknown option: %s\n' "$arg" >&2; exit 2 ;;
    esac
done
[ "${CI_REQUIRE_ALL_GATES:-}" = 1 ] && strict=1

status=0
skipped=()
stage() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
fail()  { printf '\033[31mFAIL\033[0m %s\n' "$1"; status=1; }
ok()    { printf '\033[32mok\033[0m   %s\n' "$1"; }
have()  { command -v "$1" >/dev/null 2>&1; }

# A gate this machine cannot run. Under --strict that is a failure, because "we did not
# look" and "we looked and it was fine" are different answers to the same question.
skip() {
    if [ "$strict" -eq 1 ]; then
        fail "$1 (required under --strict; $2)"
    else
        printf '\033[33mSKIP\033[0m %s — %s\n' "$1" "$2"
        skipped+=("$1")
    fi
}

stage "javascript syntax"
if check_out=$(npm run --silent check 2>&1); then ok "syntax clean"; else
    printf '%s\n' "$check_out" | tail -20
    fail "npm run check"
fi

# Capture, then grep. Piping straight into `grep -q` under `set -o pipefail` makes grep
# exit early, SIGPIPE the producer, and fail the pipeline even when the tests all passed.
#
# Trust the exit status first and the summary second. `# fail 0` on its own would also be
# printed by a run that reported no failures because it never ran anything, so require a
# non-zero pass count alongside it.
#
# node_tests LABEL SKIPS_ALLOWED [ARGS for npm test]; leaves the number of skipped tests in $skips
node_tests() {
    local label=$1 allowed=$2 out result pass failed reasons note=""
    shift 2
    out=$(npm test -- "$@" 2>&1)
    result=$?
    count() { printf '%s' "$out" | grep -oE "^# $1 [0-9]+" | grep -oE '[0-9]+$'; }
    pass=$(count pass) failed=$(count fail) skips=$(count skipped)
    # The distinct reasons the skipped tests gave (TAP `ok N - name # SKIP reason`), so the hint
    # names what is missing instead of guessing.
    reasons=$(printf '%s\n' "$out" | grep -oE '# SKIP.*$' | sed -E 's/^# SKIP *//' | sort -u \
        | awk 'NF' | paste -sd ';' - | sed 's/;/; /g')
    if [ "$result" -eq 0 ] && [ "${failed:-1}" = 0 ] && [ "${pass:-0}" -gt 0 ]; then
        # A skipped test is a gate that did not run. ffmpeg gates the cut.recut suite, so on a
        # machine without it this number is not zero — say so instead of implying full coverage.
        [ "${skips:-0}" -gt 0 ] && note=" — ${skips} skipped"
        ok "$label (${pass} passing${note})"
        [ "${skips:-0}" -gt 0 ] && [ -n "$reasons" ] && printf 'skipped because: %s\n' "$reasons"
        if [ "${skips:-0}" -gt "$allowed" ]; then
            fail "$label skipped ${skips}, allowed ${allowed}: CI allows none (${reasons:-see the TAP output})"
        fi
    else
        printf '%s\n' "$out" | awk '/^not ok/ { remaining=35 } remaining > 0 { print; remaining-- }'
        printf '%s\n' "$out" | tail -20
        fail "$label"
    fi
}

stage "node tests"
if [ "$strict" -eq 1 ]; then node_tests "node" 0; else node_tests "node" 99999; fi

# CI is Linux, and it refuses skipped tests. A test that a Mac passes and Linux skips or fails
# (`skip: platform !== 'darwin'`, a Mac-only refusal) was found only there, one push later.
if [ "$(uname -s)" = Darwin ]; then
    stage "node tests, as on Linux"
    node_tests "node as linux" "${skips:-0}" --as-linux       # what this Mac lacks (swiftc, ffmpeg) was skipped above too
fi

# Resolve the same interpreter cut/qa/find will spawn, and use it for the Python gates
# below. Linting tools/ under a different Python than the one that runs them is how a
# clean check and a broken command coexist.
stage "python runtime contract"
if py=$(node -e '
  import("./src/python.mjs")
    .then(m => { process.stdout.write(m.resolvePython({ refresh: true }).executable); })
    .catch(error => { process.stderr.write(error.message + "\n"); process.exit(1); });
' 2>&1) && [ -n "$py" ]; then
    ok "python ($("$py" -c 'import sys;print(".".join(map(str,sys.version_info[:3])))') at $py)"
else
    printf '%s\n' "$py"
    fail "no supported Python interpreter"
    py=""
fi

stage "python selftests"
if [ -n "$py" ]; then
    if aroll_out=$("$py" tools/aroll.py --selftest 2>&1) && printf '%s' "$aroll_out" | grep -q 'all passed'; then ok "aroll"; else
        printf '%s\n' "$aroll_out" | tail -10
        fail "aroll selftest"
    fi
    if "$py" tools/frame_qa.py --selftest; then ok "frame qa"; else fail "frame qa selftest"; fi
    if "$py" tools/claude_timeline.py --selftest; then ok "claude timeline redaction"; else fail "claude timeline selftest"; fi
    if "$py" -m unittest discover -s tools/watcher -p 'test_*.py'; then ok "watcher privacy gates"; else
        fail "watcher privacy tests"
    fi
    if command -v ffmpeg >/dev/null 2>&1; then
        if "$py" tools/xray.py selftest; then ok "xray"; else fail "xray selftest"; fi
    else
        skip "xray selftest" "no ffmpeg"
    fi
else
    skip "python selftests" "no interpreter"
fi

stage "caption engine"
# CI installs the optional [captions] extra and runs this; without it the engine cannot import.
if [ -z "$py" ]; then
    skip "caption engine" "no interpreter"
elif "$py" -c 'import pysubs2, arabic_reshaper, bidi' >/dev/null 2>&1; then
    if "$py" -m unittest discover -s test -p test_caption_generate.py; then ok "caption engine"; else
        fail "caption engine tests"
    fi
else
    skip "caption engine" "pip install -e '.[captions]'"
fi

stage "python compiles"
if [ -n "$py" ]; then
    if "$py" -m compileall -q tools; then ok "tools compile"; else fail "compileall"; fi
else
    skip "python compiles" "no interpreter"
fi

stage "ruff"
# `ruff check` is the gate; `ruff format` is NOT run. These tools use a deliberately dense
# style (E701/E702 are ignored on purpose) and reformatting working code to please a
# formatter is how bugs get introduced into things nobody asked to change.
if have ruff; then
    if ruff check tools/; then ok "python clean"; else fail "ruff"; fi
else
    skip "ruff" "uv tool install ruff"
fi

stage "vulture (dead code)"
if have vulture; then
    if out=$(vulture tools/ --min-confidence 80 2>&1); then ok "no dead code"; else
        printf '%s\n' "$out"
        fail "vulture"
    fi
else
    skip "vulture" "uv tool install vulture"
fi

stage "shellcheck"
if have shellcheck; then
    # Include new project scripts, exclude ignored dependencies/cache files, and
    # still lint every tracked script even if its directory is now gitignored.
    if git ls-files --cached --others --exclude-standard -z -- '*.sh' | xargs -0 shellcheck; then
        ok "shell clean"
    else
        fail "shellcheck"
    fi
else
    skip "shellcheck" "brew install shellcheck"
fi

stage "vision ocr helper"
if [ "$(uname -s)" != "Darwin" ]; then
    # Not a gate anywhere but macOS, so this one is a genuine no-op rather than a skip.
    printf '\033[33mSKIP\033[0m vision ocr helper — macOS only\n'
elif [ -x tools/vision/ocr ]; then
    ok "built"
elif [ "${CI_REQUIRE_OCR:-}" = 1 ]; then
    echo "not built — swiftc -O -o tools/vision/ocr tools/vision/ocr.swift"
    fail "ocr helper"
else
    skip "vision ocr helper" "swiftc -O -o tools/vision/ocr tools/vision/ocr.swift"
fi

stage "vision face helper"
if [ "$(uname -s)" != "Darwin" ]; then
    printf 'SKIP vision face helper — macOS only\n'
elif [ -x tools/vision/face ]; then
    ok "built"
else
    skip "vision face helper" "swiftc -O -o tools/vision/face tools/vision/face.swift"
fi

stage "vision swift typecheck"
# Each helper is its own program (each has top-level code), so typecheck them one at a time.
if [ "$(uname -s)" != "Darwin" ]; then
    printf 'SKIP vision swift typecheck — macOS only\n'
elif have swiftc; then
    for helper in ocr face frames; do
        if swiftc -typecheck "tools/vision/$helper.swift"; then ok "$helper.swift"; else fail "swiftc -typecheck $helper.swift"; fi
    done
else
    skip "vision swift typecheck" "xcode-select --install"
fi

printf '\n'
if [ "$status" -ne 0 ]; then
    printf '\033[31mchecks failed\033[0m\n'
elif [ ${#skipped[@]} -gt 0 ]; then
    # Deliberately not "all checks passed". This tree has not been held to the CI bar.
    printf '\033[33mchecks passed, %d gate(s) skipped: %s\033[0m\n' \
        "${#skipped[@]}" "$(printf '%s, ' "${skipped[@]}" | sed 's/, $//')"
    printf 'Install the missing tools, or run with --strict to require them.\n'
else
    printf '\033[32mall checks passed\033[0m\n'
fi
exit "$status"

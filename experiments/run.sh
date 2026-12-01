#!/usr/bin/env bash
# Rebuilds every number on slides 4-6 from the committed code.
#
#   bash experiments/run.sh
#
# Each experiment copies HEAD into a fresh temp folder, applies at most one patch from
# experiments/patches/, runs one test command, and saves its output to experiments/output/.
# Your checkout is never modified. Needs Playwright's Chromium (npx playwright install chromium)
# and port 4321 free. Takes about 6 minutes (with bug 1 or bug 2 applied, some tests wait out timeouts).
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/experiments/output"
mkdir -p "$OUT"
COMMIT="$(git -C "$ROOT" rev-parse HEAD)"

# run NAME PATCH|- COMMAND...
run() {
  local name=$1 patch=$2; shift 2
  local dir; dir="$(mktemp -d)"
  git -C "$ROOT" archive HEAD | tar -x -C "$dir"
  (
    cd "$dir"
    npm ci --no-audit --no-fund >/dev/null 2>&1 || { echo "npm ci failed"; exit 1; }
    [ "$patch" = - ] || git apply "$ROOT/experiments/patches/$patch"
    {
      echo "# experiment: $name"
      echo "# code: $COMMIT, patch: $patch"
      echo "# command: $*"
      echo
      "$@" 2>&1 | sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g'
      local status=${PIPESTATUS[0]}
      echo
      echo "# exit code: $status"
    } > "$OUT/$name.txt"
  )
  rm -rf "$dir"
  echo "$name: $(tail -1 "$OUT/$name.txt")"
}

E2E="npx playwright test tests/e2e/editor.spec.ts:27 --reporter=list"
TIMING="npx playwright test -c experiments/playwright.config.ts --reporter=list"

# Slides 5-6: the offline fix.
run e2e-with-fix            -                          $E2E
run e2e-without-fix         no-offline-listeners.patch $E2E
run timing-with-fix         -                          $TIMING
run timing-without-fix      no-offline-listeners.patch $TIMING

# Slide 4: what the acceptance test catches.
run bug1-acceptance         bug1-drop-edit.patch              npm run check
run bug1-all-vitest         bug1-drop-edit.patch              npm test
run bug2-acceptance         bug2-recovery-drops-record.patch  npm run check
run bug2-all-vitest         bug2-recovery-drops-record.patch  npm test

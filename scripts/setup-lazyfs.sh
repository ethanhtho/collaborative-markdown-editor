#!/usr/bin/env bash
# Builds LazyFS (https://github.com/dsrhaslab/lazyfs) into .lazyfs/ for the power-loss tests.
#
# LazyFS is a FUSE filesystem that keeps written data in its own cache until the program calls
# fsync/fdatasync. The command "lazyfs::clear-cache" throws away everything not yet synced, which
# is what a power cut does to the OS page cache. See tests/power-loss/ and DESIGN.md 6.6.
#
# Needs: g++, cmake, libfuse3-dev, fuse3 (Ubuntu: sudo apt install g++ cmake libfuse3-dev fuse3)
set -euo pipefail

# Pinned: the newest commit when the tests were written (0.3.1 plus five fixes).
LAZYFS_COMMIT=3edad01aa936b81fed9bd64e47e725fc5ef6c977
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/.lazyfs"
SRC="$DEST/src"
BIN="$SRC/lazyfs/build/lazyfs"

missing=()
command -v g++ >/dev/null || missing+=(g++)
command -v cmake >/dev/null || missing+=(cmake)
[ -f /usr/include/fuse3/fuse.h ] || missing+=(libfuse3-dev)
command -v fusermount3 >/dev/null || missing+=(fuse3)
if [ ${#missing[@]} -gt 0 ]; then
  echo "setup-lazyfs: missing ${missing[*]}. Install with: sudo apt install ${missing[*]}" >&2
  exit 1
fi
[ -c /dev/fuse ] || { echo "setup-lazyfs: /dev/fuse not found; FUSE is not available here" >&2; exit 1; }

if [ -x "$BIN" ] && [ "$(git -C "$SRC" rev-parse HEAD 2>/dev/null)" = "$LAZYFS_COMMIT" ]; then
  echo "setup-lazyfs: already built at $BIN"
  exit 0
fi

mkdir -p "$DEST"
if [ ! -d "$SRC/.git" ]; then
  git clone --quiet https://github.com/dsrhaslab/lazyfs.git "$SRC"
fi
git -C "$SRC" fetch --quiet origin
git -C "$SRC" checkout --quiet "$LAZYFS_COMMIT"

(cd "$SRC/libs/libpcache" && ./build.sh)
(cd "$SRC/lazyfs" && ./build.sh)

[ -x "$BIN" ] || { echo "setup-lazyfs: build finished but $BIN is missing" >&2; exit 1; }
echo "setup-lazyfs: built $BIN"

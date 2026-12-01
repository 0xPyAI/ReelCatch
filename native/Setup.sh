#!/bin/sh
set -eu
bundle=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
exec python3 "$bundle/native/reelcatch_youtube.py" --install --extension-dir "${1:-$bundle/chromium}"

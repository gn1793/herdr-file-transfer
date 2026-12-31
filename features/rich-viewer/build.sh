#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$(uname)" = Darwin ]; then
  compiler="${CC:-cc}"
  libs=""
  if command -v pkg-config >/dev/null && pkg-config --atleast-version=2.52 librsvg-2.0; then
    libs="-DHRV_RSVG $(pkg-config --libs --cflags librsvg-2.0)"
  elif ! command -v rsvg-convert >/dev/null 2>&1; then
    echo "Install librsvg with pkg-config or provide rsvg-convert on PATH." >&2
    exit 1
  fi
  "$compiler" -Wall -Wextra -Os -framework JavaScriptCore engine.c $libs -o hrv-render
  "$compiler" -Wall -Wextra -Os -framework CoreFoundation -framework CoreGraphics -framework ImageIO image.c -o hrv-image
fi

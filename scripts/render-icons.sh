#!/bin/bash
# Renders the PNG icons Chromium needs from extension/icons/icon.svg. Needs rsvg-convert (librsvg).
set -euo pipefail
icons_dir="$(cd "$(dirname "$0")/../extension/icons" && pwd)"
for size in 16 32 48 128; do
    rsvg-convert --width "$size" --height "$size" "$icons_dir/icon.svg" --output "$icons_dir/icon-$size.png"
done

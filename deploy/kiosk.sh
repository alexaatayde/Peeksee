#!/usr/bin/env bash
# PeekSee kiosk-mode Chromium for the 7-inch 1024x600 touchscreen.
#
#   deploy/kiosk.sh   (or add as an autostart entry — see SD-IMAGE.md)
#
# Flags: kiosk mode, no restore prompts, no info bars, 16 MB cache in RAM,
# touch enabled, and the PWA served by the backend on port 3000.

set -euo pipefail

URL="${PEEKSEE_URL:-http://127.0.0.1:3000}"

exec chromium-browser \
  --kiosk \
  --noerrdialogs \
  --disable-infobars \
  --disable-session-crashed-bubble \
  --disable-translate \
  --touch-events=enabled \
  --disk-cache-size=16777216 \
  --window-size=1024,600 \
  --window-position=0,0 \
  --app="$URL"

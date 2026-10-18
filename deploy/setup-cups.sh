#!/usr/bin/env bash
# PeekSee CUPS setup (Increment 4): install CUPS, add the operator to the
# lpadmin group, and accept jobs. Run once on the Pi with sudo.
#
#   sudo bash deploy/setup-cups.sh [printer-uri]
#
# `printer-uri` is optional (e.g. ipp://192.168.1.50/ipp/print for a network
# printer, or usb://... for USB). Without it, the operator can add printers
# from the CUPS web UI at http://<pi>:631 (user: peeksee, group lpadmin).

set -euo pipefail

PRINTER_URI="${1:-}"

echo "== Installing CUPS =="
apt-get update
apt-get install -y cups cups-client

echo "== Enabling CUPS =="
systemctl enable --now cups

# Local administration: the PeekSee operator user manages printers.
usermod -a -G lpadmin peeksee 2>/dev/null || true

if [ -n "$PRINTER_URI" ]; then
  echo "== Adding printer $PRINTER_URI =="
  lpadmin -p PeekSee-Printer -E -v "$PRINTER_URI" -m everywhere || \
    lpadmin -p PeekSee-Printer -E -v "$PRINTER_URI"
  lpadmin -d PeekSee-Printer
else
  echo "== No printer URI given — add one from the CUPS web UI (http://<pi>:631) =="
fi

echo "== Done. The backend prints with: PRINTER_MODE=cups PRINTER_NAME=PeekSee-Printer =="

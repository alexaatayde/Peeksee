# PeekSee SD image build notes

How to turn a fresh Raspberry Pi 5 (8 GB) into a PeekSee screening device.
The whole system runs from one SD card: backend + SQLCipher DB, Python
sidecar, CUPS, and the kiosk browser. No internet is needed to operate —
only for the initial setup.

## 1. Base system

1. Flash **Raspberry Pi OS Lite (64-bit, Bookworm+)** with the Raspberry Pi Imager.
   In Imager's advanced settings set hostname `peeksee`, user `peeksee`,
   enable SSH, and (recommended) configure Wi-Fi.
2. Boot the Pi, `ssh peeksee@peeksee.local`.
3. Update: `sudo apt update && sudo apt full-upgrade -y`.

## 2. Hardware prerequisites

- IMX219 NoIR camera: enable nothing special for libcamera (Pi 5 uses libcamera natively).
  Verify: `libcamera-hello --list-cameras`.
- IR/white LED PWM: Pi 5 needs the kernel PWM overlay — see `docs/hardware.md`
  (dtoverlay lines, `PWM_CHIP`/`PWM_PERIOD_NS` env). **Unverified on-device
  until the hardware build** (marked in the checklist).
- 7-inch 1024x600 touchscreen: connects over DSI (official display) or HDMI+USB touch.
  Kiosk mode assumes 1024x600 — `deploy/kiosk.sh` sets the window size.

## 3. Software install

```bash
# Node 20+ and Python 3.11
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs python3.11 python3.11-venv chromium-browser cups cups-client
sudo usermod -a -G lpadmin peeksee

# Code
sudo mkdir -p /opt/peeksee && sudo chown peeksee:peeksee /opt/peeksee
cd /opt/peeksee
git clone https://github.com/<your-org>/Peeksee.git .   # or copy the release archive

# Backend build
cd backend
npm ci
npm run build

# Sidecar venv
cd ../sidecar
python3.11 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
# Exact, hash-checked versions (see sidecar/README.md, "Install")
.venv/bin/pip install --require-hashes -r requirements.lock.txt

# Frontend build (the backend serves the built PWA)
cd ../frontend
npm ci
npm run build

# Model
mkdir -p ../sidecar/models/efficientnet
# place model_int8.onnx there (not in git — models/*.onnx is gitignored)

# Environment (full reference: section 6 below). The systemd unit already sets
# NODE_ENV=production; keep it here too so the file is self-describing.
# Do NOT copy a dev backend/.env onto the Pi (see section 6).
sudo mkdir -p /etc/peeksee
sudo tee /etc/peeksee/peeksee.env > /dev/null <<'EOF'
NODE_ENV=production
DB_KEY=<generated: npm run keygen>
JWT_SECRET=<generated: npm run keygen>
SUPERADMIN_EMAIL=superadmin@<your-rhu>.ph
SUPERADMIN_PASSWORD=<a strong password>
HARDWARE_MODE=raspberrypi
INFERENCE_MODE=onnx
PRINTER_MODE=cups
GPIO_MODE=raspberrypi
SIDECAR_URL=http://unix:/run/peeksee/sidecar.sock:
# HTTPS (target, docs/pi-https.md): true. Bench testing over plain HTTP: false.
COOKIE_SECURE=true
# Patient email links point at the online Patient portal (docs/pi-https.md).
APP_BASE_URL=https://portal.peeksee.ph
# Email relay: optional, all five or none. Without it (or offline) emails are
# queued and sent once SMTP is reachable. Staff work offline; patients sign in
# (online portal) after confirming their email.
SMTP_HOST=<smtp host>
SMTP_PORT=587
SMTP_USER=<smtp user>
SMTP_PASS=<smtp password>
SMTP_FROM=PeekSee <no-reply@<your-rhu>.ph>
EOF
sudo chmod 600 /etc/peeksee/peeksee.env

# Services
sudo cp /opt/peeksee/deploy/peeksee-backend.service /etc/systemd/system/
sudo cp /opt/peeksee/deploy/peeksee-sidecar.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now peeksee-sidecar peeksee-backend

# Printer (optional)
sudo bash /opt/peeksee/deploy/setup-cups.sh

# Kiosk autostart (labwc/wayfire autostart file or ~/.config/autostart)
mkdir -p ~/.config/autostart
cat > ~/.config/autostart/peeksee-kiosk.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=PeekSee Kiosk
Exec=/opt/peeksee/deploy/kiosk.sh
X-GNOME-Autostart-enabled=true
EOF
```

## 4. Verify

- `curl http://127.0.0.1:3000/api/health` → camera/inference/printer status.
- Open `https://peeksee.lan` (HTTPS, see `docs/pi-https.md`; bench units:
  `http://peeksee.local:3000` with `COOKIE_SECURE=false`) — the PWA loads, the
  mock label is gone (real modes), and a capture preview streams.
- `sudo journalctl -u peeksee-backend -u peeksee-sidecar -f` for logs.

## 5. Backups

`node /opt/peeksee/deploy/backup-db.mjs /opt/peeksee/backups/peeksee.db`
(needs DB_PATH/DB_KEY in the environment — source `/etc/peeksee/peeksee.env`).
Schedule nightly with cron:

```
0 2 * * * cd /opt/peeksee/backend && . /etc/peeksee/peeksee.env && node deploy/backup-db.mjs
```

Keep the DB_KEY safe — the backup is useless without it.

## 6. Environment variables (complete list)

Read by `backend/src/config.ts` from `/etc/peeksee/peeksee.env` (systemd
`EnvironmentFile`). **Required** = the backend refuses to start without it.
**Set on Pi** = has a default, but the default is wrong for a Pi.

| Variable | Status | Default | Pi value / notes |
|---|---|---|---|
| `NODE_ENV` | Set on Pi | `development` | `production` — also set in the systemd unit. Without it the PWA is not served. |
| `DB_KEY` | **Required** | — | ≥ 16 chars, `npm run keygen`. Keep a copy off the Pi; backups need it. |
| `JWT_SECRET` | **Required** | — | ≥ 16 chars, `npm run keygen`. |
| `SUPERADMIN_EMAIL` | **Required** | — | Seeded on first start. |
| `SUPERADMIN_PASSWORD` | **Required** | — | ≥ 8 chars. Change after first sign-in. |
| `HARDWARE_MODE` | Set on Pi | `mock` | `raspberrypi` |
| `GPIO_MODE` | Set on Pi | `mock` | `raspberrypi` |
| `INFERENCE_MODE` | Set on Pi | `mock` | `onnx` |
| `PRINTER_MODE` | Set on Pi | `mock` | `cups` (keep `mock` if no printer) |
| `SIDECAR_URL` | Set on Pi | `http://127.0.0.1:8400` | `http://unix:/run/peeksee/sidecar.sock:` |
| `COOKIE_SECURE` | Set on Pi | `false` | `true` with HTTPS; `false` only for HTTP bench testing (see `docs/pi-https.md`). |
| `APP_BASE_URL` | Set on Pi | — | The online Patient portal URL (e.g. `https://portal.peeksee.ph`); used in email links. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Optional (all or none) | — | None set = email off; emails wait in the outbox. Offline = queued and sent when the network returns. A partial set stops startup. |
| `MAIL_FROM` | Refused | — | Remove it; use `SMTP_FROM`. |
| `EMAIL_MODE` | Ignored | — | Legacy; leave unset. |
| `PWM_CHIP` | Confirm | `pwmchip2` | Check `ls /sys/class/pwm/` (`docs/hardware.md`). |
| `PWM_PERIOD_NS` | Optional | `1000000` | 1 kHz. |
| `PORT` | Optional | `3000` | Behind the HTTPS proxy, leave 3000. |
| `DB_PATH` | Optional | `./data/peeksee.db` | Relative to `/opt/peeksee/backend` (the unit's writable path). |
| `DATA_DIR` | Optional | `./data` | Captures and reports. Must stay under `/opt/peeksee/backend/data`. |
| `JWT_EXPIRES_MINUTES` | Optional | `60` | |
| `EMAIL_VERIFICATION_TTL_MINUTES` | Optional | `1440` | |
| `CAPTURE_SHOTS` | Optional | `3` | 1–5. |
| `GRADCAM_BUDGET_MS` | Optional | `500` | |
| `SIDECAR_TIMEOUT_MS` | Optional | `15000` | |
| `PRINTER_NAME` | Optional | `''` | CUPS queue; empty = default printer. |
| `REGISTER_RATE_LIMIT_MAX` / `_WINDOW_MS` | Optional | `10` / 15 min | |
| `LOGIN_RATE_LIMIT_MAX` / `_WINDOW_MS` | Optional | `60` / 15 min | Shared kiosk: keep generous. |
| `MOCK_CAMERA_FAIL`, `MOCK_PRINTER_FAIL` | Dev only | `false` | Never set on a Pi. |

**`backend/.env` must not exist on the Pi.** In development the backend loads
`backend/.env` and lets it override the environment. With `NODE_ENV=production`
the backend **refuses to start** while that file exists (clear error in
`journalctl -u peeksee-backend`), so it can never replace `/etc/peeksee/peeksee.env`
(including `DB_KEY`). Install from a clean checkout or release archive.

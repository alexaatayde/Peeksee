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
.venv/bin/pip install -r requirements.txt

# Frontend build (the backend serves the built PWA)
cd ../frontend
npm ci
npm run build

# Model
mkdir -p ../sidecar/models/efficientnet
# place model_int8.onnx there (not in git — models/*.onnx is gitignored)

# Environment
sudo mkdir -p /etc/peeksee
sudo tee /etc/peeksee/peeksee.env > /dev/null <<'EOF'
DB_KEY=<generated: npm run keygen>
JWT_SECRET=<generated: npm run keygen>
SUPERADMIN_EMAIL=superadmin@<your-rhu>.ph
SUPERADMIN_PASSWORD=<a strong password>
HARDWARE_MODE=raspberrypi
INFERENCE_MODE=onnx
PRINTER_MODE=cups
GPIO_MODE=raspberrypi
SIDECAR_URL=http://unix:/run/peeksee/sidecar.sock:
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
- Open `http://peeksee.local:3000` in a browser — the PWA loads, the mock
  label is gone (real modes), and a capture preview streams.
- `sudo journalctl -u peeksee-backend -u peeksee-sidecar -f` for logs.

## 5. Backups

`node /opt/peeksee/deploy/backup-db.mjs /opt/peeksee/backups/peeksee.db`
(needs DB_PATH/DB_KEY in the environment — source `/etc/peeksee/peeksee.env`).
Schedule nightly with cron:

```
0 2 * * * cd /opt/peeksee/backend && . /etc/peeksee/peeksee.env && node deploy/backup-db.mjs
```

Keep the DB_KEY safe — the backup is useless without it.

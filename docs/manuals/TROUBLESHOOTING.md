# PeekSee Troubleshooting

## Services (on the Pi)

```bash
sudo systemctl status peeksee-backend peeksee-sidecar
sudo journalctl -u peeksee-backend -u peeksee-sidecar -f   # live logs
curl http://127.0.0.1:3000/api/health                      # camera/inference/printer status
```

| Symptom | Likely cause | Fix |
|---|---|---|
| `peeksee-backend` fails to start | `peeksee.env` missing/bad | Check `/etc/peeksee/peeksee.env` exists, `DB_KEY`/`JWT_SECRET` ≥16 chars, permissions 600 |
| Database "file is not a database" | Wrong `DB_KEY` | The DB is AES-256 encrypted; the key must match the one used at creation. Restore from backup with the original key |
| `MODEL_UNAVAILABLE` in the UI | Model file missing | Place `model_int8.onnx` at `sidecar/models/efficientnet/model_int8.onnx`; restart `peeksee-sidecar` |
| `SIDECAR_UNAVAILABLE` | Sidecar down | `sudo systemctl restart peeksee-sidecar`; confirm the socket `/run/peeksee/sidecar.sock` exists and `SIDECAR_URL` matches |
| Camera black/absent | Ribbon cable / camera not detected | `libcamera-hello --list-cameras`; reseat the ribbon; `HARDWARE_MODE=raspberrypi` only on the Pi |
| LEDs not switching (IR/white) | PWM overlay missing | See `docs/hardware.md` — Pi 5 uses the kernel PWM overlay (`PWM_CHIP`); GPIO_MODE=raspberrypi |
| Print queue stuck at "failed" | CUPS/printer | `lpstat -t`; ensure `PRINTER_MODE=cups` and the printer name matches `PRINTER_NAME`; run `deploy/setup-cups.sh` |
| Kiosk shows a blank screen | Backend not up | Kiosk loads `http://127.0.0.1:3000` — start `peeksee-backend` first |
| Browser stuck on an old version | Service worker | The app shows "A new version of PeekSee is ready" — tap **Reload now**; or rebuild the frontend and restart the backend |

## Browser/offline

- **Offline banner** = the browser lost the connection to the Pi (the Pi
  keeps working). Queued registrations/edits sync automatically; records
  show Local/Pending/Synced badges. Conflicts (server edited after an
  offline edit) show a red Conflict chip — review before saving again.
- **Session expiry**: after 60 minutes idle the app returns to sign-in;
  the offline cache is wiped (privacy policy).
- **Logout wipes the offline data** — expected.

## Backups & restore

```bash
cd /opt/peeksee/backend && . /etc/peeksee/peeksee.env && node deploy/backup-db.mjs
```

Restore: stop `peeksee-backend`, copy the backup over `data/peeksee.db`,
start the service. The same `DB_KEY` is required.

## Support data to collect

- `journalctl -u peeksee-backend -u peeksee-sidecar -n 200`
- `/api/health` output
- The screening code shown on the results page (e.g. `P001_20261006_1030`)
- Whether the amber mock-mode banner was visible

Logs never contain patient data, passwords, or stack traces (redaction is
enforced in the backend logger).

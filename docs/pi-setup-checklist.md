# Raspberry Pi setup & migration checklist

**Status: prepared, not executed.** No Pi has been set up and no real screenings exist yet
(2026-10-29). Work through this when the hardware is complete. Full install commands are in
[`deploy/SD-IMAGE.md`](../deploy/SD-IMAGE.md); HTTPS setup is proposed in [`pi-https.md`](pi-https.md); this list covers what to check and the gaps that
document doesn't mention.

## 0. Before you image the SD card

- [ ] Merge these branches into the release you deploy (each one changes behaviour the Pi relies on):
  - `fix/eye-laterality`: OD = **right** eye, OS = **left** eye in the UI and PDF reports.
  - `feat/auto-patient-id`: migration **008**, Patient ID assigned automatically at registration.
  - `feat/results-release`: migration **009**, results stay `pending_review` until staff release them.
  - `fix/admin-bugs`: delete error handling, live timer from first capture, role-based route guards.
- [ ] Build from that release: `backend` (`npm ci && npm run build`), `frontend` (`npm run build`), sidecar venv.
- [ ] Place the model at `/opt/peeksee/sidecar/models/efficientnet/model_int8.onnx` (not in git).

## 1. How the Pi fits in (no separate backend)

- The Pi **is** the server: Express + the encrypted SQLite database + the vision sidecar all run on it
  (`peeksee-backend` and `peeksee-sidecar` systemd services). There is no cloud or central server and
  nothing syncs upstream.
- Devices connect to the Pi over its LAN or hotspot: the Pi's own touchscreen browser (kiosk), staff
  tablets, and patient phones all open `http://peeksee.local:3000` (or the Pi's IP).
- "Offline" means a browser lost its connection to the Pi. Walk-in registrations and edits made then
  are queued (encrypted) in that browser and sent to the Pi automatically via `POST /api/sync` when it
  reconnects. They get their Patient ID when they arrive (migration 008).
- Staff work fully offline on the Pi: walk-ins, screening, review and release. Patients use the
  **online Patient portal** (decision 2026-10-30, see `architecture-online.md`) and sign in after
  confirming their email. Verification emails wait in the outbox and are sent when the Pi is online
  (links that expired meanwhile are dropped; the patient can request a new one). Admins can confirm
  an address in person with **Mark Email Verified**.

## 2. Configuration: `/etc/peeksee/peeksee.env` (mode 600)

| Variable | Pi value | Note |
|---|---|---|
| `NODE_ENV` | `production` | Required: without it the backend does not serve the web app. Now set in `deploy/peeksee-backend.service` and the `SD-IMAGE.md` env block. |
| `DB_KEY`, `JWT_SECRET` | generate with `npm run keygen` | **Store `DB_KEY` off the Pi.** Backups are useless without it. |
| `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD` | real account | Created on first start. Change the password after first sign-in. |
| `HARDWARE_MODE`, `GPIO_MODE` | `raspberrypi` | |
| `CAMERA_TUNING_FILE`, `CAMERA_AWB_GAINS` | leave empty | Optional, **experimental**. Empty = default tuning + auto white balance. The Nov 9 bench values (`imx219_noir.json`, `1.45,1.05`) are not calibrated for the LED enclosure. See `.env.example`. |
| `INFERENCE_MODE` | `onnx` | |
| `PRINTER_MODE` | `cups` (or `mock` if no printer) | Run `deploy/setup-cups.sh` for CUPS. |
| `SIDECAR_URL` | `http://unix:/run/peeksee/sidecar.sock:` | |
| `PWM_CHIP`, `PWM_PERIOD_NS` | confirm on device | Default `pwmchip2` / 1 kHz is **unverified**, see `docs/hardware.md`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | relay, or none | Optional (all five or none). Offline or unset: emails are queued and sent when reachable. Patient sign-in waits for email confirmation. |
| `APP_BASE_URL` | `https://portal.peeksee.ph` | Email links go to the online Patient portal (patients don't connect to the Pi). |
| `COOKIE_SECURE` | `true` | Target is HTTPS (`docs/pi-https.md`). `false` only for HTTP bench testing. |
| `MOCK_CAMERA_FAIL`, `MOCK_PRINTER_FAIL` | unset | Dev only. |

- [ ] **No `backend/.env` on the Pi.** In production the backend refuses to start while it exists
  (it would otherwise override the systemd settings, including `DB_KEY`); the error is in
  `journalctl -u peeksee-backend`.
- [ ] Never run `npm run seed:dev` on the Pi (it creates sample accounts and patients).

## 3. Database & migrations

Migrations run **automatically** when `peeksee-backend` starts (numbered `.sql` files in
`backend/migrations/`, each once, inside a transaction). Nothing to run by hand.

| Migration | What it does on a fresh Pi |
|---|---|
| 001–007 | Base schema: users/roles, patients, screenings, AI results, reports/print, sessions, email verification. |
| 008_auto_patient_id | Trigger: every new patient gets the next `P###` automatically. Back-fill: nothing to do on an empty DB. |
| 009_results_release | Screening statuses `pending_review` → `released` (`completed` removed). Nothing to convert on an empty DB. |

- [ ] After first start, confirm all migrations applied: `sudo journalctl -u peeksee-backend` shows a clean
  start, and `schema_migrations` lists 001–009 (`cd backend && npm run db:tables` with the env sourced).
- [ ] **No data migration is needed today**: there are no screenings anywhere.
- [ ] If a Pi ever runs a build **older** than `fix/eye-laterality` with real patients, stop before upgrading:
  back it up, then check the saved eye data with the team. In that old build "Scan Left Eye" stored
  `od`, so those rows would need their eye codes swapped.

## 4. First-boot checks

- [ ] `curl http://127.0.0.1:3000/api/health`: `db: true`, camera `ready`, inference ok, printer available.
- [ ] No "mock" labels in the UI (real modes active).
- [ ] `ls /sys/class/pwm/` matches `PWM_CHIP`; IR and white LEDs switch from the LED panel in a session.
- [ ] SuperAdmin signs in at `/login/admin`; create the Admin and Health Worker accounts from **Users**.
- [ ] Register a test walk-in: it shows a `P###` Patient ID immediately (no verify step).
- [ ] Patient files are encrypted at rest: `cd backend && npm run files:encrypt -- --check` (env sourced) reports 0
  unencrypted files. The backend refuses to start in production if any are found. Changing `DB_KEY` later would
  require re-encrypting every file as well as the database.
- [ ] Back up: `node deploy/backup-db.mjs` with the env sourced; schedule the nightly cron from `SD-IMAGE.md`.

## 5. Laterality check on the first real capture (sign-off required)

Do this with the clinical lead before any patient screening. Use a staff volunteer.

1. [ ] Start a session, choose **Scan Right Eye**, and physically position the volunteer's **right** eye.
2. [ ] Capture and analyze. Check:
   - session header and Session panel show **OD**;
   - result card title reads **RIGHT EYE — AI Screening Result**;
   - generate the Provider Medical Chart: the image appears in the **RIGHT EYE** column.
3. [ ] Check the image isn't mirrored: in a standard (non-mirrored) right-eye fundus photo, the optic disc is
   on the **right** of the image. If it appears on the left, the camera/optics flip the image; fix
   it in the camera configuration before go-live and repeat this test.
4. [ ] Screen the other eye (**Screen other eye** → OS): it reads **LEFT EYE** and the disc is on the left.
5. [ ] Clinical lead signs off below.

| Check | Result | Initials / date |
|---|---|---|
| OD labelled Right Eye (UI + PDF) | | |
| OS labelled Left Eye (UI + PDF) | | |
| Image orientation not mirrored | | |

## 6. Results-release smoke test

- [ ] Finish the test session: status is **pending review**.
- [ ] Sign in as the linked test patient on a phone: the screening shows as **Pending Results**, not openable.
- [ ] Release the results (Health Worker). Until the redesign adds the button, use
  `POST /api/screenings/:id/release` from a signed-in staff session.
- [ ] Before release, Print and Download of the result-bearing reports are refused (Preview works); after release both work.
- [ ] The patient now sees the result and can open the PDF; Activity Logs show **Results Released** with who and when.

## Open items to settle before go-live

- HTTPS is decided (`pi-https.md`): local PeekSee CA on staff devices for the Pi; public domain +
  Let's Encrypt for the online portal. Fit the Pi 5 RTC battery so TLS to the portal works after offline periods.
- How post-release corrections (`_v1 → _v2`) work; see the comments on the release and regenerate routes in
  `backend/src/routes/screenings.ts`.

# PeekSee

Portable, AI-assisted **preliminary** cataract screening for Rural Health
Units. A Raspberry Pi 5 with an IMX219 NoIR camera and IR/white LED
illumination captures fundus images; an INT8 EfficientNet model classifies
them (Normal / Referral Needed). PeekSee outputs a **screening result, not a
diagnosis** — results must be reviewed by an ophthalmologist.

## Stack (as implemented)

- **Frontend**: Vite + React 18 + TypeScript + React Router + Zustand +
  vite-plugin-pwa (Workbox service worker), idb + WebCrypto AES-GCM for the
  offline cache.
- **Backend**: Node 20 + Express 4 + TypeScript + Socket.IO 4 + zod + pino.
- **Database**: SQLite with SQLCipher (AES-256, `better-sqlite3-multiple-ciphers`),
  plain numbered `.sql` migrations.
- **Auth**: JWT in an httpOnly `SameSite=Strict` cookie, argon2id hashes,
  portal-bound sessions (Admin / Health Worker / Patient), rate-limited
  sign-in/sign-up, CSRF same-origin guard, helmet security headers.
- **Vision/AI**: Python 3.11 sidecar (FastAPI + OpenCV + ONNX Runtime)
  owning preprocessing and inference; Grad-CAM when it fits the latency
  budget. The preprocessing module is shared with training
  (`sidecar/app/preprocess/`).
- **Camera**: libcamera-vid MJPEG preview (15 fps) and libcamera-still
  captures (3280×2464), triple-shot temporal averaging.
- **PDF/print**: PDFKit reports (Provider Medical Chart + Patient
  Information Sheet), CUPS printing via `lp`.
- **Tests**: Vitest + Supertest (backend), Vitest (frontend), pytest
  (sidecar), Playwright (workflows, viewports, axe-core, offline sync).

## Development install (Windows/Linux/macOS)

Requires Node 20+.

```bash
git clone <repo-url> && cd Peeksee
npm install
npm run keygen                # prints a DB_KEY
cp .env.example backend/.env  # fill in DB_KEY, JWT_SECRET, SUPERADMIN_*
npm run db:init               # create + migrate the database
npm run seed:dev              # required for the Admin/Healthworker/Patient test logins (SEED_* in .env)
npm run dev                   # backend on :3000 (mocks) + Vite on :5173
```

> Server startup re-creates only the SuperAdmin. After deleting or resetting
> `backend/data/peeksee.db`, re-run `npm run seed:dev` to restore the Admin,
> Healthworker and Patient dev accounts (it is idempotent).

> npm ≥ 11 gates dependency install scripts by default. If the native
> modules fail to load, run
> `npm approve-scripts better-sqlite3-multiple-ciphers argon2 esbuild && npm rebuild better-sqlite3-multiple-ciphers argon2`.

Open http://localhost:5173. Default modes are mock (labeled in the UI);
switch any provider with the `*_MODE` env vars.

## Tests

```bash
npm test                      # backend (Vitest+Supertest) + frontend (Vitest)
npm run test:e2e              # Playwright viewport/workflow suite (needs the dev stack running)
npm run test:e2e:ci           # Playwright CI mode: builds the PWA + 4 isolated mock backends, no dev stack
cd sidecar && pytest          # sidecar unit/API tests (needs the Python venv; unverified on machines without Python)
```

## Pi deployment

Full guide: `deploy/SD-IMAGE.md` (systemd units, CUPS setup, kiosk Chromium,
SD build notes). Manuals: `docs/manuals/` (Admin guide, Operator quick
guide, Troubleshooting). Backups: `node deploy/backup-db.mjs` (encrypted,
`VACUUM INTO`).

## Environment variables

See `.env.example` for the full annotated list. The important ones:

| Variable | Purpose |
|---|---|
| `DB_KEY` | SQLCipher key (required, ≥16 chars) |
| `JWT_SECRET` | session signing secret (required, ≥16 chars) |
| `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD` | seeded SuperAdmin bootstrap |
| `HARDWARE_MODE` | `mock` \| `raspberrypi` (IMX219 + LEDs; needs `GPIO_MODE=raspberrypi`) \| `pi-camera-only` (real IMX219 without the illumination hardware; needs `GPIO_MODE=mock`, never drives GPIO, every capture is "Development / Not for clinical use" and can't be released) |
| `INFERENCE_MODE` | `mock` \| `onnx` |
| `PRINTER_MODE` | `mock` \| `cups` |
| `GPIO_MODE` | `mock` \| `raspberrypi` |
| `SIDECAR_URL` | sidecar location (`http://127.0.0.1:8400`, or `http://unix:/run/peeksee/sidecar.sock:`) |
| `GRADCAM_BUDGET_MS` | Grad-CAM latency budget |
| `CAPTURE_SHOTS` | exposures per capture (3 = triple shot) |
| `MOCK_CAMERA_FAIL` / `MOCK_PRINTER_FAIL` | exercise failure UI states (mock providers only) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | patient verification email relay (real SMTP via nodemailer — there is no mock mode). **Optional, all-or-nothing**: set all five or none (email off; messages wait in the outbox and are sent once SMTP is set and reachable). A partial set stops startup. `SMTP_FROM` is the sender on every email; `MAIL_FROM` is no longer supported. `backend/.env` overrides variables already set in the shell (development only — with `NODE_ENV=production` the backend refuses to start while `backend/.env` exists). Gmail example in `.env.example` |
| `APP_BASE_URL` | base URL for the verification link inside emails. **Must be an address the patient's phone can actually reach** — the unit's LAN address or hostname (e.g. `http://192.168.1.50:3000`), never `localhost` in production. Unset → the request origin is used (local development only) |

Patient sign-in requires **two separate checks**: the emailed verification link
(24 h, single-use, real SMTP) and the Admin's identity verification (Patient ID
issuance). For offline units, an Admin can mark a patient's email as verified
manually from the patient record (reason required, audit-logged).

## Evaluation tooling

`scripts/eval/` — 5-fold CV / held-out evaluation, ophthalmologist
concordance, and the usability log format (see `scripts/eval/README`-style
docs in each file). Run with the sidecar venv active.

## Layout

```
frontend/   React PWA (pages, components, stores, lib/offline, styles)
backend/    Express API + SQLCipher (routes, services, migrations, tests)
sidecar/    Python preprocessing + ONNX inference (importable by training)
deploy/     systemd units, CUPS setup, kiosk, DB backup, SD image notes
scripts/    keygen, e2e server farm, evaluation tooling
docs/       Stitch source of truth, architecture, checklist, manuals
```

Final report (structure, endpoints, schema, integrations, test results,
limitations): `docs/FINAL-REPORT.md`.

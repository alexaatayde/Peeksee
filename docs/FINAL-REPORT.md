# PeekSee — Final Report (Increment 4 / 100%)

Portable AI-assisted **preliminary** cataract screening for Rural Health
Units. This report covers the complete system as built and verified through
Increment 4 (offline, hardening, evaluation tooling, deployment).

## 1. Structure

```
frontend/   React 18 PWA — pages, shared components, stores (Zustand),
            lib/offline (WebCrypto + idb + sync engine), styles
backend/    Node 20 + Express 4 — routes, services (camera, gpio,
            inference, imageProcessing, printer, report, audit), socket,
            SQLCipher migrations, Vitest+Supertest tests
sidecar/    Python 3.11 — FastAPI app, preprocess/ (training-shared
            pipeline), inference/ (ONNX Runtime + Grad-CAM), pytest suite
deploy/     systemd units, CUPS setup, kiosk Chromium, encrypted DB
            backup, SD image build notes
scripts/    keygen, e2e server farm, evaluation tooling (CV, concordance,
            usability)
docs/       Stitch source of truth, architecture, checklist, manuals,
            screenshots, this report
tests/e2e/  Playwright: workflow, offline sync, viewport/axe audits
```

## 2. Stack (actually implemented)

Frontend: Vite, React 18, TypeScript, React Router, Zustand,
vite-plugin-pwa (Workbox), idb, WebCrypto AES-GCM. Backend: Node 20,
Express 4, Socket.IO 4, zod, pino (redacted), helmet. Database: SQLite +
SQLCipher (better-sqlite3-multiple-ciphers), numbered `.sql` migrations
(001–005). Auth: JWT (httpOnly, SameSite=Strict) with portal claim, argon2id,
sessions registry, rate limiting, same-origin CSRF guard. Vision: Python
sidecar (FastAPI, OpenCV, ONNX Runtime INT8) over a Unix socket/TCP.
Camera: libcamera-vid MJPEG preview + libcamera-still triple-shot capture.
PDF: PDFKit; printing: CUPS `lp`.

## 3. Pages

Landing; Sign-in ×3 portals; Sign-up ×3 portals; Forgot password; Dashboard;
Patients directory (+ new patient, profile with verification); Screening
wizard (preparation → IR alignment → capture → processing → result);
Results page (reports, print queue, timings); Activity Logs; Settings
(Account & Profile / Session & Device); Users (SuperAdmin). All recreated
from the Stitch HTML with loading/empty/error states; patient portal
screens are the next phase (own-record page is the interim patient home).

## 4. Endpoints

Auth: `POST /api/auth/:portal/login|signup` (+ legacy shims), `logout`, `me`.
Camera: `status`, `preview` (MJPEG), `capture`, `captures/:file`. GPIO:
`status`, `mode`, `intensity`. Patients: CRUD + `verify`, `age`, `screenings`.
Screenings: create/capture/analyze/finish/cancel/timings + reports
(`generate`, `regenerate`, `pdf`, `print`, list). Print: `queue`. Users:
list/create/approve/reject/patch. Dashboard: `stats`. Audit: `audit-logs`
(+ `export.csv`). Settings: `profile`, `password`, `sessions`, `sessions/revoke`.
Sync: `POST /api/sync`. Meta: `meta`, `facilities`, `health`.

## 5. Schema (migrations)

`001_init` roles/users/facilities/audit_logs/system_settings ·
`002_patient_registrations` · `003_patients_screenings`
(patients/screenings/screening_images) · `004_ai_results_reports_print`
(ai_results, reports, pairing_tokens, print_jobs, triple-shot columns) ·
`005_sessions` (device sessions for revoke). SQLCipher-encrypted at rest.

## 6. Hardware integrations

IMX219 NoIR (libcamera-vid/still), 850 nm IR + 6500K white LED PWM (Pi 5
kernel overlay + sysfs), 7-inch 1024×600 touchscreen (kiosk Chromium), CUPS
printing. Mock providers for camera/GPIO/inference/printer with mandatory
UI labels; forced-failure switches for error-state testing.

## 7. AI integration

Sidecar `/preprocess` + `/infer`; locked pipeline (triple-exposure temporal
average → CLAHE → bilateral → artifact suppression → resize 224 → normalize)
shared with training; ONNX Runtime INT8 EfficientNet; budget-gated Grad-CAM
(exact via GAP→linear weights); output contract
`{classification, confidence, inferenceTimeMs, modelVersion}` persisted in
`ai_results`.

## 8. Offline / PWA

App shell cache-first; view-only API GETs network-first with cached
fallback; everything else network-only. Offline indicator banner; update
prompt. IndexedDB holds ONLY encrypted pending writes + a bounded
recent-record cache (AES-GCM, key derived from the password at login, kept
per-tab in sessionStorage, wiped on logout/session expiry). Sync engine with
client-UUID idempotency, exponential-backoff retry, LWW patient updates with
conflict flags, Local/Synced/Pending badges. Offline-supported:
registration, record viewing, record edits.

## 9. Mock modes

`HARDWARE_MODE` / `INFERENCE_MODE` / `PRINTER_MODE` / `GPIO_MODE` switch
providers; the UI labels all active mocks and the results page marks
mock timings "unmeasured on real hardware".

## 10. Test results (all run 2026-10-06)

| Suite | Result |
|---|---|
| Backend (Vitest + Supertest, 18 files) | **122/122** |
| Frontend (Vitest, 8 files) | **28/28** |
| Playwright legacy (dev stack): phase1+2+portal-auth+brand-logo+offline-sync+responsive+a11y | **52/52** |
| Playwright CI (4 isolated mock backends + SW): phase3 + offline-reload | **5/5** |
| Fresh-clone install (README commands on a clean tree copy) | install → db:init (5 migrations) → backend 122/122 → frontend 28/28 → build ✓ |
| Sidecar pytest (per-stage preprocessing + API contract) | written; **not run** — no Python on the dev machine |

Exit criteria: offline register → reconnect → sync without duplicates ✓;
logout leaves no patient data in IndexedDB ✓ (both Playwright-verified);
axe-core: zero critical/serious violations on all key screens; touch
targets ≥44 px at 1024×600 ✓.

## 11. Unverified items

- **Pi hardware**: real camera capture, IR/white LED PWM sequence, CUPS
  printing, kiosk on the 7-inch screen — no Pi was available; the real
  providers are unit-tested with injected fakes and marked unverified.
- **Sidecar on real hardware**: ONNX inference with the actual INT8 model —
  no model file and no Python locally; Express-side behavior verified with a
  fake sidecar.
- **Evaluation scripts** (`scripts/eval/`): Python — not executed here.

## 12. Remaining limitations

- Patient portal phone screens (results list, report view, QR pairing join)
  are the next phase; pairing tokens + QR already ship on the report.
- Appointments subsystem (list/reschedule) is still the Stitch layout with
  no backend — remains a placeholder until scheduled.
- Grad-CAM in onnx mode depends on the model's GAP→linear head shape.
- 2FA / Log-In Alert toggles render per Stitch but are decorative (decided).

## 13. Install & run

Development and Pi commands: `README.md`. Pi deployment: `deploy/SD-IMAGE.md`.
Environment variables: `.env.example` (annotated).

## 14. Deployment steps

1. Raspberry Pi OS Lite + deps (SD-IMAGE.md §3). 2. Clone/build backend +
frontend, sidecar venv, place the model. 3. `/etc/peeksee/peeksee.env` with
real modes. 4. Enable `peeksee-sidecar` + `peeksee-backend` systemd units.
5. CUPS setup + kiosk autostart. 6. Nightly encrypted DB backup cron.

# PeekSee Architecture

Phase 0 deliverable. Everything here is a draft to be refined during implementation; the locked
decisions (tech stack, auth, database, vision sidecar, offline policy, sync rules, timing) are
treated as fixed.

## 1. Folder structure

```
Peeksee/
├── docs/
│   ├── stitch/                      # source of truth for UI (never modified)
│   ├── stitch-inventory.md
│   ├── architecture.md
│   └── functionality-checklist.md
├── frontend/                        # Vite + React 18 + TS (exists, empty — use as-is)
│   ├── public/                      # vendored fonts, icons, logo, mock assets, PWA icons
│   └── src/
│       ├── app/                     # router, providers, error boundary
│       ├── components/              # shared: shell, tables, badges, modals, forms…
│       ├── pages/                   # one folder per screen group (login, dashboard, …)
│       ├── stores/                  # Zustand
│       ├── lib/                     # api client, socket client, idb, crypto, sync engine
│       └── styles/                  # tokens (Stitch palette), Tailwind entry
├── backend/                         # Node 20 + Express 4 + TS (exists, empty — use as-is)
│   ├── src/
│   │   ├── server.ts                # bootstrap: http + Socket.IO, static PWA serving
│   │   ├── app.ts                   # express app, middleware stack
│   │   ├── config.ts                # env parsing (modes, DB_KEY, ports, paths)
│   │   ├── db/                      # better-sqlite3-multiple-ciphers pool + migration runner
│   │   ├── migrations/              # numbered .sql files (001_init.sql, …)
│   │   ├── middleware/              # auth (JWT cookie), role checks, zod error mapper
│   │   ├── routes/                  # /api/* routers (auth, users, patients, screenings,
│   │   │                            # appointments, audit, facilities, camera, sync, meta)
│   │   ├── services/
│   │   │   ├── cameraService.ts     # HARDWARE_MODE mock | raspberrypi
│   │   │   ├── inferenceService.ts  # INFERENCE_MODE mock | onnx (calls sidecar)
│   │   │   ├── imageProcessingService.ts  # preprocessing calls to sidecar
│   │   │   ├── printService.ts      # PRINTER_MODE mock | cups (lp)
│   │   │   ├── reportService.ts     # PDFKit report builder (layout per stitch-inventory §4.5)
│   │   │   └── auditService.ts      # append-only audit writes
│   │   └── socket/                  # Socket.IO rooms, pairing tokens, progress fan-out
│   ├── seed/                        # dev-only seed scripts (facilities, demo users) — the ONLY
│   │                                # place hard-coded sample data may live
│   └── test/                        # Vitest + Supertest
├── sidecar/                         # Python 3.11 FastAPI over a Unix socket
│   ├── app/
│   │   ├── main.py                  # uvicorn, unix socket, /health
│   │   ├── preprocessing/           # shared module with training code (resize, normalize,
│   │   │                            # CLAHE/denoise, IR→RGB handling)
│   │   ├── inference/               # ONNX Runtime INT8 session, Grad-CAM (budget-gated)
│   │   └── schemas.py               # pydantic request/response models
│   ├── models/                      # *.onnx (gitignored or large-file storage)
│   └── tests/                       # pytest
└── scripts/                         # dev helpers (keygen, cert, hardware smoke tests)
```

Deployment note: Express serves the built PWA statically from `frontend/dist`; the Pi browser
loads `http://<pi>:3000`. The patient phone reaches the same origin over the Pi's LAN/hotspot.

## 2. Service boundaries & data flow

```
┌──────────────┐  HTTPS(same-origin)  ┌───────────────────────────────────────────────┐
│ Browser PWA  │ ───────────────────▶ │ Express (Node 20, port 3000)                  │
│ (React+Zustand)│◀─────────────────── │  • JWT httpOnly SameSite=Strict cookie        │
│ + Socket.IO   │◀──── WS ─────────── │  • zod validation, pino logs (no patient data) │
└──────────────┘   Socket.IO events   │  • serves PWA static files                     │
        │                             │  • serves camera preview as MJPEG stream       │
        │ IndexedDB (idb, WebCrypto   ├──────────────────────┬──────────────────────────┤
        │ AES-GCM) — pending writes   │                      │                          │
        └─────────────────────────────┼──────────────────────┤                          │
                                     ▼                      ▼                          ▼
                              SQLite + SQLCipher     Python sidecar               libcamera / CUPS
                              (better-sqlite3-       (FastAPI, unix socket        (HARDWARE_MODE=
                              multiple-ciphers;      sidecar.sock)                raspberrypi only;
                              DB_KEY from env)        • OpenCV preprocessing       printer via lp when
                                                     • ONNX Runtime INT8          PRINTER_MODE=cups)
```

- **Never** does the browser call the sidecar directly. Express owns all camera, inference, and
  print orchestration through the three provider services, which is what makes
  `*_MODE=mock|real` a pure provider swap — production code paths are never faked; mocks are
  separate providers implementing the same interface and the UI footer/status bar shows a
  "Mock hardware / Mock inference / Mock printing" label whenever one is active (served by
  `GET /api/meta`).
- **SQLite** is single-writer; better-sqlite3 is synchronous. All writes go through services
  inside the Express process (no WAL contention concerns at RHU scale).
- **Audit logging** is append-only, written by `auditService` from within route handlers, and
  never exposes stack traces or PHI in logs.

### 2.1 Screening flow (the 150 s target)

1. Operator opens capture modal (from appointment, walk-in, or report review). Patient ID entry
   starts the timer — `screenings.started_at` set, session opened.
2. **Preview**: browser `<img src="/api/camera/preview">` — Express pipes libcamera-vid MJPEG
   (15 fps) as `multipart/x-mixed-replace`. Mock mode replays a bundled sequence.
3. **Capture** (per eye): `POST /api/screenings/:id/captures {eye}` → Express → cameraService →
   libcamera-still 3280×2464 → file on disk (`data/captures/`), DB row, Socket.IO
   `screening:{id}` emits `capture:ready`.
4. **Proceed / analyze**: Express → sidecar `POST /preprocess` then `POST /infer` (or one
   combined call) → `{classification: normal|referral|inconclusive, confidence, grad_cam?}`.
   Grad-CAM only when it fits the latency budget (configurable ms), else omitted and the UI
   hides the heatmap section.
5. **Result step** (gap screen, composed from report-modal elements): classification badge,
   confidence, per-eye findings; operator chooses Next eye / Finish.
6. **Report + print**: `reportService` renders the PDF exactly matching the Stitch report layout
   (stitch-inventory §4.5), including the QR pairing token; `printService` sends it to CUPS.
7. **Timings**: every stage records ms into `screenings.timings` (JSON:
   `{patient_id_entry, capture_od, capture_os, preprocessing, inference, report, print}`).
   The UI shows total vs the 150 s target; Socket.IO emits `timing:update` so the operator sees
   live progress.

### 2.2 Offline & sync (per locked policy)

- "Offline" = browser lost its connection to the Pi (the Pi remains the server on its LAN/hotspot).
- IndexedDB holds only (a) pending unsynced writes and (b) a small cache of recently viewed
  records, encrypted with WebCrypto AES-GCM (key derived at login from credentials — nothing
  derivable survives logout; store cleared on logout/session expiry).
- Every offline write carries a client UUID (idempotency key). Patients: last-write-wins by
  `updated_at`, conflicts surfaced with a flag in the UI. Screenings and audit logs: append-only,
  never overwritten. Records display **Local / Synced / Pending** labels.
- Raw fundus images are never cached in IndexedDB except a pending capture awaiting upload.
- Sync endpoint: `POST /api/sync` (batch, idempotency-keyed; responds with server state
  + conflict list).

## 3. Database schema draft (SQLite + SQLCipher, migrations as numbered .sql)

```sql
-- 001_init.sql (draft)
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,                 -- argon2id
  full_name     TEXT NOT NULL,
  phone         TEXT,
  role          TEXT NOT NULL CHECK (role IN ('superadmin','admin','healthworker','patient')),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','disabled')),
  facility_id   INTEGER REFERENCES facilities(id),
  patient_id    INTEGER REFERENCES patients(id), -- non-null for role='patient'
  last_login_at TEXT,
  email_verified    INTEGER NOT NULL DEFAULT 0,  -- patient gate #1 (migration 007)
  email_verified_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 007_email_verification.sql — real-SMTP email verification (no mock mode).
CREATE TABLE email_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  purpose    TEXT NOT NULL DEFAULT 'email_verification',
  token_hash TEXT NOT NULL UNIQUE,               -- SHA-256; raw token only inside the email
  expires_at TEXT NOT NULL,                      -- 24 h default
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE email_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users(id),
  "to"       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,                      -- contains the verification link
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE facilities (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,             -- e.g. 'RHU-BATANGAS-02'
  name       TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('rhu','bhs')),
  address    TEXT
);

CREATE TABLE patients (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_code    TEXT UNIQUE,                 -- 'P001', issued by Admin at verification; NULL while pending
  full_name       TEXT NOT NULL,
  dob             TEXT NOT NULL,
  gender          TEXT CHECK (gender IN ('male','female','other','unspecified')),
  phone           TEXT,
  email           TEXT,
  address         TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','verified','active','archived')),
  verified_by     INTEGER REFERENCES users(id),
  verified_at     TEXT,
  client_uuid     TEXT UNIQUE,                 -- offline idempotency
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at      TEXT
);

CREATE TABLE screenings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_code TEXT UNIQUE,                  -- 'P001_20260802_1030-1130'
  patient_id    INTEGER NOT NULL REFERENCES patients(id),
  operator_id   INTEGER NOT NULL REFERENCES users(id),
  laterality    TEXT NOT NULL DEFAULT 'unspecified' CHECK (laterality IN ('od','os','unspecified')),
  status        TEXT NOT NULL DEFAULT 'in_progress'
                  CHECK (status IN ('in_progress','captured','analyzed','pending_review','completed','cancelled')),
  classification TEXT CHECK (classification IN ('normal','referral','inconclusive')),
  confidence    REAL,
  findings_json TEXT,                          -- per-eye structured findings (5 sections)
  report_pdf_path TEXT,                        -- data/reports/
  remarks       TEXT,
  reviewed_by   INTEGER REFERENCES users(id),
  reviewed_at   TEXT,
  client_uuid   TEXT UNIQUE,
  sync_state    TEXT NOT NULL DEFAULT 'local' CHECK (sync_state IN ('local','synced','pending')),
  started_at    TEXT,
  completed_at  TEXT,
  timings       TEXT NOT NULL DEFAULT '{}',    -- JSON stage ms (policy)
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE screening_captures (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id INTEGER NOT NULL REFERENCES screenings(id),
  eye          TEXT NOT NULL CHECK (eye IN ('od','os')),
  image_path   TEXT NOT NULL,                  -- data/captures/ (never in IndexedDB cache)
  quality_ok   INTEGER NOT NULL DEFAULT 1,
  captured_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE appointments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id  INTEGER NOT NULL REFERENCES patients(id),
  scheduled_at TEXT NOT NULL,
  ends_at     TEXT,
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','confirmed','completed','declined','cancelled')),
  notes       TEXT,
  created_by  INTEGER REFERENCES users(id),
  client_uuid TEXT UNIQUE,
  sync_state  TEXT NOT NULL DEFAULT 'local',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE audit_logs (                      -- append-only: only INSERT + SELECT allowed
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER REFERENCES users(id),
  action      TEXT NOT NULL,                   -- 'patient.registered','screening.completed',…
  entity_type TEXT NOT NULL,                   -- 'patient'|'screening'|'appointment'|'user'
  entity_id   INTEGER,
  details     TEXT,                            -- JSON, no PHI beyond identifiers already public in UI
  client_uuid TEXT UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE pairing_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id INTEGER NOT NULL REFERENCES screenings(id),
  token_hash   TEXT NOT NULL,                  -- store SHA-256; raw token only on printed report
  expires_at   TEXT NOT NULL,
  used_at      TEXT
);

CREATE TABLE refresh_sessions (                -- if sliding sessions approved
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  jti        TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
```

Conventions: timestamps UTC ISO-8601; all UIs render local time; tabular figures per design tokens.

## 4. REST API (draft)

All under `/api`. JSON bodies validated with zod. JWT in httpOnly `SameSite=Strict` cookie; role
middleware on every route (`requireRole('admin')` etc.). Errors: `{error: {code, message}}` —
no stack traces, no secrets, no patient data.

| Method & path | Roles | Notes |
|---|---|---|
| `POST /auth/:portal/login` | public, rate-limited | **portal ∈ {admin, healthworker, patient}** — the portal comes from the route, never the body. Password verified first (generic invalid-credentials on failure), then the account's role is compared to the portal: mismatch → 403 `PORTAL_MISMATCH` (no cookie, audit-logged). Admin portal accepts `superadmin`+`admin`; healthworker portal `healthworker`; patient portal `patient`. Sets cookie; returns `{user, portal, patientId?}` |
| `POST /auth/:portal/signup` | public, **rate-limited** | role assigned by the route (any role/portal/status fields in the body are ignored). Same-portal duplicate email → 409; email belonging to another portal → 403 `PORTAL_MISMATCH`. Patient sign-up also sends a verification email and returns the honest delivery outcome (`{email: {delivery: sent\|queued\|unavailable, message}}`); Admin/HealthWorker approval flows unchanged |
| `POST /auth/patient/verify-email` | public | one-time token in body **or** query (`?token=` from the emailed link); hashed, expiring, single-use. Distinct codes: `INVALID_TOKEN` / `TOKEN_USED` / `TOKEN_EXPIRED`. Success sets `users.email_verified = 1` AND activates the account (`status = 'active'`) — email verification alone unlocks sign-in |
| `POST /auth/patient/resend-verification` | public, **rate-limited** per address | invalidates earlier tokens and issues a new one; identical generic response whether or not the email exists (its delivery field mirrors what a real send would produce — no account enumeration) |
| `POST /auth/register` | public | **legacy compatibility shim** (existing tests/seed flows; the frontend does not call it). Keeps the old role-in-body contract and only ever creates pending accounts. The legacy `POST /auth/login` was **retired** (audit H6): it answers 404; sign in through `POST /auth/:portal/login` |
| `POST /auth/logout` | any | revokes session, clears cookie |
| `GET  /auth/me` | any | current user + facility + `portal` claim + `patientId` (patient role) |
| `POST /auth/forgot-password` | public | **Decided flow:** records a reset request (admin queue in user management); response is the "ask your administrator for a temporary password" notice. SuperAdmin/Admin fulfills via `POST /users/:id/reset-password` |
| `GET  /users` · `POST /users` | superadmin,admin | list/create users (also the "Users" gap screen). SuperAdmin may create Admins directly |
| `PATCH /users/:id` · `POST /users/:id/approve` · `POST /users/:id/reject` · `POST /users/:id/deactivate` · `POST /users/:id/reset-password` | superadmin | approve/reject pending Admin access requests and HW registrations (audit-logged); reset = admin-issued temporary password |
| `GET  /patients` | hw,admin | list/search/paginate/filter status |
| `POST /patients` | hw,admin,public(register) | create (walk-in) or self-registration (pending) |
| `GET  /patients/:id` | hw,admin | detail |
| `PATCH /patients/:id` | hw,admin | edit (last-write-wins by updated_at) |
| `POST /patients/:id/verify` | admin | identity verification only: issues `patient_code` (policy: Admin issues Patient ID). Never blocks sign-in — activation is email-driven; the issued ID gates screening results/reports (`PATIENT_ID_PENDING` on patient-readable routes until then) |
| `POST /patients/:id/verify-email` | admin | **manual email-verification override for offline units** (separate from Patient-ID verification); required `reason`, audit-logged (`email.manually_verified`); Admin portal only |
| `GET  /patients/:id/screenings` | hw,admin,patient(own) | session history |
| `GET  /screenings` · `GET /screenings/:id` | hw,admin | list/detail (patient gets own only) |
| `POST /screenings` | hw | start session (patient + laterality) |
| `POST /screenings/:id/captures` | hw | `{eye}` → libcamera-still; returns capture meta |
| `POST /screenings/:id/analyze` | hw | preprocess+infer via sidecar; appends timings |
| `PATCH /screenings/:id` | hw,admin | remarks, tags, review decision (audit-logged) |
| `GET  /screenings/:id/report.pdf` | hw,admin,patient(own) | PDFKit render (cached at report_pdf_path) |
| `POST /screenings/:id/print` | hw | CUPS via printService |
| `POST /screenings/:id/pairing` | hw | mint pairing token; QR payload for report |
| `GET  /screenings/:id/timings` | hw,admin | stage durations + total vs 150 s |
| `GET  /appointments` · `POST /appointments` | hw,admin | list (`date=today` resolved in CLINIC_TIMEZONE, or `YYYY-MM-DD`; `status`, `q`, `sort`, `page`) / create (book or walk-in) |
| `PATCH /appointments/:id` | hw | confirm/decline/reschedule/notes |
| `GET  /appointments/slots?date=` | hw | availability for calendar modal (computed) |
| `GET  /audit-logs` | admin | filterable log feed (read-only) |
| `GET  /facilities` | public(hw-register),admin | facility select options |
| `GET  /camera/preview` | hw | MJPEG stream (multipart/x-mixed-replace) |
| `GET  /meta` | any | active modes `{hardware, inference, printer}` + version → footer mock labels |
| `POST /sync` | any | offline batch, idempotency-keyed, returns conflicts |
| `GET  /health` | public(no auth) | liveness (DB, sidecar socket, camera, printer status) |

## 5. Socket.IO events

Rooms: `user:{id}` (operator UI) and `screening:{id}` (paired patient phone + operator).

| Event | Direction | Payload | Purpose |
|---|---|---|---|
| `screening:stage` | server→`screening:{id}` | `{stage, at}` | live step progression |
| `timing:update` | server→`screening:{id}` | `{stage, ms, totalMs, budgetMs}` | 150 s tracker |
| `capture:ready` | server→`screening:{id}` | `{eye, captureId}` | capture persisted |
| `screening:result` | server→`screening:{id}` | `{classification, confidence, hasHeatmap}` | inference done |
| `screening:reviewed` | server→`screening:{id}` | `{status, by}` | review decision |
| `pairing:join` | client→server | `{token}` | patient phone joins `screening:{id}` with one-time pairing token (validates against `pairing_tokens`, rotates on use) |
| `pairing:accepted` / `pairing:rejected` | server→client | `{}` | join outcome |
| `appointment:update` | server→`user:{id}` | `{appointmentId, status}` | rail/table live refresh |

## 6. Provider interfaces (mock vs real)

```ts
// cameraService (HARDWARE_MODE)
interface CameraProvider {
  readonly mode: 'mock' | 'raspberrypi';
  startPreview(): Promise<{ streamPath: string }>;   // URL Express pipes from
  stopPreview(): Promise<void>;
  captureStill(): Promise<{ path: string; jpeg: Buffer }>;  // 3280x2464
  health(): Promise<'ok' | { error: string }>;
}
// mock: returns bundled synthetic frame (and a simulated IR frame), labeled in UI footer.

// inferenceService (INFERENCE_MODE) + imageProcessingService — Express → sidecar HTTP over unix socket
interface InferenceProvider {
  readonly mode: 'mock' | 'onnx';
  preprocess(imagePath: string): Promise<{ tensorPath: string; meta: object }>;
  infer(imagePath: string, opts?: { gradCam?: boolean; budgetMs?: number }):
    Promise<{ classification: 'normal'|'referral'|'inconclusive';
              confidence: number; findings: FindingsSections;
              gradCam?: { imageB64: string }; timingsMs: { preprocess: number; inference: number } }>;
  health(): Promise<'ok' | { error: string }>;
}
// mock: deterministic pseudo-result, confidence labeled "SIMULATED" in UI (heatmap synthetic overlay).

// printService (PRINTER_MODE)
interface PrinterProvider {
  readonly mode: 'mock' | 'cups';
  print(pdfPath: string, opts?: { copies?: number; printer?: string }): Promise<{ jobId: string }>;
  health(): Promise<'ok' | { error: string }>;
}
// mock: logs the job (pino) and returns a fake job id; UI shows "Mock printer".
```

`GET /meta` exposes which providers are mock; the frontend renders the mandatory
"Mock hardware / inference / printer" label in the footer/status bar. The mock providers live
next to the real ones (`services/camera/mock.ts`, `services/camera/libcamera.ts`, …) — production
paths are never branched by `if (mock)` inside real code.

## 7. Security notes

- SQLCipher key strictly from `DB_KEY` env; migration files contain no data.
- argon2id (memory ~64 MiB) for passwords; JWT short-lived (e.g. 60 min) in httpOnly
  SameSite=Strict cookie; role checks in middleware on every route.
- **Portal isolation** (2026-10-06 hardening): each Stitch portal has its own sign-in and
  sign-up endpoints; the portal comes from the route, never from the request body.
  The JWT carries a `portal` claim (admin | healthworker | patient) set at sign-in from
  the account's role — tokens without the claim are invalid. Operator route groups
  (camera, gpio, dashboard, print queue, patients write/verify/delete, screenings
  write/analyze/reports/print, users) run `requirePortal('admin','healthworker')` on top
  of the role checks, so patient-portal sessions are rejected even on manipulated URLs
  or direct API calls. Shared read routes keep the existing own-record scoping.
  `/auth/me` and `/auth/logout` serve every portal's session. Every denied cross-portal
  attempt is audit-logged (`auth.portal_denied` — attempted portal, actual role, email;
  never password data) and sets no cookie.
- **SuperAdmin bootstrap**: first SuperAdmin comes only from `SUPERADMIN_EMAIL` +
  `SUPERADMIN_PASSWORD` env at startup (idempotent seed). No self-activation anywhere:
  admin sign-up requests and HW registrations stay pending until a SuperAdmin approves.
- Sign-up route is rate-limited (e.g. per-IP, in-memory limiter).
- Pairing tokens: 12+ random bytes, stored hashed, single-use, short TTL.
- Email verification (patient portal): tokens are 32 random bytes stored SHA-256
  hashed, single-use, 24 h TTL; resend invalidates earlier tokens. Mail flows only
  through `email_outbox` + real SMTP (nodemailer) with a retry worker — no mock
  mode, no endpoint exposes outbox bodies (they contain the raw link). Verification
  links come from `APP_BASE_URL`, which must be reachable from the patient's phone
  (never localhost in production). Resend answers generically (no account
  enumeration); its delivery field mirrors `expectedDelivery`, the outcome a real
  send would produce right now. Audit events (`email.sent/failed/…`) never include
  tokens or SMTP credentials. Admin manual override requires a reason and is
  audit-logged.
- Captures and PDFs live under `data/` outside the static web root; only served through
  authenticated routes.
- pino logs: request ids, route, duration, status — never bodies, PHI, or stack traces in prod.
- No secrets in the frontend build; WebCrypto key derived at login, wiped on logout/session expiry.

## 8. Testing (locked)

- Frontend: Vitest (+ Testing Library) for components/stores; viewport checks for the 7 targets.
- Backend: Vitest + Supertest against a temp SQLite (per-test DB_KEY), providers injected.
- Sidecar: pytest for preprocessing parity with training module + inference smoke on a fixture image.
- Playwright: workflow checks (register→verify→screen→report→print; offline sync round-trip)
  against `HARDWARE_MODE=mock INFERENCE_MODE=mock PRINTER_MODE=mock`.

# PeekSee Functionality Checklist

Phase 0 deliverable. Every interactive element found in Stitch, plus the functional additions the
policies require (marked **add**). Columns: Element · Function · Phase · Backend route ·
Validation · Loading · Success · Error. Later phases fill in the actual implementations and test
results; the Validation/Loading/Success/Error columns here record what each control **must** do
(global rule: every form has labels, validation, error text, loading state, double-submit guard,
cancel, keyboard access; every async view has loading/empty/error states in the Stitch visual
language).

Phases: **P1** foundation/auth · **P2** core screening · **P3** appointments/logs ·
**P4** settings & admin gaps · **P5** patient portal & pairing · **P6** offline & hardening.

## Phase 1 completion record (2026-10-05)

Implemented and verified against the exit criteria:

| Exit criterion | Evidence |
|---|---|
| Login works for all roles (superadmin/admin/healthworker/patient); unauthorized → 401/403 per role per protected route | `backend/test/access-matrix.test.ts` — 4-role matrix over `/api/auth/me`, `/api/camera/status`, `/api/camera/preview`, `/api/camera/capture` (patient 403 on camera routes, anonymous 401 everywhere). 31/31 backend tests pass. |
| DB unreadable without the key | `backend/test/db-encryption.test.ts` (wrong-key open throws; append-only triggers enforced) **and** plain sqlite3 CLI v3.53.4 against `backend/data/peeksee.db`: `Parse error … file is not a database (26)`, exit 1; no plaintext email found in raw bytes; header is ciphertext. |
| Mock camera preview + capture work; Pi provider unit-tested with mocked process | `backend/test/camera.test.ts` — mock frame generation (pure-Node PNG), MJPEG multipart stream (`--peeksee-frame` boundary), capture writes image + `.meta.json` sidecar + audit row; raspberrypi provider: libcamera-vid args, frame parsing, disconnected/error states, libcamera-still 3280×2464 + failure path — all with an injected fake process. Live smoke test via curl: preview stream + capture file (108,726-byte PNG) confirmed. |
| Landing, sign-in, sign-up, shell at 1366×768 / 1024×600 / 390×844 | `tests/e2e/phase1.spec.ts` — 15/15 Playwright tests; screenshots in `docs/screenshots/phase1/` (12 PNGs). |
| Audit for login/logout/capture | Live DB inspection + `auth.test.ts` — rows for `auth.login`, `auth.login_failed`, `auth.logout`, `auth.register`, `camera.preview_started`, `camera.capture`. |
| SuperAdmin seed from env; admin sign-up = pending access request; rate-limited register | `auth.test.ts` (pending login blocked, superadmin self-register rejected, 429 on burst) + `seed:dev` output. |
| Mock-mode labels in the UI | `GET /api/meta` → `MockModeBar` status strip in the signed-in shell (Playwright asserts "Mock hardware" visible). |
| Full test suite | `npm test` (backend 31 + frontend 11) and `npm run test:e2e` (15) all green — see below for current run. |

Phase 1 deviations from plan (all deliberate, documented): patient demographics stored in a new
`patient_registrations` table (migration 002) pending the Phase 2 patients table; facilities list
seeded by `seed:dev` only; camera capture metadata kept as a `.meta.json` sidecar (the
`screening_captures` table arrives with screenings in Phase 2); dashboard KPI cards show honest
"Phase 2" placeholders instead of invented numbers; right rail shows an empty queue state;
notifications/help buttons are disabled with explanatory tooltips.

Latest full-suite run: `backend` **31 passed** · `frontend` **11 passed** · `e2e` **15 passed**.

## Phase 2 completion record (2026-10-06)

Implemented and verified against the exit criteria:

| Exit criterion | Evidence |
|---|---|
| Patient CRUD, search, filter, approval end-to-end (success, validation failure, duplicate ID, unauthorized) | `backend/test/patients.test.ts` — create/update/soft-delete, VALIDATION on bad input, 409 duplicate email, sequential unique Patient IDs (P001→P002, duplicate issuance 409), role matrix (patient 403 on write, HW 403 on delete, anon 401), search/status-filter/pagination assertions. |
| Patient-role users can only read their own data | `patients.test.ts` "patient-role data isolation" — own record 200, other record 403, list returns only the own row; `screenings.test.ts` — own screening 200, other 403. |
| GPIO mock logs the correct IR→white sequence | `gpio.test.ts` — `setMode('ir')` → `runCaptureSequence` yields steps `['white on','capture done','restore ir']` with the full log `gpio: mode ir → white on → capture done → restore ir`; sysfs provider test asserts duty cycles per channel; intensity clamps 0–100. |
| Forced GPIO failure shows an error state, no crash | `gpio.test.ts` "forced GPIO failure" — 503 `GPIO_UNAVAILABLE` on `/api/gpio/mode`, `/api/health` still 200; frontend `session.test.tsx` renders the "Unavailable" badge and keeps capture enabled. |
| Responsive screenshots: patient list + registration at 1366×768, 1024×600, 390×844 | `tests/e2e/phase2.spec.ts` — 10 screenshots in `docs/screenshots/phase2/` (patients, registration, patient-new per viewport + workflow-finished). |
| Audit: patient create/update/delete/record access | `patients.test.ts` audit block — `patient.created`, `patient.updated`, `patient.verified`, `patient.deleted`, `patient.record_viewed` all present. |
| Screening session start: patient + eye, timings, 150 s timer | `screenings.test.ts` — 201 with `laterality`, `timings.patient_id_entry`, code `P001_…`; capture → `capture_od/os` ms; finish/cancel stamp `timings.total`; capture-after-completion 409. Frontend session page renders the timer (`role="timer"`, `mm:ss / 02:30`, warn-only when exceeded). |
| SuperAdmin manages Admin/Patient accounts | `users.test.ts` — list with filters, direct Admin creation (active, signs in), approve → sign-in works, reject → blocked + `user.approved`/`user.rejected` audit rows, double-approve 409, non-superadmin 403. |
| Full suite | backend **54 passed** (8 files) · frontend **16 passed** (5 files) · e2e **25 passed** (phase1 15 + phase2 10). |

Phase 2 notes:
- Fixed a real race found by Playwright: a stale `fetchMe` 401 resolving after a fresh
  login clobbered the session (bounced users back to `/login`). The store now ignores
  stale probe results while signed in; regression test in `auth-store.test.ts`.
- Patient self-registration now also creates the pending `patients` row (Phase 1 created
  only `users` + `patient_registrations`), so pending patients appear directly in the
  admin verification queue.
- GPIO on the Pi 5 uses the kernel PWM overlay + sysfs (pigpio is unsupported on Pi 5);
  wiring/overlay documented in `docs/hardware.md` and **flagged unverified until tested
  on the device** (per spec).
- Dashboard KPIs and the Patients by Age chart are now computed from real DB data;
  "Appointments" remains a Phase 3 placeholder (no appointments table yet — honest
  "—", no invented numbers).

## Phase 3 — Increment 3 completion record (2026-10-06)

Imaging, AI, reports, real-time: the full screening workflow from Patient ID to printed
report. Implemented and verified against the exit criteria:

| Exit criterion | Evidence |
|---|---|
| Integration test: register patient, start screening, capture (mock), analyze, view result, generate both PDFs, print (mock). Passes in CI mode | `npm run test:e2e:ci` → `tests/e2e/phase3.spec.ts` **4/4**: the happy path drives the entire workflow through the UI (patient self-register → admin verify → wizard → triple-shot capture with shot thumbnails → analysis → result step → both PDFs generated, download headers asserted, regenerate v2, mock print shown `printed`); `scripts/e2e-servers.mjs` boots 4 isolated mock backends on 3100–3103 (built PWA + SQLCipher DBs) — no dev stack, no Python, no hardware |
| Inference: 100 repeated runs return the same class; inferenceTime reported; mock and onnx providers return the identical schema | `backend/test/inference.test.ts` — 100-run determinism (same class + confidence + time), seedable; the shared `inferenceResultSchema` zod contract validated against both providers; the onnx provider mapped against a fake sidecar (identical schema, `MODEL_UNAVAILABLE` on missing model, `SIDECAR_UNAVAILABLE` on dead sidecar). Sidecar `/infer` 100-run determinism also written in `sidecar/tests/test_api.py` (**unverified locally — no Python on this machine**) |
| Unit tests for each preprocessing stage in pytest, including output shape and dtype | `sidecar/tests/test_preprocess.py` — one test per locked stage (temporal average, CLAHE, bilateral, artifact suppression, resize 224, normalize) asserting shape + dtype + a pipeline-order test. **Written but not run locally** (no Python) — flagged unverified, same policy as Pi hardware |
| Forced failures (model missing, camera error, printer error) each show the correct UI state | Backend: `analyze.test.ts` (camera fail → 503 `CAMERA_UNAVAILABLE` + `screening:failed`, no partial rows; model missing → 503 `MODEL_UNAVAILABLE` + `screening:failed`, nothing persisted), `print.test.ts` (503 `PRINTER_UNAVAILABLE` + failed job + queue reflects it). UI: phase3 e2e scenarios on 3101/3102/3103 assert the alert states and recovery paths (retake / retry / queue badge) |
| Total mock workflow time recorded and displayed; real-hardware numbers marked unmeasured | Results page "Workflow timing" panel: per-stage ms (patient ID entry, capture, preprocessing, inference) + total vs the 150 s target, with the "Measured in mock mode — real-hardware numbers are unmeasured" note (e2e asserts both). Timings persist in `screenings.timings` |
| Checklist updated. Tests pass | backend **84 passed** (13 files) · frontend **19 passed** (6 files) · legacy e2e **26 passed** (phase1+phase2) · CI e2e **4 passed** (phase3) |

Increment 3 notes:
- **Sidecar** (Python 3.11, FastAPI): `/health`, `/preprocess`, `/infer`; run over a Unix
  socket (Pi) or localhost TCP (Windows, `SIDECAR_URL`). The preprocessing pipeline lives
  in `sidecar/app/preprocess/pipeline.py`, importable unchanged by training scripts
  (documented in `sidecar/README.md`). Grad-CAM is computed exactly without gradients
  (GAP→linear head ⇒ class weights are the FC row), budget-gated per the heatmap policy.
  A tensor cache avoids running the pipeline twice per eye. **Not executed locally**
  (no Python) — the Express side is verified against a fake sidecar in tests.
- **Guided wizard**: one continuous flow per eye — confirm Patient ID (ScreeningNew) →
  preparation → IR alignment → triple-shot capture (live 1/3·2/3·3/3 progress over
  Socket.IO) → processing (preprocessing/inference stages) → per-eye result. Back/cancel
  handled safely. Both eyes are screened in ONE session (audit B1): the result step's
  "Screen <Eye> (OD/OS)" button (or the eye tabs above the wizard) switches to the other
  eye in the same screening — no new screening is created — and "Finish Screening" ends
  the session (it asks first only if a captured eye has no AI result). The results page (same
  route, once finished) shows patient info, date/time, eye, classification badge,
  confidence, original + processed images, Grad-CAM (hidden when absent), model info,
  referral recommendation, the screening-versus-diagnosis disclaimer with the
  ophthalmologist-confirmation statement, timings, reports, and the printer queue.
- **Reports**: `reports` table + PDFKit generators for the Provider Medical Chart (Stitch
  §4.5 layout: header band, patient block, LEFT/RIGHT EYE columns with fundus photo,
  Grad-CAM, findings I–V, interpretation, badge, confidence, physician block) and the
  Patient Information Sheet (plain-language summary; no QR, audit M5). Both carry the patient
  ID and the report reference number and the disclaimer. Preview (inline), download
  (attachment), regenerate (versioned), print. A report shows only the eyes captured
  and analyzed in its own screening; an eye that session did not screen reads "not
  screened in this session" (it is never filled from another screening of the patient).
- **Patient report access** (fix/patient-report-access): patients see only the Patient
  Information Sheet of their own released, linked screening. The Provider Medical Chart is
  staff-only on every route (list, detail, inline PDF, download → 403
  `REPORT_NOT_FOR_PATIENTS`), and patient responses carry whitelisted fields only (no
  server paths, token hashes, images or AI rows). The sheet is generated by the release
  (attributed to the releasing clinician); released screenings without one are filled in
  once at server start. The sheet prints a "research prototype, not clinically validated"
  notice, no confidence and no findings, and shows no result at all for a development
  result (simulated AI or development capture).
- **Printing**: `printerService` (mock | cups `lp`/`lpstat`, injected exec in tests) with
  a `print_jobs` queue surfaced at `GET /api/print/queue`; failure states visible in the UI.
- **Socket.IO**: rooms `user:{id}` and `screening:{id}`; events `screening:started`,
  `screening:capture`, `screening:processing`, `screening:completed`, `screening:failed`,
  `screening:result`, `patient:updated` — every event carries a unique `eventId`; the
  client dedupes, re-joins on reconnect, and `screening:stale` ends dead tabs.
  Room authorization enforced on `screening:join`. Pairing tokens are minted (hashed,
  single-use, TTL) and rendered as a QR on the patient sheet; the phone join flow is P5.
- **Audit**: `screening.image_captured`, `ai.inference_completed`, `report.generated`,
  `report.exported`, `report.printed`, `report.print_failed` — all asserted in tests.
- **Fixed a real leak found by the e2e suite**: MJPEG preview streams that never closed
  (dead clients behind the Vite proxy) kept the mock camera generating frames forever
  and starved other requests. The preview route now stops on close/error, caps a stream's
  lifetime at 10 minutes, and stops when the socket stops draining; the legacy suite
  dropped from ~2.3 min to ~12 s.
- `GET /api/screenings/:id` now returns `aiResults` + `reports`; `INFERENCE_MODE=onnx`
  without a reachable sidecar surfaces `SIDECAR_UNAVAILABLE` in the UI (3103 scenario).

## Portal isolation hardening (2026-10-06)

Follow-up to the portal-access requirements: each Stitch portal strictly limited to its
own account type, enforced server-side.

**Role-to-portal mapping used** (the code's actual mapping — differs from the proposed
mapping in two places, per the "continue with what the code uses" instruction):

| Portal | DB roles accepted | Notes |
|---|---|---|
| Admin Portal | `superadmin`, `admin` | the portal's sign-up creates pending `admin` access requests; the seeded `superadmin` signs in here (no separate portal exists) |
| Health Worker Portal | `healthworker` | `healthworker` IS the screening operator in this DB (`admin` is the RHU administrator) |
| Patient Portal | `patient` | |

**Implemented:**
- Six portal endpoints: `POST /api/auth/:portal/login` + `POST /api/auth/:portal/signup`
  (`:portal` ∈ admin/healthworker/patient). The portal comes from the route, never the
  request body; sign-up bodies carrying role/portal/status fields are ignored.
- Sign-in verifies the password FIRST (generic "Invalid email or password"), then
  compares the account's role to the portal → 403 `PORTAL_MISMATCH` with the exact
  message, no cookie, audit-logged (`auth.portal_denied`: attempted portal, actual
  role, email — no password data).
- Sign-up: role assigned by the route. Duplicate email in the same portal → 409; an
  email belonging to another portal → 403 `PORTAL_MISMATCH`. Approval flows unchanged.
- JWT carries a `portal` claim; tokens without it are invalid (existing sessions
  re-login). Operator route groups (camera, gpio, dashboard stats, print queue,
  patients write/verify/delete, screenings write/analyze/reports/print, users) run
  `requirePortal('admin','healthworker')` on top of the role checks — patient-portal
  tokens are rejected there even on manipulated URLs or direct API calls.
  `/api/auth/me` (now returns `portal` + `patientId`) and logout serve every portal.
- Legacy `/api/auth/register` kept as a compatibility shim (existing tests/seed flows;
  the frontend no longer calls it). The legacy role-agnostic `/api/auth/login` was
  retired (audit H6, 2026-11-16: it had no IP rate limit); it now answers 404 and every
  sign-in goes through `/api/auth/:portal/login`.
- Frontend: each portal's Sign In / Sign Up pages call only their own endpoints; the
  server's message is shown verbatim in the Stitch error style; a signed-in user
  opening another portal's URL sees the message (never an empty page), and their own
  portal bounces them to its home (patient home = own record page until the P5 patient
  screens). Patient-portal users are redirected off operator routes by the route guard.
- Rate limits: portal sign-ups reuse the registration limiter; portal sign-ins get a
  dedicated, more generous `LOGIN_RATE_LIMIT_*` (a shared kiosk must not lock out its
  operators). Dev env overrides for the e2e suite (one shared IP).

**Evidence** (all run): backend **107 passed** (14 files — incl. new
`portal-auth.test.ts`: 3×4 login matrix, wrong-password-on-wrong-portal, 3-portal
sign-up matrix with tampered bodies, cross-portal duplicate email, token portal
binding, audit rows, no-cookie-on-denial) · frontend **24 passed** (7 files — incl.
portal guard/mismatch tests) · legacy e2e **35 passed** (incl. new `portal-auth.spec.ts`
10/10: all six cross-portal rejections assert the message, signed-in cross-URL shows
it, positive controls land on their homes) · CI e2e **4 passed**.

Related fixes along the way: derived-image filenames (`-processed`/`-gradcam` suffixes
violated the capture-serving whitelist → renamed `-01`/`-02`; e2e now asserts the
images load), the PWA service worker no longer SPA-fallbacks `/api/*` navigations
(`navigateFallbackDenylist`), and the phase2 walk-in spec now signs out between role
switches (portal isolation forbids cross-portal cookie replacement).

## Brand logo update (2026-10-06)

The app now uses the official `logo_peeksee.svg` (docs/assets/ → frontend/public/,
byte-identical) everywhere through a shared `components/Logo.tsx` component:
- **Left sidebar**: the Stitch eye-mark tile + "Peeksee" text were replaced by the
  logo image (h-12, aspect ratio preserved, aligned to the sidebar padding). The
  "EYE AI" tagline was later removed on request — the logo stands alone.
- **Header bars** (landing h-16, auth chrome h-12) and the sign-in/sign-up/forgot
  cards (h-12/h-10) all render the same Logo component. The app-shell top bar has no
  logo in the Stitch layout (breadcrumb instead) — unchanged. The report document
  preview/PDF keep their Stitch report-header band by design.
- The old `EyeMark` brand tile icon was removed from `icons.tsx` (no longer referenced).
- Regression coverage: `tests/e2e/brand-logo.spec.ts` asserts the logo renders at the
  right size (naturalWidth 2816, 64/48 px heights, aspect ratio preserved, sidebar
  alignment) in the sidebar, auth header, and landing header.
- Suites after the change: frontend 24/24 · legacy e2e 36/36 (incl. brand-logo) · CI e2e 4/4.

## Phase 4 — Increment 4 completion record (2026-10-06, 100%)

Offline, hardening, evaluation tooling, deployment. All exit criteria verified:

| Exit criterion | Evidence |
|---|---|
| Playwright offline test: go offline, register a patient, reconnect, sync without duplicates | `tests/e2e/offline-sync.spec.ts` — registration queued while offline (Pending row), reconnect → exactly one server row (count asserted), Synced badge, then a triple-shot capture succeeds; plus `offline-reload.spec.ts` (CI suite): full reload offline keeps the shell + session via the service worker |
| Logout leaves no patient data in IndexedDB | `offline-sync.spec.ts` second test + `frontend/src/test/offline-store.test.ts` — store row counts are 0 and the sessionStorage key is gone after logout |
| All suites pass | backend **122/122** (18 files) · frontend **28/28** (8 files) · legacy e2e **52/52** · CI e2e **5/5** · fresh-clone install (README commands on a clean tree): db:init (5 migrations) → suites → build ✓ |
| Fresh-clone install works from the README | verified against a clean tree copy (see above); README includes the npm ≥ 11 native-module note |
| Final report | `docs/FINAL-REPORT.md` (structure, stack, pages, endpoints, schema, hardware, AI, mock modes, test results, unverified items, limitations, install/run, deployment) |

Phase 4 notes:
- **PWA**: app shell cache-first (precache), view-only API GETs network-first with
  cached fallback (bounded expiration), everything else network-only; offline banner
  in the shell; prompt-based update flow ("A new version of PeekSee is ready" →
  Reload now); `navigateFallbackDenylist` keeps `/api/*` navigations (PDF preview)
  off the SPA fallback.
- **IndexedDB per policy**: only pending writes + a 25-record recent-patient cache,
  all AES-GCM encrypted with a PBKDF2 key derived from the password at login
  (raw key per-tab in sessionStorage; wiped on logout/session expiry; a hard reload
  without the key wipes unreadable ciphertext). Sync engine: client UUIDs,
  exponential backoff, LWW patient updates with conflict chips, Local/Synced/Pending
  badges, offline fallback to the cached directory/record. Offline-supported:
  registration, record viewing, record edits (capture requires the Pi by design —
  documented in the spec).
- **Security pass**: helmet + CSP (production), same-origin CSRF guard on mutating
  requests, pino log redaction (cookies/passwords), zod validation sweep, sessions
  table with revoke ("sign out other devices"), login rate limits split from
  registration. `auth.portal_denied` denials were already audited (portal
  hardening). No secrets in the repo (`.env` gitignored; `models/*.onnx` gitignored).
- **Settings page** (Stitch tabs): live profile + password change (revokes other
  devices) + real device session list; 2FA/Log-In Alert toggles decorative per the
  earlier decision. **Activity Logs page**: filters (sort/timeline/pagination) +
  CSV export + colored action dots, backed by the append-only feed.
- **Evaluation tooling** (`scripts/eval/`): 5-fold CV + held-out evaluation
  (accuracy, sensitivity, specificity, ROC-AUC, confusion matrix) using the
  sidecar's preprocessing module; ophthalmologist concordance script; usability
  log format + summarizer. **Unverified locally (no Python)** — same policy as the
  sidecar.
- **Deployment** (`deploy/`): systemd units for backend + sidecar, CUPS setup
  script, kiosk-mode Chromium for the 7-inch screen, encrypted DB backup
  (VACUUM INTO), SD image build notes; manuals in `docs/manuals/` (Admin guide,
  Operator quick guide, Troubleshooting). `README.md` is now the full install/run
  reference.
- **Responsive + accessibility audit**: all 7 locked viewports render without
  horizontal overflow (screenshots in `docs/screenshots/phase4/`); touch targets
  ≥44 px at 1024×600 (the 28 px row-action button hit area was expanded to 44 px);
  axe-core: zero critical/serious violations on landing/sign-in/dashboard/patients/
  settings/activity-logs (muted slate palette nudged darker for WCAG AA — same hue
  and hierarchy; disabled-button state darkened; scrollable tables made
  keyboard-focusable). Remaining violations are moderate/minor, recorded in the
  final report.
- **Checklist completeness**: all elements below are implemented or explicitly
  decided; P5 patient-portal screens and the P3 appointments backend remain the
  only open items (recorded in `docs/FINAL-REPORT.md` limitations).

## Patient email verification — real SMTP (2026-10-07 rework)

The Email Address field is the patient account-verification channel (not just
contact information). **There is no mock mode**: every verification email goes
through real SMTP with nodemailer — no console-logged links, no dev outbox
endpoint.

- **Activation rule (2026-10-07 change)**: verifying the email link ACTIVATES
  the patient account (`users.status = 'active'`, audit-logged with
  `activatedAccount`) — no Admin approval is needed to sign in. Admin
  verification stays but is identity-only: it issues the Patient ID and no
  longer blocks sign-in (the pending-approval block applies only to
  Admin/Health Worker roles now). Screening results, timings, and report
  routes refuse patients with no issued ID (`403 PATIENT_ID_PENDING`), and
  the patient portal shows a "Your Patient ID has not been issued yet" notice
  with results/reports hidden until then.
- **Registration** (`POST /api/auth/patient/signup`) creates the pending
  account and sends a verification email. The token is 32 random bytes,
  stored **SHA-256 hashed** with a 24 h expiry in `email_tokens` (purpose
  column for future token kinds); the raw token only ever appears inside the
  email. Verification links are built from `APP_BASE_URL` — an address the
  patient's phone can reach (never localhost in production). Resend
  invalidates earlier tokens. Backfill: every existing account was marked
  `email_verified = 1` so current accounts keep signing in.
- **Outbox + retry worker**: every message is INSERTed into `email_outbox`
  (`to, subject, body, status pending|sent|failed, attempts, last_error`)
  first; the request path then attempts the SMTP send immediately and the
  response carries the honest outcome — `sent` (SMTP accepted), `queued`
  (this attempt failed; a background worker retries with exponential
  backoff), or `unavailable` (SMTP not configured — the app still boots,
  sign-up still works, and the UI says honestly that no email could be
  sent). The UI never claims "email sent" unless the SMTP send succeeded.
- **Startup check**: `transporter.verify()` runs at boot and logs whether the
  relay is reachable; missing SMTP settings log a warning, never fatal. No
  SMTP credentials or tokens are ever logged.
- **Endpoints**: `POST /api/auth/patient/verify-email` (token in body or
  query; distinct `TOKEN_EXPIRED` / `TOKEN_USED` / `INVALID_TOKEN` codes) ·
  `POST /api/auth/patient/resend-verification` (rate-limited per address;
  identical generic response whether or not the email exists — its delivery
  field mirrors what a real send would currently produce, so it never
  reveals account existence).
- **Admin override for offline units**: `POST /api/patients/:id/verify-email`
  (Admin-only on the server, Admin portal) marks a linked patient account's
  email as verified manually — required reason, audit-logged
  (`email.manually_verified`). `GET /api/patients/:id` includes the
  `emailVerification` state; the patient view shows an Email verified /
  unverified badge and the override action with a confirmation dialog and
  reason field.
- **Audit**: `email.sent`, `email.send_failed`, `email.send_unavailable`,
  `email.verification_sent`, `email.verification_completed`,
  `email.verification_failed` (reason only), `email.verification_resend`,
  `email.manually_verified`. Tokens and SMTP credentials are never logged.
- **UI**: sign-up ends on a "Check your email" screen (delivery-aware,
  Resend with a 60 s cooldown); the public `/verify-email` page shows
  success / expired / used / invalid states; the login page offers Resend on
  the unverified-email error.
- **Tests**: not run in this pass (manual testing per the task brief); the
  existing email suites reference the removed mock mode and are expected to
  need updating when the suite is next exercised.

## Landing (P1)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Access Portals (header) | smooth-scroll to #portals | P1 | — | — | — | — | — |
| Get Started | scroll to #portals | P1 | — | — | — | — | — |
| How PeekSee Works | scroll to info section | P1 | — | — | — | — | — |
| Open portal (Admin/HW/Patient) ×3 | route to role sign-in | P1 | — | — | — | navigates | — |

## Auth pages (P1)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Sign In (all 3 portals) | authenticate — **portal isolation**: each portal calls only its own endpoint; wrong-portal accounts get the server's authorization message | P1 | `POST /auth/:portal/login` | zod: email format, password required; pending/disabled account → specific message | button spinner, disabled (double-submit guard) | cookie set → role landing page | "Invalid email or password"; "Account pending approval" for pending HW |
| Sign up links | → registration for that role | P1 | — | — | — | navigates | — |
| Create Account (Admin) | access request → pending admin account (cannot sign in) | P1 | `POST /auth/admin/signup` (rate-limited) | name, email, password≥min, confirm match | spinner | "Awaiting SuperAdmin approval" state (Stitch pending-callout visual) | duplicate email; rate-limit message |
| Create Account (Healthworker) | self-register HW → pending | P1 | `POST /auth/healthworker/signup` | full name, email, phone, facility required (facilities from DB), password rules | spinner | submit → "Registration Submitted — Awaiting Approval" state (Stitch exact) | duplicate email, invalid facility |
| Station/Facility select | choose facility | P1 | `GET /facilities` | must select | options loading | — | fetch error text |
| Register Patient (patient sign-up) | patient self-registration → pending | P1 | `POST /auth/patient/signup` (rate-limited) | name, DOB (not future, plausible age), gender, phone, email, address, **password + confirm (decided: email+password login)** | spinner | pending state message ("awaiting verification to receive Patient ID") | duplicate email/phone; password rule errors |
| ~~Sign in with Google (patient)~~ | **Decided: hidden** (no OAuth offline) | — | — | — | — | — | — |
| Forgot password? | **Decided:** "request a temporary password from your administrator" notice; admin issues it in user management | P4 | `POST /auth/forgot-password` (records a reset request for the admin queue) | email exists | spinner | notice shown | generic error |
| visibility toggles | show/hide password | P1 | — | — | — | — | — |
| Back to Portal Selection | → landing | P1 | — | — | — | navigates | — |

## Application shell (P1–P2)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Nav items (5) | route | P1 | — | active state = `#185699` fill | — | — | — |
| Log out | end session | P1 | `POST /auth/logout` | — | spinner | → login; **IndexedDB cleared** (policy) | — |
| Notifications bell | panel: pending access requests (superadmin), patients awaiting verification (admins), sessions in progress — items link to the work and clear when it is done (no read-state store) | P4 | `GET /users?status=pending`, `GET /patients?status=pending`, `GET /dashboard/stats` | — | skeleton | badge counts live | error text + retry |
| Help (?) | modal: dashboard features + navigation (role-aware), Esc/close button, focus trapped | P4 | — | — | — | — | — |
| Add Walk-in | start walk-in flow (patient search/register → session) | P2 | `POST /patients` then `POST /screenings` | patient form rules | spinner on create | opens capture modal | form errors |
| View Schedule | → Appointments | P2 | — | — | — | navigates | — |
| Decline / Confirm (rail) | decide pending appointment | P3 | `PATCH /appointments/:id` | — | per-card spinner, disable both | card leaves rail; audit log | toast, card stays |
| ⌘K | focus search | P2 | — | — | — | — | — |
| ~~Mock-mode label (footer/status)~~ | removed from the shell at product request; mock inference is still noted on the screening result page | P1 | `GET /meta` | — | — | — | — |

## Dashboard (P2)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| KPI cards (Patients/Sessions/Appointments) | live aggregates | P2 | `GET /screenings/stats` (or dashboard aggregate route) | — | skeleton values | numbers + deltas | per-card error text |
| Monthly (chart range) | toggle range | P2 | same route, `?range=` | — | chart skeleton | re-render | — |
| Patients by Age chart | real data | P2 | dashboard aggregate | — | skeleton | — | — |
| View detailed logs → | → Activity Logs | P3 | — | — | — | navigates | — |
| Session History rings | computed from screenings | P2 | dashboard aggregate | — | skeleton | — | — |
| See more → | → Appointments | P3 | — | — | — | navigates | — |
| Appointments table | today's list | P2 | `GET /appointments?date=today` | — | skeleton rows | rows | empty state ("No appointments") |
| Mini calendar ‹ › | month nav | P2 | `GET /appointments?month=` | — | — | — | — |

## Patient Reports list (P2)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Search input | live filter name/ID/date | P2 | `GET /screenings?q=` (debounced) | — | — | filtered rows | — |
| Sort Filter popover (A-Z/ID/Date) | sort | P2 | `GET /screenings?sort=` | — | — | re-sorted | — |
| Status pills All/Completed/Pending Review (+counts) | filter | P2 | `GET /screenings?status=` | — | — | counts update | — |
| Eye icon → report modal (read) | open report | P2 | `GET /screenings/:id` | — | modal skeleton | modal renders | modal error state |
| Pencil icon → report modal (review) | open in review mode | P2 | `GET /screenings/:id` | — | skeleton | modal w/ review controls | error |
| Pagination | page | P2 | `page=` | clamp | — | — | — |
| **add** Local/Synced/Pending label per row | sync state (policy) | P6 | from `sync_state` | — | — | — | — |
| **add** Conflict flag on patient rows | LWW conflicts (policy) | P6 | from sync response | — | — | — | — |

## Report modal (P2)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Edit Info | edit patient (same form rules as registration) | P2 | `PATCH /patients/:id` | patient form rules | spinner | updated in place; audit log | form errors |
| View Details → (session) | open that screening | P2 | `GET /screenings/:id` | — | — | swaps content | — |
| + Add Tags | add clinical tag | P2 | `PATCH /screenings/:id` (tags) | non-empty | spinner | tag pill appears | toast |
| Edit / Save (remarks) | clinical notes | P2 | `PATCH /screenings/:id` | non-empty on save | spinner; disable during save | "Last edited by …" updates; audit log | toast + keep draft |
| Download / Print Report (Stitch label "Upload Report") | export report PDF / send to printer | P2 | `GET /screenings/:id/report.pdf` · `POST /screenings/:id/print` | printer healthy for print | spinner | download starts / print job id | "Print failed" toast |
| Heatmap section | **add**: hidden when none exists (policy) | P2 | from analyze response | — | — | — | — |
| Report PDF preview | live render of PDFKit layout | P2 | `GET /screenings/:id/report.pdf` (or JSON render data) | — | placeholder | preview | error text |
| Close X / Esc | close | P2 | — | — | — | — | — |

## Screening capture modal (P2)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Start Session | begin timed session | P2 | `POST /screenings` | patient selected | spinner | timings start; Socket.IO `screening:stage` | toast |
| Scan Left/Right Eye | select laterality | P2 | client state (laterality recorded per screening) | — | — | Live/Ready badges | — |
| Preview viewport | MJPEG feed | P2 | `GET /camera/preview` | — | spinner until first frame | live feed | "Camera unavailable" + retry |
| Capture | grab still | P2 | `POST /screenings/:id/captures` | camera healthy | shutter state, disabled | thumbnail shown; `capture:ready` | "Capture failed" + Retake |
| Retake | discard + re-capture | P2 | (local) | — | — | preview resumes | — |
| Fullscreen / Esc | expand viewport | P2 | — | — | — | — | — |
| Proceed | submit for inference | P2 | `POST /screenings/:id/analyze` | capture exists | progress per stage (Socket.IO `timing:update`) | result step | retry; stage where it failed |
| **add** 150 s timer + stage timings | policy; **decided: warn-only when exceeded** (badge + audit note, never blocks) | P2 | `GET /screenings/:id/timings` + socket | — | — | total vs budget shown | — |
| **add** Result step (badge, confidence, per-eye summary, Next eye / Finish) | gap screen from report elements | P2 | analyze response | — | — | — | — |
| Close X | abort (confirm if captures exist) | P2 | `PATCH /screenings/:id` (cancel) | — | — | — | — |

## Appointments (P3)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Search / Sort Filter | filter+sort | P3 | `GET /appointments?q=&sort=` | — | — | — | — |
| Pencil (Edit note) | open detail modal | P3 | `GET /appointments/:id` | — | modal skeleton | modal | error |
| Calendar (Schedule) | open booking modal | P3 | `GET /appointments/slots?date=` | — | slots skeleton | modal | error |
| Reschedule > | booking modal (reschedule mode) | P3 | same | — | — | — | — |
| Edit / Save (remarks) | appointment note | P3 | `PATCH /appointments/:id` | non-empty on save | spinner | audit log | toast |
| Calendar ‹ ›, day cells, Morning/Afternoon, quick slots, From/To | compose slot | P3 | `GET /appointments/slots?date=` | booked days disabled (striped state) | slots loading | selection updates | — |
| Cancel / Confirm Reschedule (or Book) | commit | P3 | `PATCH /appointments/:id` (or `POST /appointments`) | slot selected, not past | spinner, disabled | closed; rail/table refresh; audit log | "Slot no longer available" |
| Pagination | page | P3 | `page=` | clamp | — | — | — |

## Activity Logs (P3)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Filter dropdown (A-Z/Patient ID/Date&Time) | sort | P3 | `GET /audit-logs?sort=` | — | — | — | — |
| Timeline pills (Today/7 Days/Month) | date filter | P3 | `GET /audit-logs?range=` | — | — | — | — |
| Pagination | page | P3 | `page=` | — | skeleton rows | — | — |
| (rows are read-only — append-only policy) | — | — | — | — | — | — | — |

## Settings (P4)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Tabs (Account & Profile / Session & Device) | switch tab | P4 | — | — | — | — | — |
| Save Changes | profile update | P4 | `PATCH /users/:id` | name, email unique, phone | spinner | toast; audit log | field errors |
| Delete / Update (picture) | avatars are initials-derived per Stitch; buttons decorative-only in v1 (no uploads on the Pi) | P4 | — | — | — | — | — |
| 2FA toggle | **Decided: decorative-only** (rendered per Stitch, `aria-disabled`, no backend call) | P4 | — | — | — | — | — |
| Log-In Alert toggle | **Decided: decorative-only** (same as 2FA) | P4 | — | — | — | — | — |
| Save Password | change password | P4 | `PATCH /users/:id/password` | old matches (argon2 verify), new meets policy, differs from old | spinner | toast; audit log | "Current password incorrect" |
| Session/Device list | active sessions | P4 | `GET /users/:id/sessions` | — | skeleton | rows | error |
| **add** Sign out other devices | revoke sessions | P4 | `POST /users/:id/sessions/revoke` | — | spinner | rows update | toast |

## Gap screens (functional additions)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Patients page: list/search/filter | patient directory | P4 | `GET /patients` | — | skeleton | — | — |
| Patients: Verify + issue Patient ID | admin verification (policy) | P4 | `POST /patients/:id/verify` | identity check confirmed by admin | spinner | Patient ID shown; account active | toast |
| Patients: create walk-in (reuse sign-up form) | HW creates patient | P2 | `POST /patients` | registration rules | spinner | opens session | field errors |
| Users page: approve/reject pending Admins & HW, create Admins, disable | superadmin | P4 | `POST /users/:id/approve`, `/reject`, `/deactivate`; `POST /users` | approval/rejection require a pending target; reject asks optional reason | spinner | audit log (approval & rejection) | toast |
| Users page: issue temporary password (forgot-password path) | superadmin,admin | P4 | `POST /users/:id/reset-password` | generated temp password meets policy | spinner | temp password shown once; audit log | toast |
| Notifications panel | pending counts → links | P4 | as shell row | — | — | — | — |
| Patient portal: results list + report view (phone) | patient sees own screenings | P5 | `GET /patients/:id/screenings`, report routes (own-scoped) | ownership enforced server-side | skeleton | — | — |
| QR pairing on printed report | pairing token in PDF | P5 | `POST /screenings/:id/pairing` | — | — | QR rendered in PDF | — |
| Pairing join (phone) | join `screening:{id}` room | P5 | Socket.IO `pairing:join` | token valid + unexpired + unused | — | `pairing:accepted` | `pairing:rejected` |
| Print | CUPS print of report | P5 | `POST /screenings/:id/print` | printer healthy | spinner | job id; audit | "Print failed" |
| Offline sync (pending queue, retry, conflicts) | policy | P6 | `POST /sync` | idempotency keys | queue status UI | Synced labels | Pending + retry |
| Session-expiry wipe of IndexedDB | policy | P6 | client-side on 401/expiry | — | — | — | — |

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
| Mock-mode labels in the UI | `GET /api/meta` → `MockModeBar` status strip in shell + chips in auth/landing footers (Playwright asserts "Mock hardware" visible). |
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
| Sign In (all 3 portals) | authenticate | P1 | `POST /auth/login` | zod: email format, password required; pending/disabled account → specific message | button spinner, disabled (double-submit guard) | cookie set → role landing page | "Invalid email or password"; "Account pending approval" for pending HW |
| Sign up links | → registration for that role | P1 | — | — | — | navigates | — |
| Create Account (Admin) | access request → pending admin account (cannot sign in) | P1 | `POST /auth/register` (rate-limited) | name, email, password≥min, confirm match | spinner | "Awaiting SuperAdmin approval" state (Stitch pending-callout visual) | duplicate email; rate-limit message |
| Create Account (Healthworker) | self-register HW → pending | P1 | `POST /auth/register` | full name, email, phone, facility required (facilities from DB), password rules | spinner | submit → "Registration Submitted — Awaiting Approval" state (Stitch exact) | duplicate email, invalid facility |
| Station/Facility select | choose facility | P1 | `GET /facilities` | must select | options loading | — | fetch error text |
| Register Patient (patient sign-up) | patient self-registration → pending | P1 | `POST /auth/register` (rate-limited) | name, DOB (not future, plausible age), gender, phone, email, address, **password + confirm (decided: email+password login)** | spinner | pending state message ("awaiting verification to receive Patient ID") | duplicate email/phone; password rule errors |
| ~~Sign in with Google (patient)~~ | **Decided: hidden** (no OAuth offline) | — | — | — | — | — | — |
| Forgot password? | **Decided:** "request a temporary password from your administrator" notice; admin issues it in user management | P4 | `POST /auth/forgot-password` (records a reset request for the admin queue) | email exists | spinner | notice shown | generic error |
| visibility toggles | show/hide password | P1 | — | — | — | — | — |
| Back to Portal Selection | → landing | P1 | — | — | — | navigates | — |

## Application shell (P1–P2)

| Element | Function | Phase | Backend route | Validation | Loading | Success | Error |
|---|---|---|---|---|---|---|---|
| Nav items (5) | route | P1 | — | active state = `#185699` fill | — | — | — |
| Log out | end session | P1 | `POST /auth/logout` | — | spinner | → login; **IndexedDB cleared** (policy) | — |
| Notifications bell | **add**: panel with pending verifications, reviews | P4 | `GET /users?status=pending`, `GET /screenings?status=pending_review` | — | skeleton | badge counts live | error text |
| Help (?) | decorative-only (default — confirm if you want a real help panel) | P4 | — | — | — | — | — |
| Add Walk-in | start walk-in flow (patient search/register → session) | P2 | `POST /patients` then `POST /screenings` | patient form rules | spinner on create | opens capture modal | form errors |
| View Schedule | → Appointments | P2 | — | — | — | navigates | — |
| Decline / Confirm (rail) | decide pending appointment | P3 | `PATCH /appointments/:id` | — | per-card spinner, disable both | card leaves rail; audit log | toast, card stays |
| ⌘K | focus search | P2 | — | — | — | — | — |
| **add** Mock-mode label (footer/status) | show active mock providers | P1 | `GET /meta` | — | — | label rendered | meta fetch error → hide label? no — show "unknown" |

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

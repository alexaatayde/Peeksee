# PeekSee — Software Functional Audit (2026-11-16)

Audit only. No application code, schema, configuration or data was changed. The only file written is this report.

**Evidence tags:** **[C]** code inspection · **[T]** covered by a passing automated test · **[M]** needs your manual check. Where a row says "Working [C][T]", the code path exists and tests exercise it, but it has not been clicked through in a browser.

Hardware (GPIO, IMX219, CUPS) and model training are out of scope. Those providers were only checked for how the software handles them being unavailable.

---

## 1. Executive summary

**Overall:** the backend is in good shape. Endpoints are guarded server-side by role and portal, SQLCipher is enforced, the audit log is append-only, and the release gate is checked on every read a patient can reach. All automated suites pass (379 backend, 210 frontend, 50 sidecar), both typechecks pass, and both production builds succeed.

The gaps are mostly **frontend wiring that was never built for backend features that exist**, plus two result-correctness bugs.

**Blockers before software integration can be called complete:**

1. **Patients can never see a released result through the UI.** Patient reads need `patients.verified_at`, which only `POST /api/patients/:id/link-account` sets (outside the dev seed). Neither portal has UI for it: there's no "show my code" screen for patients and no "enter code" field for staff. Flows 5 and 7 cannot be finished.
2. **Walk-in screenings can't start in production.** `CONSENT_REQUIRED` defaults to `true` when `NODE_ENV=production`, and no UI records staff-assisted consent (`POST /api/patients/:id/consents`). Development hides this because the flag is `false` there.
3. **The patient can see the wrong result.** The patient portal's Normal / Referral label comes from `screenings.classification`, which is the worst of *every* AI run in the session, including runs replaced by a retake or re-analysis. The staff screen and the PDF use the latest run per eye. They can disagree.
4. **A screening with no AI result can be released, and the patient sees "Referral needed".** The Patient Reports modal allows release once a report exists, even when there are zero AI results. The portal maps a `null` classification to `referral_needed`.
5. **There's no clinic patient list or search page.** A returning patient with no appointment and no screening can't be found. `GET /api/patients` exists but nothing uses it except the notifications bell.
6. **Patients have no password recovery.** The reset endpoint refuses patient accounts, and the Forgot Password page says "an Admin" can reset, but only SuperAdmins can.
7. **The patient "Two-factor authentication" and "Login alerts" switches are mocks** that keep their state in memory only. A patient can switch 2FA "on" and get nothing.

The SuperAdmin portal (phases 1–5 plus deactivate/delete) is the most complete area. It has wide test coverage and no blocking issue was found.

---

## 2. Screen inventory

Routes are defined in `frontend/src/App.tsx`.

### Public / auth
| Route | Screen | Notes |
|---|---|---|
| `/` | Landing | Portal chooser |
| `/login`, `/login/:role` | Login | Portal comes from the route; server rechecks it |
| `/register`, `/register/:role` | Register | Patient sign-up with consent notice; staff "request access" |
| `/verify-email` | VerifyEmail | Token landing page; resend |
| `/forgot-password` | ForgotPassword | Static text only (see H4) |
| `/change-password` | ChangePassword | Forced change after a SuperAdmin reset |

### SuperAdmin portal (`AdminShell`, SuperAdmin only)
`/admin` Dashboard · `/admin/users` · `/admin/facilities` · `/admin/sessions` · `/admin/activity-logs` · `/admin/ai-model` · `/admin/device` · `/admin/consent` · `/admin/email` · `/admin/backup` · `/admin/settings` · `/admin/profile`. SuperAdmins can also open the clinic pages, except `/dashboard`.

### Clinic portal (`AppShell`: Admin + Health Worker)
| Route | Admin | Health Worker |
|---|---|---|
| `/dashboard` | ✓ | ✓ |
| `/reports` (Patient Reports + `PatientReportModal`) | ✓ | ✓ |
| `/appointments` | ✓ | ✓ |
| `/activity-logs` | ✓ | ✗ (hidden in nav; API returns 403) |
| `/settings` | ✓ | ✓ |
| `/patients/new` | ✓ | ✓ |
| `/patients/:id` (profile, edit panel, delete, email override) | ✓ (delete and override are Admin only) | ✓ (no delete or override) |
| `/screenings/new?patientId=` | ✓ | ✓ |
| `/screenings/:id` (wizard → `ScreeningResult`) | ✓ | ✓ |
| **Patient list / search** | **missing** | **missing** |
| **My Activity** | n/a | **missing** |

### Patient portal (`PatientLayout`, patient only)
`/patient` Dashboard · `/patient/reports` · `/patient/reports/:screeningId` (ReportViewer, lazy-loaded) · `/patient/appointments` · `/patient/appointments/book` · `/patient/settings` · `/patient/settings/devices`.

Missing: link-code screen, consent view and research preference.

### Dead / unused
`pages/Placeholder.tsx` (never imported) · `lib/offline/store.ts: allCachedPatients, pendingCreateWrites` (tests only) · `lib/offline/sync.ts: onSyncOutcome` (no subscriber).

---

## 3. Functional audit matrix

Legend. Frontend: Connected / Partial / Mock / Missing. Backend: Working / Partial / Missing. Database: Persisted / Mock / N/A.

### 3A. SuperAdmin

| Screen | Feature | FE | BE | DB | Status | Evidence | Issue | Pri | Recommended fix |
|---|---|---|---|---|---|---|---|---|---|
| Dashboard | KPIs, health, storage | Connected | Working | Persisted | Working [C][T] | `routes/system.ts /overview`; superadmin-portal tests | — | — | — |
| Users | List all/staff/patients, search, status chips, 25 per page | Connected | Working | Persisted | Working [C][T] | `routes/users.ts GET /`; `user-deactivation-deletion.test.ts` | — | — | — |
| Users | Create staff (pre-approved) | Connected | Working | Persisted | Working [C][T] | `POST /api/users` | — | — | — |
| Users | Approve / reject staff request | Connected | Working | Persisted | Working [C][T] | `/:id/approve`, `/:id/reject` | — | — | — |
| Users | Reset password (temp password, 24 h, force change, sign out all) | Connected | Working | Persisted | Working for staff [C][T] | `/:id/reset-password` | Refuses patient accounts (see H4) | High | See H4 |
| Users | Deactivate / reactivate (revokes sessions and sockets) | Connected | Working | Persisted | Working [C][T] | `PATCH /:id`, `disconnectSessions` | — | — | — |
| Users | Permanent delete (check → type DELETE → confirm) | Connected | Working | Persisted | Working [C][T] | `deletion-check`, `DELETE /:id`, `services/userDeletion.ts` | Any account that has signed in has audit rows, so only never-used accounts can be deleted. This is by design and was already raised as an open decision. | Low | Decide on anonymize-in-place |
| Facilities | List, create, edit, deactivate | Connected | Working | Persisted | Working [C][T] | `routes/facilities.ts` | Facility code is still not the Patient ID prefix (open decision). Patient count goes through `created_by`. | Low | Decision |
| Sessions | List, end one, end all others | Connected | Working | Persisted | Working [C][T] | `routes/adminSessions.ts` | — | — | — |
| Activity Logs | Filters (user, action, role, from/to), CSV export (audited) | Connected | Working | Persisted | Working [C][T] | `routes/audit-logs.ts` | "Today" compares a UTC date with a local date (M4) | Medium | See M4 |
| AI Model | Mode switch, model upload/validate, test | Connected | Working | Persisted | Working [C][T] (no real model) | `routes/systemAi.ts`, sidecar `POST /model` | Real ONNX model not present; mock mode is labeled | — | Out of scope |
| Device | LED levels/flash, printer default/test, camera test frame | Connected | Working | Persisted | Working with mocks [C][T] | `routes/systemDevice.ts` | Hardware out of scope | — | — |
| Consent Notice | Draft, publish (append-only versions) | Connected | Working | Persisted | Working [C][T] | `routes/systemConsent.ts`, migration 018 | — | — | — |
| Email/SMTP | Settings (password encrypted), test, outbox, retry | Connected | Working | Persisted | Working [C][T] | `routes/systemSmtp.ts` | Real delivery needs SMTP | — | [M] |
| Backup & Restore | Create, verify, download, staged restore, schedule | Connected | Working | Persisted | Working [C][T] | `services/backupService.ts` | USB target is intentionally disabled. README still recommends `deploy/backup-db.mjs`, which doesn't work on encrypted DBs (L3). | Low | Fix README |
| System Settings | Timeout, password length, lockout, patient sign-up, timer, shots, auto-print, branding | Connected | Working | Persisted | Working [C][T] | `services/portalSettings.ts`; every key is enforced server-side | The session timeout only applies to new sign-ins | Low | Document |
| Profile | Name/email/phone, password, devices | Connected | Working | Persisted | Working [C][T] | `routes/settings.ts` | Device list includes expired sessions (M2) | Medium | See M2 |

### 3B. Admin (clinic portal)

Admin = everything Health Worker has, plus Activity Logs, patient soft-delete and the manual email-verification override. Admins can't manage users, reset passwords or change system settings: those are SuperAdmin-only on the server (`requireRole('superadmin') + requirePortal('admin')`).

| Screen | Feature | FE | BE | DB | Status | Evidence | Issue | Pri | Recommended fix |
|---|---|---|---|---|---|---|---|---|---|
| Dashboard | Stats, charts, calendar, recent screenings | Connected | Working | Persisted | Partial [C] | `routes/dashboard.ts` | "Today" counts use the UTC date (M4). Age chart drops other/unspecified gender and ages 90+. Monthly chart counts "other" as male (L5). Response still carries a stale `appointments` placeholder (L1). | Medium | See M4, L5 |
| Patient list / search | Find any patient | **Missing** | Working (`GET /api/patients`: q, status, sort, pages) | Persisted | **Missing** | No route in `App.tsx` | Patients without an appointment or screening can't be reached | High | H3 |
| Patient profile | View, edit (`PATCH`), live refresh | Connected | Working | Persisted | Working [C][T] | `PatientProfile.tsx`, `PatientEditPanel.tsx` | Optional fields can't be cleared once set (L2) | Low | L2 |
| Patient profile | Soft delete (Admin) | Connected | Working | Persisted | Partial [C] | `DELETE /api/patients/:id` | Linked login stays active, and pending appointments stay booked (M8) | Medium | M8 |
| Patient profile | Manual email verification (reason, audited) | Connected | Working | Persisted | Working [C][T] | `POST /:id/verify-email` | — | — | — |
| Patient profile | Consent status / history / record signature | **Missing** | Working | Persisted | **Missing** | `POST/GET /:id/consents`; no frontend caller | H2 | High | H2 |
| Patient profile | Link online account by code | **Missing** | Working | Persisted | **Missing** | `POST /:id/link-account`; no frontend caller | H1 | High | H1 |
| Patient profile | Reassign account email | **Missing** | Working | Persisted | **Missing** | `POST /:id/reassign-email`; no caller | — | Medium | Add with H1 |
| Patient Reports | Search, status pills, pages, open modal | Connected | Working | Persisted | Working [C][T] | `GET /api/screenings`; `report-modal.test.tsx` | — | — | — |
| Report modal | Generate, preview, download (held until release) | Connected | Working | Persisted | Working [C][T] | `assertMayDistributeReport` | — | — | — |
| Report modal | "Upload Result" = release | Connected | Partial | Persisted | **Broken edge** [C] | `PatientReportModal.tsx:366` | Allows release with zero AI results (CR2) | Critical | CR2 |
| Report modal | Edit patient from the modal (offline-aware) | Connected | Working | Persisted | Working [C][T] | `lib/patientEdit.ts` | — | — | — |
| Appointments | List, search, sort, pages, live updates | Connected | Working | Persisted | Working [C][T] | `appointments-live.test.tsx` | No status filter in the UI, though the backend supports one | Low | Add filter |
| Appointments | Confirm / decline / complete / cancel | Connected | Working | Persisted | Working [C][T] | `PATCH /api/appointments/:id`, transition table | No confirmation dialog for Decline/Cancel | Low | — |
| Appointments | Staff booking / walk-in appointment / reschedule | **Missing** | Working (`POST` with `patientId`, `PATCH scheduledAt`) | — | **Missing** | "Add walk-in" goes to `/patients/new` and creates a patient, not an appointment | M7 | Medium | M7 |
| Result review | Release (`ScreeningResult`) | Connected | Working | Persisted | Working [C][T] | `POST /:id/release` | The same health worker can release their own screening (M11) | Medium | Decision |
| Activity Logs | Clinic feed, search, range, CSV | Connected | Working | Persisted | Working [C][T] | `ActivityLogs.tsx` | Same UTC "today" issue | Medium | M4 |
| Settings | Profile, password, sessions | Connected | Working | Persisted | Working [C] | `routes/settings.ts` | M2 | Medium | M2 |

### 3C. Health Worker

| Screen | Feature | FE | BE | DB | Status | Evidence | Issue | Pri | Recommended fix |
|---|---|---|---|---|---|---|---|---|---|
| Patient registration | Form, validation, auto Patient ID and UUID | Connected | Working | Persisted | Working [C][T] | `PatientNew.tsx`, trigger `patients_assign_identity` (010) | An email already used by a self-registered record returns 409, and there's no way to find that record (M9) | Medium | M9 |
| Patient registration | Offline queue (encrypted IndexedDB, idempotent) | Connected | Working | Persisted | Partial [C][T] | `lib/offline/*`, `routes/sync.ts`, `sync.test.ts` | Conflicts and failures are never shown (M3) | Medium | M3 |
| Patient list / search / filters | — | **Missing** | Working | — | **Missing** | — | H3 | High | H3 |
| Patient deletion | Blocked for HW | Hidden | Enforced (403) | — | Working [C][T] | `PATIENT_DELETE_ROLES` | — | — | — |
| Screening start | Consent check, OD/OS choice | Connected | Working | Persisted | **Blocked in production** [C] | `screenings.ts:164` | No way to record consent; the frontend has no handling for `CONSENT_REQUIRED` (H2) | High | H2 |
| Screening wizard | Steps, timer (150/180 s from first capture), LED mode | Connected | Working | Persisted | Working [C][T] | `ScreeningSession.tsx`, `/timings` | — | — | — |
| Capture | Unit camera (mock), webcam / test image (dev only) | Connected | Working | Persisted (encrypted) | Working [C][T] | `/capture`, `/capture-upload` (403 unless `HARDWARE_MODE=mock`) | — | — | — |
| Retake | Replaces the capture group | Connected | Partial | Persisted | **Partial** [C] | `captureEye` deletes images only | Earlier `ai_results` for that eye stay and still feed the aggregate (CR1) | Critical | CR1 |
| Analysis | Mock / ONNX, sidecar down → error state | Connected | Working | Persisted | Working [C][T] | `analyze.test.ts`, `real-mode.test.ts`, e2e port 3103 design | Aggregate bug (CR1). No guard against duplicate submits (each click adds a row). | Critical | CR1 |
| Finish / cancel | → `pending_review` / `cancelled` | Connected | Working | Persisted | Partial [C] | `/finish` | Can finish with no analysis (feeds CR2) | Critical | CR2 |
| Non-clinical labeling | Banner + PDF stamp for mock AI or dev capture; production blocks release | Connected | Working | — | Working [C][T] | `nonClinicalReasons`, `assertReleasable` | The patient ReportViewer page doesn't show the flag (M13) | Medium | M13 |
| Report | Generate / regenerate / preview / print | Connected | Working | Persisted | Working with mock printer [C][T] | `reportService.ts` | Patient sheet QR promises live updates that don't exist (M5). Remarks are never writable (M10). | Medium | M5, M10 |
| My Activity | Role-limited log | **Missing** | Missing (audit API is Admin+) | — | **Missing** | `audit-logs.ts ROLES` | M6 | Medium | M6 |
| Settings | Profile, password, sessions | Connected | Working | Persisted | Working [C] | — | M2 | Medium | M2 |

### 3D. Patient

| Screen | Feature | FE | BE | DB | Status | Evidence | Issue | Pri | Recommended fix |
|---|---|---|---|---|---|---|---|---|---|
| Register | Details, consent (care required, research optional), facility | Connected | Working | Persisted | Working [C][T] | `POST /api/auth/patient/signup` | Every sign-up also creates an unconfirmed `patients` row | — | By design |
| Verify email | Link (24 h, single use), resend, honest delivery state | Connected | Working | Persisted | Working [C][T] | `email-verification.test.ts`, `verify-email.test.tsx` | Needs real SMTP for an end-to-end check | — | [M] |
| Sign in / out / persistence | Cookie JWT, `/auth/me` at boot, revoke on logout | Connected | Working | Persisted | Working [C][T] | `portal-auth.test.ts`, `session.test.tsx` | — | — | — |
| Account linking | Show short code | **Missing** | Working (`POST /me/link-code`) | Persisted | **Missing** | No frontend caller | H1 | High | H1 |
| Dashboard | Profile card, history, appointments | Connected | Working | Persisted | Working [C][T] | `patient-portal.test.tsx` | — | — | — |
| My Reports | List; pending vs ready | Connected | Working | Persisted | **Partial** [C] | `patientApi.listReports` | An unlinked account sees released screenings as "Pending" forever, with no explanation (M12). One extra request per screening (L11). | High (via H1) | H1, M12 |
| Report Viewer | PDF preview and download | Connected | Working | Persisted | Working once linked [C][T] | `ReportViewer.tsx`, `/pdf?download=1` | Label is wrong for null or stale classification (CR1, CR2) | Critical | CR1, CR2 |
| Release gate | Unreleased results hidden in UI **and** API | Connected | Working | — | Working [C][T] | `assertPatientMaySeeResults` on `GET /screenings/:id`, `/reports`, `/pdf`, `/timings`, socket join | — | — | — |
| Book appointment | Calendar, slots, idempotent booking | Connected | Working | Persisted | Working [C][T] | `appointments.test.ts` | — | — | — |
| My Appointments | List, details, cancel (pending/confirmed), live status | Connected | Working | Persisted | Working [C][T] | `/:id/cancel` | — | — | — |
| Settings | Profile edit | Connected | Partial | Persisted | **Partial** [C] | `PATCH /api/settings/profile` | Changing the email skips re-verification and leaves `patients.email` unchanged (M1) | Medium | M1 |
| Settings | Password change (revokes other sessions) | Connected | Working | Persisted | Working [C][T] | `/settings/password` | — | — | — |
| Settings | 2FA / login alerts switches | **Mock** | Missing | Mock (memory only) | **Mock** | `lib/patientMocks.ts` | Looks like a real security setting (H5) | High | H5 |
| Devices | List, sign out others | Connected | Partial | Persisted | Partial [C] | `GET /settings/sessions` | Expired sessions shown; browser/OS only known for this device (M2) | Medium | M2 |
| Consent | View notice / choices; withdraw research | **Missing** | Working (`POST /me/consents/research`; `GET /:id/consents`) | Persisted | **Missing** | No frontend caller | H7 | High | H7 |
| Forgot password | — | Static text | Missing | — | **Missing** | `ForgotPassword.tsx` | H4 | High | H4 |

---

## 4. User flow audit

### Flow 1 — Patient registration — **Working** [C][T]
1. `/register/patient` (patient) → `Register.tsx` + `ConsentNotice.tsx` (`GET /api/consents/notice`).
2. `POST /api/auth/patient/signup` creates `users(pending)`, `patient_registrations` and `patients` (UUID + display ID from the trigger), two `consents` rows and an `email_outbox` row. Each step is audited.
3. Email link → `/verify-email` → `POST /api/auth/patient/verify-email`, which sets `email_verified=1, status='active'` and uses up the token.
4. `POST /api/auth/patient/login` → `/patient`.

Gaps: without SMTP, the patient relies on staff using the manual override (Admin only, via the profile). **Manual QA:** register, read the link from the outbox (SuperAdmin → Email), verify, sign in.

### Flow 2 — Staff account management — **Working** [C][T]
SuperAdmin `/admin/users` → `POST /api/users` (active) *or* staff self-request through `/register/admin|healthworker` → approve. The user signs in on their portal (wrong portal → `PORTAL_MISMATCH`, no cookie). Deactivate (`PATCH`) revokes sessions and disconnects sockets. Reactivate. Delete only if never used. Every step writes `user.*` audit rows.

### Flow 3 — Patient record management — **Partial**
Create (`/patients/new` → `POST /api/patients`) → redirect to the profile → edit (`PATCH`, `patient:updated` socket event) all work.
**Broken step:** "patient appears in search". There's no patient search screen (H3). The record can only be reached again through an appointment, a screening row, or the notifications bell.

### Flow 4 — Screening workflow — **Partial**
Profile → `/screenings/new?patientId=` → `POST /api/screenings`. Consent is checked here and **blocks in production** (H2). Then wizard → `/capture` or `/capture-upload` → `/analyze` (mock labeled; ONNX + sidecar; sidecar down → `screening:failed` + error UI) → `/finish` (`pending_review`) → `ScreeningResult` → release → report generate.
Gaps: CR1 (retake/re-analyze leaves stale results in the aggregate), CR2 (release with no AI result), M10 (no remarks), M11 (no separate reviewer). Mock outcomes are labeled on screen and in the PDF, and production refuses to release them.

### Flow 5 — Screening report access — **Broken (UI)**
Release → `screening:released` sent to the patient's room → My Reports → `GET /api/screenings/:id/reports` → **403 `ACCOUNT_NOT_LINKED`**, unless staff linked the account (no UI: H1). The portal swallows the 403 and shows "Pending Results" (M12).
Server side, unreleased results are refused on every read (`assertPatientMaySeeResults`), list rows are stripped (`screeningsForViewer`), and socket joins are refused. **This part works** [T].

### Flow 6 — Appointment booking — **Working** [C][T]
Patient `/patient/appointments/book` → `GET /slots` → `POST /api/appointments` (`clientUuid` makes it idempotent; a unique index guards the slot) → staff see it live (`appointment:update` to the staff room) → confirm/decline (`PATCH`) → patient sees the live status → patient cancels (`/:id/cancel`) or staff mark it completed.
Gaps: no staff-created bookings or reschedule in the UI (M7).

### Flow 7 — Patient account linking — **Missing (UI)**
Backend: `POST /me/link-code` (8-character Crockford code, 15 min, SHA-256 hashed, one live code per account) → staff `POST /:id/link-account` (10 wrong codes per staff member per 15 min, transaction, retires the empty self-registration record, `users.patient_id` set, audited, code can't be reused) → **Working [T]** (`account-linking.test.ts`).
Frontend: **no screen on either side** (H1).

### Flow 8 — Deactivation and deletion — **Working** [C][T]
Confirmation dialogs → eligibility rechecked inside the transaction → sessions revoked and sockets cut → audit rows kept (the `audit_logs` table rejects UPDATE/DELETE).

### Flow 9 — Consent management — **Partial**
Online care + research consent at sign-up: **Working**. Staff-assisted consent with signature: **backend only** (H2). Patient withdrawal of research consent: **backend only** (H7). "Only permitted data enters research": `researchEligibleImages()` exists but **nothing uses it**. There's no research export, so no data flows anywhere today. That's safe, but the feature is unbuilt.

### Flow 10 — Offline and sync — **Partial**
Supported offline: registering a patient and editing a patient (encrypted queue, key derived from the sign-in password). On reconnect: `POST /api/sync`, which is idempotent by `client_uuid`, last-write-wins on `updated_at`.
Gaps (M3): conflict and failure outcomes are never shown (`onSyncOutcome` has no listener). A failed write is retried forever. Last-write-wins compares the client clock with the server clock. Offline patient lookup is limited to records already opened. Screening is online-only (by design).

### Flow 11 — Password recovery — **Partial**
Staff: SuperAdmin reset → temporary password (24 h, single use) → forced change → other sessions revoked. **Working [T].**
Patients: **no path** (H4). The page text also claims Admins can reset, which they can't.

### Flow 12 — Report and audit integrity — **Working** [C][T]
Audit rows exist for: patient view/create/update/delete, screening start/capture/inference/complete/cancel/release, report generate/regenerate/export/print, consent, link, email reassign, user changes, sign-in success/failure, CSV export.
Minor gaps: `/sync` updates don't send `patient:updated`. Report preview (non-download) isn't audited (only export is).

---

## 5. Backend / API findings

| # | Finding | Evidence | Pri |
|---|---|---|---|
| CR1 | `screenings.classification` = worst over **all** `ai_results`, including runs replaced by a retake or re-analysis. `confidence` = the latest row, possibly the other eye. Report and staff UI use the latest run per eye. | `routes/screenings.ts` (analyze transaction); `reportService.ts` "Latest result per eye wins" | Critical |
| CR2 | Release doesn't require any AI result. The portal maps `classification` null or `inconclusive` → `referral_needed`. | `/release`; `patientApi.getReport` | Critical |
| H6 | Legacy `POST /api/auth/login` has **no IP rate limit**. The per-account lockout is off by default, so this is an unthrottled password-guessing endpoint. The frontend doesn't use it. | `routes/auth.ts:546` | High |
| H4 | `/users/:id/reset-password` refuses patients. No self-service reset exists. | `routes/users.ts` | High |
| M1 | `PATCH /api/settings/profile` lets a patient change their login email with no re-verification and leaves `patients.email` stale. This bypasses the staff ID-check reassign flow. | `routes/settings.ts:39` | Medium |
| M2 | `GET /api/settings/sessions` returns expired sessions and omits `user_agent`/`last_seen_at` (columns exist since migration 016). | `routes/settings.ts:88` | Medium |
| M3 | `POST /api/sync` has a role check but no portal check. Last-write-wins trusts the client clock. | `routes/sync.ts` | Medium |
| M4 | "Today" metrics use `date(created_at)` (UTC) against `date('now','localtime')`. Wrong from 00:00 to 08:00 local time in the Philippines. | `routes/dashboard.ts:19,22`; `audit-logs.ts:39` | Medium |
| M5 | The patient sheet prints a QR saying "Scan… with the PeekSee patient app… works once". There's no app and no endpoint that redeems `pairing_tokens`. | `reportService.ts:666` | Medium |
| M8 | Soft-deleting a patient leaves the linked user active (portal then gets 404s) and leaves active appointments holding slots. | `patientService.softDeletePatient` | Medium |
| M10 | `screenings.remarks` is read and shown but no endpoint writes it. | grep `remarks` | Medium |
| L4 | `GET /api/screenings/:id` returns server file paths (`image_path`, `grad_cam_path`). | `screenings.ts:271` | Low |
| L9 | A token whose session row is missing is still accepted. Only a *revoked* row fails. | `middleware/auth.ts` | Low |
| L2 | `updatePatient` uses `??`, so optional fields can't be cleared. | `patientService.ts` | Low |
| — | Endpoints that exist with **no frontend caller**: `/patients/me/link-code`, `/patients/:id/link-account`, `/patients/:id/reassign-email`, `/patients/:id/consents` (POST/GET), `/patients/me/consents/research`, `/patients/:id/consents/:id/signature`, `GET /api/patients` (except the bell), `POST /api/appointments` with `patientId`, `PATCH /api/appointments/:id {scheduledAt,notes}`. | grep | — |

Authorization check: every mutating route has a role check, and operator groups also check the portal claim. Patient-reachable reads are scoped to the patient's own records. No unauthorized-access path was found.

---

## 6. Database findings

- **Encryption:** SQLCipher is enforced at open; `db-encryption.test.ts` passes. Images and PDFs are encrypted at rest (`fileVault`). **[T]**
- **FKs:** `foreign_keys = ON`; migrations check `foreign_key_check`. All patient, screening and user references are declared. **[C]**
- **Append-only:** `audit_logs`, `consents` and `consent_notices` have triggers that reject UPDATE/DELETE. **[C][T]**
- **Idempotency:** `client_uuid UNIQUE` on patients, screenings and appointments. Unique index on active appointment slots. **[C][T]**
- **Integrity concerns:**
  - Stale `ai_results` rows after a retake (CR1). The rows reference a screening, not a capture group, so there's no way to tell which run is current.
  - Every patient sign-up creates a `patients` row, so self-registered and walk-in records can duplicate one person until linked. `patients.email` uniqueness among non-deleted rows makes the walk-in registration fail (M9).
  - `users.patient_id` and `patients.user_id` both describe the same link, and only the link flow keeps them in step.
  - Soft-deleted patients keep active appointments (M8).
- **Transactions:** capture, analyze, link, reassign, delete, user patch and reset all run inside transactions. Analyze has no protection against concurrent duplicate requests.

---

## 7. Automated test results (run 2026-11-16)

| Suite | Result |
|---|---|
| Backend Vitest + Supertest (`backend/`) | **39 files, 379 tests passed**, 0 failed, 0 skipped |
| Frontend Vitest (`frontend/`) | **24 files, 210 tests passed**, 0 failed |
| Sidecar pytest (`sidecar/.venv`) | **50 passed** (1 deprecation warning from starlette/httpx) |
| Backend `tsc --noEmit` | Pass |
| Frontend `tsc -b` | Pass |
| Backend build (`tsc -p`) | Pass |
| Frontend production build (`vite build`) | Pass. 2 warnings: a chunk over 500 kB; `offline/crypto.ts` imported both statically and dynamically |
| Playwright E2E | **Not run.** Blocker: `npm run test:e2e:ci` starts the backends with `NODE_ENV=production`, and `lib/envFile.ts` refuses to start while `backend/.env` exists. Running it would mean moving `backend/.env`, a config change outside this audit's rules. `npm run test:e2e` (dev mode) needs the dev stack running on the seeded dev DB, which would write to the existing database. Chromium 1243 is installed for Playwright 1.63, so browsers are not the blocker. Known from earlier sessions: the legacy `phase1`/`phase2` specs are stale, and 4 `phase3` failures predate the SuperAdmin work. |

Passing tests prove the backend contracts for linking, consent, release gating, sync and deletion. They don't prove the UI flows, because the frontend for H1, H2, H3 and H7 doesn't exist and so has no tests.

---

## 8. Prioritized fix roadmap

Each item can be built and shipped on its own. The order follows the dependencies.

1. **CR1: one current AI result per eye.** In `/analyze`, compute the aggregate from the latest row per eye (same rule as `reportService` and `ScreeningResult`), and take confidence from the row that drives the aggregate. Optionally delete or mark stale `ai_results` for an eye on retake. Add a backend test: analyze referral → retake → analyze normal → classification is normal.
2. **CR2: no release without results.** `/release` returns 409 unless every captured eye has an AI result. The portal maps a null classification to "not available" instead of `referral_needed`. Both the modal and the result page show the reason.
3. **H6:** add `loginLimiter` to legacy `/api/auth/login`, or remove the route and update the tests that use it.
4. **H1: account linking UI.** Patient Dashboard: a "Link your account" card that calls `POST /me/link-code` and shows the code with a 15-minute countdown. Staff profile: an "Account" panel with linked/unlinked state from `account` in `GET /:id`, a code field → `link-account`, and a reassign-email dialog. Patient My Reports: show the `ACCOUNT_NOT_LINKED` message instead of "Pending" (M12).
5. **H2: staff-assisted consent UI.** Profile "Consent" panel (current state + history from `GET /:id/consents`) and a record dialog with a signature canvas → `POST /:id/consents`. ScreeningNew handles 409 `CONSENT_REQUIRED` with a link to that dialog. Then test with `CONSENT_REQUIRED=true` in dev.
6. **H3: patient list page.** `/patients` with `SearchSortBar` + `Pagination` over `GET /api/patients` (q / status / sort), plus a nav item. This also fixes M9, because staff can find the existing record.
7. **H7: patient consent view.** Settings section showing the notice version and choices, with a research withdraw/grant switch → `POST /me/consents/research`.
8. **H4: patient password recovery.** Pick one: (a) allow SuperAdmin/Admin to reset patient accounts after an ID check, reusing the reset modal, or (b) an emailed reset token reusing the `email_tokens` pattern. Fix the ForgotPassword text either way.
9. **H5:** hide the 2FA and login-alert switches, or label them "Not available yet", until a backend exists.
10. **M1:** a patient email change sets `email_verified=0` and sends verification, or is blocked in favor of the staff reassign flow. Keep `patients.email` in step.
11. **M2:** filter `expires_at > now` and return `userAgent`/`lastSeenAt`; remove the TODO in `patientApi.listSessions`.
12. **M3:** subscribe to `onSyncOutcome` in AppShell (toast/badge for conflicts and failures), stop retrying writes that fail validation, and add `requirePortal` to `/sync`.
13. **M4:** use `date(col,'localtime')` on both sides.
14. **M5:** remove the pairing QR text from the patient sheet, or point it at the portal link-code flow.
15. **M6:** a health worker "My Activity" (`GET /api/audit-logs?mine=1` limited to `actor_id = me`).
16. **M7:** staff "Book appointment" (patient picker + slot) and a reschedule action.
17. **M8:** soft delete also cancels active appointments and deactivates the linked login (or blocks deletion while one is linked).
18. **M10 / M11 / M13:** decide on remarks, separate reviewer and the portal non-clinical banner, then implement.
19. **Low items:** L1 (delete unused `Placeholder.tsx` and the stale dashboard `appointments` field), L2 (allow clearing optional patient fields), L3 (README backup instructions), L4 (drop file paths from screening responses), L5 (age/monthly chart buckets), L9 (reject tokens whose session row is missing), L11 (single `GET /patients/me/reports`), plus the appointment status filter and confirm dialogs, and splitting the >500 kB bundle.

---

## 9. Manual QA checklist

Run these against the dev stack (`npm run dev`, seeded accounts). Expected results describe today's behavior, so items marked ✗ should fail until fixed.

**SuperAdmin**
1. `/login/admin` as SuperAdmin → lands on `/admin`. Create a Health Worker → sign in as them in a private window → `/dashboard`.
2. Users → deactivate that Health Worker → their open window gets signed out on the next request. Reactivate → sign in works.
3. Users → Reset password (force change) → sign in with the temporary password → sent to `/change-password` → set a new one.
4. Delete a never-used account → type DELETE → confirm → it's gone. Try deleting a used account → blocked with a reason.
5. Settings → turn patient sign-up off → `/register/patient` shows sign-up is closed.
6. Consent → publish v2 → patient sign-up shows v2.
7. Sessions → end a session → that browser is signed out.

**Clinic (Health Worker)**
8. `/patients/new` → create a walk-in → profile opens with a Patient ID → edit the phone → reload → the change is kept.
9. ✗ Look for a patient list/search to reopen that patient without the URL (none exists).
10. Start a screening → OD → capture (mock or test image) → analyze → result shown with the "Not a clinical screening" banner → finish.
11. ✗ CR1: new session → capture OD → analyze until the mock returns Referral → retake → analyze until Normal → finish → release → as the patient, the portal label shows Referral while the staff page shows Normal.
12. ✗ CR2: new session → finish without analyzing → Patient Reports → open → Generate report → Upload Result → succeeds.
13. Release a normal screening from ScreeningResult → Download becomes available.
14. DevTools offline → register a patient → "saved on this device" → back online → the patient appears in the DB (check via Reports/Activity Logs). Make a conflicting edit offline while another tab edits online → ✗ no conflict message appears.
15. As a Health Worker, open `/activity-logs` → redirected (no My Activity).

**Admin**
16. Patient profile → Delete (Admin only) → confirm → record gone from Reports. If the patient had a linked account, ✗ that account can still sign in, and its portal shows errors.
17. Profile with an unverified linked email → "Mark verified" (reason) → the patient can sign in.

**Patient**
18. Register (needs SMTP or the outbox) → verify link → sign in → dashboard.
19. Book a slot → staff confirm in `/appointments` → the patient's My Appointments updates without a reload → cancel → staff list updates.
20. ✗ Look for a link-code screen (none). After staff release a screening for this patient (seeded patient excepted), My Reports keeps showing "Pending Results".
21. Seeded (already linked) patient: open a released report → PDF preview → Download works. An unreleased one shows Pending, and calling `/api/screenings/<id>/reports/provider_chart/pdf` directly returns 403.
22. Settings → switch 2FA on → reload → ✗ it's off again (mock).
23. Settings → change email → ✗ no re-verification is asked for.
24. Devices → ✗ old expired sessions are listed. "Sign out other devices" works.
25. ✗ Look for consent preferences / research withdrawal (none).
26. Forgot password → ✗ text says to ask an Admin, but Admins have no reset tool and SuperAdmins can't reset patients.

**Environment-dependent**
27. Set `CONSENT_REQUIRED=true` in `backend/.env`, restart, start a screening for a walk-in → ✗ 409 "Record the patient's consent…" with no UI to record it.

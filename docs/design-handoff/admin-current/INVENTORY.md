# Admin / Health Worker UI — Current-State Inventory

Prepared 2026-10-29 for the operator-portal redesign. **Read-only audit:** no application code, styles or config were changed.
Branch: `feature/patient-portal` (working tree included your uncommitted edits as they stood).

- Screenshots: [`screenshots/`](./screenshots/) — 119 PNGs, named `<route>_<state>_<width>.png`, at 1440px and 390px wide. The full scrolling page is captured, not just the first screen.
- Open questions for you are in [§9](#9-open-questions-unreachable--unused--unclear).

---

## Contents

1. [Where the code lives](#1-where-the-code-lives)
2. [Roles and access control](#2-roles-and-access-control)
3. [Screen inventory by role](#3-screen-inventory-by-role)
4. [Navigation map](#4-navigation-map)
5. [Shared components](#5-shared-components)
6. [Current styling approach](#6-current-styling-approach)
7. [Inconsistencies and UX problems](#7-inconsistencies-and-ux-problems)
8. [Conflicts with the Patient portal tokens](#8-conflicts-with-the-patient-portal-tokens)
9. [Open questions](#9-open-questions-unreachable--unused--unclear)
10. [How the screenshots were made](#10-how-the-screenshots-were-made)
11. [Screenshot index](#11-screenshot-index)

---

## 1. Where the code lives

Operator screens use a flat layout, not a separate folder (the Patient portal lives in `pages/patient/` and `components/patient/`).

| Area | Location |
|---|---|
| Routes and guards | `frontend/src/App.tsx` (`RequireAuth`, `ShellPage`) |
| App shell (sidebar, top bar, right rail) | `frontend/src/components/AppShell.tsx` |
| Operator pages | `frontend/src/pages/*.tsx` (everything except `pages/patient/`) |
| Shared operator components | `frontend/src/components/*.tsx` (everything except `components/patient/`) |
| Auth / session state | `frontend/src/stores/auth.ts` (roles, portals, login/logout, `/api/auth/me`) |
| Connectivity / meta | `frontend/src/stores/connectivity.ts`, `stores/meta.ts` (`/api/meta` → hardware modes) |
| API client | `frontend/src/lib/api.ts` (fetch wrapper; any 401 → session expired) |
| Types | `frontend/src/lib/types.ts` |
| Offline queue / cache | `frontend/src/lib/offline/{store,sync,crypto}.ts` |
| Live updates | `frontend/src/lib/socket.ts` (Socket.IO, screening events) |
| Styles | `frontend/tailwind.config.js`, `frontend/src/styles/index.css` (+ `patient-tokens.css`, patient-only) |
| Assets | `frontend/src/assets/` (`eye-square.webp`, `hero-eye.jpg` — landing only), `components/Logo.tsx` |
| Backend role checks | `backend/src/routes/*.ts`, `backend/src/middleware/auth.ts` (`requireRole`, `requirePortal`) |

**Operator page files:** `Dashboard.tsx` (+ embedded `CameraCard.tsx`), `Reports.tsx`, `Appointments.tsx`, `ActivityLogs.tsx`, `Settings.tsx`, `Users.tsx`, `PatientNew.tsx` / `PatientProfile.tsx` (both use `PatientForm.tsx`), `ScreeningNew.tsx`, `ScreeningSession.tsx` (renders `ScreeningResult.tsx` once finished). `Placeholder.tsx` is unused.

**Shared auth pages** (all portals, not redesigned here but captured): `Login.tsx` (`/login/:role`), `Register.tsx` (`/register/:role`), `ForgotPassword.tsx`, `VerifyEmail.tsx`, `Landing.tsx`.

---

## 2. Roles and access control

### 2.1 How access is enforced

There are three layers, and they don't always agree (see §7.1):

1. **Route guard — `RequireAuth` (App.tsx).** Wraps every operator route. It only checks "signed in" and "not a patient":
   - loading → full-screen spinner
   - signed out → `/login` (or `/login?expired=1` after a 401)
   - `role === 'patient'` → `/patient`
   - **No per-role route guards.** SuperAdmin, Admin and Health Worker can all load every operator URL.
2. **Sidebar visibility (AppShell `NAV_ITEMS`).** Only `Users` is role-filtered (`superadmin`). Every other item shows for all three operator roles.
3. **In-page role checks** (hide buttons or show a message) plus **backend role checks** (the real enforcement):

| Capability | Frontend check | Backend check |
|---|---|---|
| Dashboard stats | — | operator portal (`admin`/`healthworker`) |
| Patient Reports list (`GET /api/screenings`) | — | operator portal |
| Appointments list (`GET /api/appointments`) | — | **endpoint does not exist (404)** |
| Activity Logs (`GET /api/audit-logs`, CSV export) | — (nav shows to all) | **superadmin, admin** |
| Users list / create / approve / reject / patch | nav only (superadmin) | **superadmin** |
| Create / edit patient | `CAN_WRITE` = SA, Admin, HW | SA, Admin, HW |
| Verify & issue Patient ID | `CAN_VERIFY` = SA, Admin | SA, Admin |
| Mark email verified (override) | `CAN_VERIFY` = SA, Admin | SA, Admin + **admin portal only** |
| Delete (soft) patient | `CAN_DELETE` = SA, Admin | SA, Admin |
| Start / run / finish / cancel screening | `CAN_SCREEN` / `CAN_OPERATE` = SA, Admin, HW | SA, Admin, HW |
| Camera, LED (GPIO), print queue | `CAMERA_ROLES` = SA, Admin, HW | SA, Admin, HW |
| Generate / regenerate / print reports | — | SA, Admin, HW |
| Settings (own profile, password, sessions) | — | any signed-in user |

**Portals:** SuperAdmin and Admin sign in at `/login/admin`; Health Workers at `/login/healthworker`. All land on `/dashboard`. The server binds each session to its portal.

### 2.2 Screens per role

| Screen | SuperAdmin | Admin | Health Worker |
|---|:-:|:-:|:-:|
| Dashboard `/dashboard` | ✅ | ✅ | ✅ |
| Patient Reports `/reports` | ✅ | ✅ | ✅ |
| Appointments `/appointments` | ✅ (always empty) | ✅ (always empty) | ✅ (always empty) |
| Activity Logs `/activity-logs` | ✅ | ✅ | ⚠️ in nav, but shows "You do not have permission" |
| Settings `/settings` | ✅ | ✅ | ✅ |
| Users `/users` | ✅ | ⛔ not in nav; URL loads and shows a permission error | ⛔ same |
| New Patient `/patients/new` | ✅ | ✅ | ✅ |
| Patient Record `/patients/:id` | ✅ all actions | ✅ all actions | ✅ no Verify / Email override / Delete |
| Start Screening `/screenings/new?patientId=` | ✅ | ✅ | ✅ |
| Screening Session wizard `/screenings/:id` | ✅ | ✅ | ✅ |
| Screening Results `/screenings/:id` (finished) | ✅ | ✅ | ✅ |
| **Working screens** | **11** | **10** | **9** (+1 broken) |

---

## 3. Screen inventory by role

The screens are mostly shared, so each one is documented once below and tagged with its roles. Grouping:

- **All operator roles (SA, Admin, HW):** 3.1 Dashboard · 3.2 Patient Reports · 3.3 Appointments · 3.5 Settings · 3.7 New Patient · 3.8 Patient Record · 3.9 Start Screening · 3.10 Screening Session · 3.11 Screening Results
- **Admin + SuperAdmin:** 3.4 Activity Logs; on 3.8, the Verify / Email override / Delete actions
- **SuperAdmin only:** 3.6 Users
- **Shell (every screen):** 3.0 App shell

Every route is wrapped in `RequireAuth` + `AppShell`.

---

### 3.0 App shell (every operator screen)

| | |
|---|---|
| **File** | `components/AppShell.tsx` |
| **Purpose** | Persistent chrome: navigation, page title, notifications, help, signed-in user, walk-in shortcut |
| **UI parts** | Left sidebar (224px; at <768px a drawer opened by ☰) with logo, nav, user card + logout · Top bar (70px, blurred white) with breadcrumb "Dashboard › {title}", notifications bell, help button (hidden <640px) · Offline banner (rose) · PWA "new version" banner · **Right rail** (≥1280px only) with user profile, an "Appointments" placeholder ("the screening queue arrives in Phase 2/3"), **Add Walk-in** → `/patients/new`, **View Schedule** → `/appointments` |
| **Components** | `Logo`, `NotificationsMenu`, `HelpMenu`, `icons` |
| **Data** | `useAuth` (user, role, logout), `useConnectivity` (online), `peeksee:update-ready` window event |
| **Actions** | Nav links · Logout (calls `/api/auth/logout`, wipes offline cache, → `/login`) · Open/close drawer · Reload for PWA update · Add Walk-in · View Schedule |
| **States** | Offline banner; update-ready banner; while `/me` loads → full-screen spinner (from the guard) |
| **Rules to keep** | Logout must wipe the offline cache even if the request fails · Users nav item only for `superadmin` · Title map: `/patients/*` → "Patient Record", `/screenings/*` → "Screening Session" |
| **Screenshots** | `dashboard_nav-drawer-open*_390`, `dashboard_offline-banner_*`, `dashboard_notifications-open*`, `dashboard_help-open_1440` |

**Notifications bell** (`NotificationsMenu.tsx`) — work queues, not a notification store:
- SuperAdmin: pending access requests (`GET /api/users?status=pending`) → `/users?status=pending`
- SuperAdmin/Admin: patients awaiting verification (`GET /api/patients?status=pending&pageSize=5`) → `/patients/:id`
- Everyone: in-progress screenings (from `/api/dashboard/stats` `recentScreenings`) → `/screenings/:id`
- States: loading skeleton, error + Retry, empty "You're all caught up". Badge count = sum of group totals (99+ cap). Refreshes on every route change.

**Help** (`HelpMenu.tsx`) — static, role-filtered help sections, "Got it" closes. Hidden on phones.

---

### 3.1 Dashboard — `/dashboard`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker (same content for all) |
| **File** | `pages/Dashboard.tsx` (+ `pages/CameraCard.tsx`) |
| **Purpose** | At-a-glance clinic activity: totals, trends, recent screenings, screening calendar, live camera |
| **UI parts** | 3 stat cards (Total Patients, Active Sessions, Completed Screenings, each with a 7-day trend chip) · line chart "Patients by Age" with a Monthly / Age-group menu (male vs female series) · "Session History" card with 2 progress rings (ongoing, completed today) · "Recent Screenings" table (ID, patient, time, status pill) · month calendar showing screening days · **Camera Preview** card (live MJPEG, status pill, Capture button, last capture) |
| **Components** | Screen-specific: `StatCard`, `TrendChip`, `TrendChart` (hand-written SVG), `ModeMenu`, `Ring`, `ScreeningsTable`, `CalendarCard`, `CameraCard`. No shared components. |
| **Data / APIs** | `GET /api/dashboard/stats` (totals, trends, monthly, ageDistribution, recentScreenings, screeningDays, completedToday, screeningsToday) · CameraCard: `GET /api/camera/status` (polled every 5s), `GET /api/camera/preview` (stream), `POST /api/camera/capture`, `GET /api/camera/captures/:file` |
| **Actions** | Switch chart mode · Previous/next calendar month · Click patient in the table → `/screenings/:id` · "See more" → `/reports` · "View detailed logs" / "…" → `/activity-logs` · Camera **Capture** (single shot, not tied to a patient) |
| **States** | Loading: values show "—" (no skeleton) · Error: rose alert above the cards, cards stay "—" · Empty: chart "No patient registrations in the last 12 months", table "No screenings recorded yet.", calendar "No screenings in {Mon YYYY}" · Camera: Checking… / Ready / Unavailable / Disconnected / Error, Capture disabled unless ready · Permission: n/a |
| **Rules to keep** | SQLite UTC timestamps parsed as UTC (`parseDbDate`) · Trend % = (current−previous)/previous, "New" when previous = 0 · Ring % capped at 100 · Status → pill mapping (`captured`/`analyzed` → "Pending", `pending_review` → "Review") · CameraCard only for `CAMERA_ROLES` · Capture double-submit guard |
| **Screenshots** | `dashboard_{superadmin,admin,healthworker}_*`, `dashboard_chart-age-group_1440`, `dashboard_loading_*`, `dashboard_error_*`, `dashboard_offline-banner_*` |

---

### 3.2 Patient Reports — `/reports`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker |
| **File** | `pages/Reports.tsx` |
| **Purpose** | Paginated list of every non-cancelled screening, as "Completed" or "Pending Review" reports |
| **UI parts** | Search field (⌘K / Ctrl K) + "Sort Filter" popover (A-Z, ID, Date) · status pills with counts (All, Completed, Pending Review) · 6-column table (Patient ID, Name + avatar, Date, Time window, Status, Action icon) · pagination (8 per page, ellipses) |
| **Components** | Shared: `SearchSortBar`, `StatusBadge`. Exports `AVATAR_TINTS`, `parseDbDate`, `initialsOf`, `pageItems`, which `Appointments.tsx` imports. |
| **Data / APIs** | `GET /api/screenings?page&pageSize=8&sort&q&status` → `{screenings, total, page, pageSize, counts{all,completed,pending}}` |
| **Actions** | Search (250ms debounce, resets to page 1) · Sort · Filter status · Paginate · Row action: eye icon (completed) "View Patient Report" or pencil (pending) "Process Review" → both go to `/screenings/:id` |
| **States** | Loading: "Loading patient reports…" row (first load only) · Empty: "No patient reports found" + hint (differs if filtered) · Error: rose alert · Permission: n/a |
| **Rules to keep** | Server-side search/sort/filter/pagination · Time window shows end time only once completed · Any change to filter/search/sort resets to page 1 |
| **Screenshots** | `reports_default_*`, `reports_healthworker_1440`, `reports_sort-open_*`, `reports_pending-filter_*`, `reports_empty-search_*`, `reports_loading_*`, `reports_error_*` |

---

### 3.3 Appointments — `/appointments`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker |
| **File** | `pages/Appointments.tsx` |
| **Purpose** | Planned: schedule of booked and walk-in appointments. **Today: always empty** — the backend has no `/api/appointments` route (404). |
| **UI parts** | `SearchSortBar` (A-Z, ID, Date "Upcoming") · "Appointments" heading · 5-column table (Patient ID, Name, Date, Time, Action) · pagination (8 per page) |
| **Components** | Shared: `SearchSortBar`; helpers imported from `Reports.tsx` |
| **Data / APIs** | `GET /api/appointments?page&pageSize&sort&q` (404 → treated as "unavailable") |
| **Actions** | Search, sort, paginate · Row: pencil "Edit note" → `/patients/:patientId` (label doesn't match what it does) · calendar "Reschedule" button is **permanently disabled** |
| **States** | Loading text · Empty: "No appointments found" + "Appointment booking is not enabled on this unit yet." (404) / "Adjust the search…" / "Booked and walk-in appointments appear here." · Error: rose alert (non-404) |
| **Rules to keep** | 404 is not an error; it means "feature not deployed" |
| **Screenshots** | `appointments_unavailable_*`, `appointments_loading_*` |

---

### 3.4 Activity Logs — `/activity-logs`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin. (Shown to Health Worker in the nav, but the API returns 403.) |
| **File** | `pages/ActivityLogs.tsx` |
| **Purpose** | Read-only, append-only audit trail with search, sort, time range and CSV export |
| **UI parts** | Search (⌘K) · funnel "Sort & Filter By" popover (A–Z, Patient ID, Date & Time) · Timeline segmented control (Today, Past 7 Days, This Month) · Export CSV link · table (Time/Date, Action with coloured dot, Patient/actor + avatar, Details, Status pill: Success / Completed / Cancelled / Failed) · pagination (15 per page, 5-number window) |
| **Components** | Screen-specific. Re-implements the search field and popover instead of using `SearchSortBar` (imports only `IS_MAC`). |
| **Data / APIs** | `GET /api/audit-logs?page&pageSize=15&sort&range&q` · `GET /api/audit-logs/export.csv?range&q` (plain link) |
| **Actions** | Search, sort, change range, paginate, export CSV |
| **States** | Loading: text on first load, table fades to 60% when reloading · Empty: "No activity in this period." / "No activity matches your search." · Error: rose alert · **Permission denied: the generic error alert ("You do not have permission to perform this action") above an empty table and pagination** |
| **Rules to keep** | Read-only, no edit/delete anywhere · Status comes from the action name (`*_failed`/`*_denied` → Failed, `*cancelled` → Cancelled, `*.completed` → Completed, otherwise Success) · Plain-language summaries for patient/screening actions; internal IDs (`patientId`, `reportId`, `printJobId`) hidden from Details · Export uses the current range + search · Defaults to **Today** |
| **Screenshots** | `activity-logs_default_*` (This Month), `activity-logs_today_1440`, `activity-logs_filter-open_*`, `activity-logs_empty-search_*`, `activity-logs_forbidden-healthworker_*` |

---

### 3.5 Settings — `/settings`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker (own account) |
| **File** | `pages/Settings.tsx` |
| **Purpose** | Edit own profile and password; see and sign out other sessions |
| **UI parts** | Header card with tabs (Account & Profile · Session / Device) · **Profile** card (initials avatar, decorative Delete/Update picture buttons, Name/Email/Phone fields, Save Changes in the card header) · **Security** card (2FA and Log-In Alert switches — **decorative, always "on", disabled**) · **Password** card (Old, New, Save Password) · **Sessions** tab: device list ("PeekSee session {id}", signed-in time, "This Device" tag), "Sign out other devices" |
| **Components** | Screen-specific `Field` (uppercase label + grey input). **Not** the shared `form.tsx` `Field`. |
| **Data / APIs** | `PATCH /api/settings/profile` · `PATCH /api/settings/password` · `GET /api/settings/sessions` · `POST /api/settings/sessions/revoke` |
| **Actions** | Save profile (updates the auth store user) · Save password (disabled until old is filled and new ≥ 8 chars; signs out other devices) · Switch tab · Sign out other devices (disabled if there are none) |
| **States** | Saving… labels · Success banners ("Profile updated.", "Password updated.", "Other devices signed out.") · Error banners · Sessions: "Loading devices…", "No active sessions." |
| **Rules to keep** | New password min 8 chars · Password change revokes other sessions · Avatar upload intentionally unsupported (no uploads on the Pi) · 2FA / alerts intentionally non-functional (offline unit) |
| **Screenshots** | `settings_profile_*`, `settings_sessions_*`, `settings_password-error_1440` |

---

### 3.6 Users — `/users`

| | |
|---|---|
| **Roles** | **SuperAdmin only.** Admin and HW can open the URL and get a permission error. |
| **File** | `pages/Users.tsx` |
| **Purpose** | Approve or reject operator access requests; create Admin / Health Worker accounts |
| **UI parts** | Header (title, subtitle, search, **Create Account**) · role pills (All, Admins, Healthworkers, Patients) · status pills (Any, Pending, Active, Disabled) · table (User avatar+name+email, Role, Status badge, Last Login, Action) · **Create Account modal** (Role select Admin/Healthworker, Full Name, Email, Temporary Password) |
| **Components** | Shared: `StatusBadge`. Modal is hand-written inline. |
| **Data / APIs** | `GET /api/users?role&status&q` · `POST /api/users` · `POST /api/users/:id/approve` · `POST /api/users/:id/reject` |
| **Actions** | Search (250ms debounce) · Filter by role and status · **Approve** (pending → active) · **Reject** (pending → disabled, row kept) · Create account (active immediately, audit-logged) · `?status=pending` deep link from the bell preselects the filter |
| **States** | Loading: "Loading users…" row (first load only) · **Empty: none — the table body is blank** · Error: rose alert (also used for permission denied) · Modal: Creating…, server validation error in an alert |
| **Rules to keep** | Only `pending` accounts can be approved or rejected (server returns 409 otherwise) · Reject keeps the row (audit trail) · Created accounts skip approval · Duplicate email → 409 · Active/disabled rows show text only ("Active account" / "Blocked"), **no actions** |
| **Not exposed in UI** | `PATCH /api/users/:id` (edit name/phone/**status**, i.e. disable/re-enable) exists on the backend but has no UI. No pagination (backend paginates; the UI ignores `total`). Create form omits `phone` and `facilityCode`, which the API accepts. |
| **Screenshots** | `users_default_*`, `users_pending-filter_*`, `users_create-modal_*`, `users_create-error_*`, `users_empty-search_*`, `users_loading_*`, `users_forbidden-admin_*`, `users_forbidden-healthworker_*` |

---

### 3.7 New Patient (walk-in) — `/patients/new`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker |
| **Files** | `pages/PatientNew.tsx` + `pages/PatientForm.tsx` |
| **Purpose** | Register a walk-in patient. Works offline (queued, encrypted). |
| **Entry points** | Right-rail **Add Walk-in** (≥1280px only). **No other link anywhere** (see §7). |
| **UI parts** | Card "New Patient" with subtitle "Patient records are pending until an Administrator issues the Patient ID" · Full Name, Date of Birth (date picker) + Gender select, Phone, Email, Address · Create Patient + Cancel · Offline success card ("Registration saved on this device") |
| **Components** | Shared: `form.tsx` (`Field`, `SelectField`, `SubmitButton` — floating-label pill inputs from the auth pages) |
| **Data / APIs** | `POST /api/patients` · offline: `queueWrite({op:'patient_create'})` + `syncNow()` |
| **Actions** | Create → `/patients/:newId` · Cancel → `/appointments` · Offline → queued, success card |
| **States** | Client validation (inline, per field) · Server error alert · Submitting spinner · Offline-saved card · Permission: non-operator → "Patients self-register from the Patient Portal." (unreachable in practice: the guard already sends patients away) |
| **Rules to keep** | Validation: name ≥ 2 chars; DOB `YYYY-MM-DD`; gender required; email format if given · All fields show a red `*`, including optional Phone/Email/Address · Offline (or network failure while offline) → queue with `clientUuid` idempotency key · New patients start **pending** with no Patient ID |
| **Screenshots** | `patients-new_form_*`, `patients-new_validation_*` |

---

### 3.8 Patient Record — `/patients/:id`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin (all actions), Health Worker (no Verify / Email override / Delete) |
| **File** | `pages/PatientProfile.tsx` (+ `PatientForm.tsx` in edit mode) |
| **Purpose** | One patient: identity, contact info, session history, verification and screening entry point |
| **Entry points** | Notifications bell (pending patients) · Appointments row (no data today) · Screening header "Back to patient" · Cancel on the screening screens · after creating a patient. **There is no patient directory or search page.** |
| **UI parts** | Header: initials avatar, name + gender glyph, Patient ID (or "Not issued yet"), status badge, email-verified chip, action buttons · Left: Patient Information grid, Session History list (code, date, eye, status, "View Details →") · Right: placeholder "Report preview arrives in Phase 2 (reports)" · Banners: offline-cached record, pending offline edit (`SyncBadge`) · 3 modals: **Verify Identity & Issue Patient ID**, **Mark Email as Verified** (reason textarea), **Delete patient record?** |
| **Components** | Shared: `StatusBadge`, `SyncBadge`, `PatientForm` → `form.tsx` |
| **Data / APIs** | `GET /api/patients/:id` (patient, screenings, emailVerification) · `PATCH /api/patients/:id` · `POST /api/patients/:id/verify` · `POST /api/patients/:id/verify-email {reason}` · `DELETE /api/patients/:id` (raw `fetch`) · offline: `cachePatient`, `cachedPatient`, `pendingWritesFor`, `queueWrite({op:'patient_update'})` |
| **Actions** | **Start Screening** → `/screenings/new?patientId=` (operators) · **Verify & Issue Patient ID** (SA/Admin, only when no code) · **Mark Email Verified** (SA/Admin, only when a linked account's email is unverified; reason ≥ 5 chars) · **Edit** (operators; swaps the card for `PatientForm`; offline → queued) · **Delete** (SA/Admin; soft delete → `/appointments`) · Session row → `/screenings/:id` |
| **States** | Loading text · Error / not found: card with message + "Back to appointments" · Offline: cached record banner · Pending sync banner · Empty history: "No screening sessions yet." · Modal busy labels (Issuing…, Confirming…, Deleting…) · Inline reason error |
| **Rules to keep** | Verify issues the next sequential `P###` and activates the account (audit-logged) · Email override is separate from identity verification, needs a reason, admin portal only, audit-logged · Delete is **soft** (history kept) · Offline edits are last-write-wins on sync · A `role === 'patient'` branch hides results until a Patient ID is issued — dead code here because the guard redirects patients |
| **Screenshots** | `patients-id_verified-admin_*`, `patients-id_verified-healthworker_*`, `patients-id_pending-admin_*`, `patients-id_verify-modal_*`, `patients-id_email-unverified_1440`, `patients-id_email-override-modal_*` (shows the reason validation error), `patients-id_delete-modal_*`, `patients-id_edit_*`, `patients-id_not-found_*`, `patients-id_loading_1440` |

---

### 3.9 Start Screening — `/screenings/new?patientId={id}`

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker |
| **File** | `pages/ScreeningNew.tsx` |
| **Purpose** | Confirm the patient and choose the eye, then create the screening session |
| **UI parts** | Single elevated card (`shadow-2xl`, styled as a modal but not one): patient header + "Screening Session" chip · Patient Information grid · **Choose Eye** (3 tiles: "Scan Left Eye" = `od`, "Scan Right Eye" = `os`, "Unspecified") · Cancel / Start Session |
| **Data / APIs** | `GET /api/patients/:id` · `POST /api/screenings {patientId, laterality}` |
| **Actions** | Pick eye · Start Session → `/screenings/:newId` · Cancel → `/patients/:id` |
| **States** | Loading text · No/invalid `patientId` → "No patient selected" card · Load error card · Start error alert · "Starting…" · Permission: non-operator message (unreachable) |
| **Rules to keep** | Laterality enum `od` / `os` / `unspecified` (unspecified → wizard opens on the Confirm step) · Patient ID shows "Pending verification" when there is no code |
| **Screenshots** | `screenings-new_default_*`, `screenings-new_no-patient_1440` |

---

### 3.10 Screening Session wizard — `/screenings/:id` (session not finished)

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker (LED panel only for operator roles) |
| **File** | `pages/ScreeningSession.tsx` |
| **Purpose** | Guided capture flow in one screen: Confirm → Preparation → Alignment (IR) → Capture (triple shot) → Processing → per-eye Result |
| **UI parts** | Header: patient, codes, eye, status badge, **elapsed timer vs 02:30** (amber "Over target") · step rail (5 pills; done = green ✓) · **Confirm** (eye tiles "Live"/"Ready") · **Preparation** (4 numbered checklist items) · **Alignment / Capture / Processing**: circular camera viewport (live preview or spinner + stage text), capture thumbnails, capture progress bar, step buttons, sequence note; side panels **Illumination (LED)** (Off / IR Alignment / White Capture, availability pill) and **Session** (stage, capture counts, **raw JSON "Stage timings"**, Cancel Session / Finish Session) · **Result** step: `EyeResultCard` (classification badge, fundus / processed / Grad-CAM images, confidence, model, timings, recommendation, "not a diagnosis" disclaimer) + Retake this eye / Screen <other eye> / Finish Screening · eye tabs (both eyes of the session with status) · **End-session confirm modal** (Finish / Cancel) |
| **Components** | `StatusBadge`; screen-specific `EyeResultCard` (also used by Results) |
| **Data / APIs** | `GET /api/screenings/:id` · `GET /api/gpio/status` · `POST /api/gpio/mode {mode}` · `POST /api/screenings/:id/capture {eye}` · `POST /api/screenings/:id/analyze {eye}` · `POST /api/screenings/:id/{finish,cancel}` · `POST /api/screenings` (other eye) · `GET /api/camera/preview`, `/api/camera/captures/:file` · Socket.IO: `screening:capture`, `screening:processing`, `screening:result`, `screening:failed`, `screening:stale`, `patient:updated` |
| **Actions** | Confirm patient/eye · Continue to alignment (sets LED to IR) · Confirm alignment · **Capture / Retake** (triple shot) · **Proceed to analysis** (needs captures for this eye) · Back to capture / Retry analysis · Manual LED mode · **Cancel Session** / **Finish Session** (confirm modal; both turn LED off) · Retake this eye · **Screen <other eye>** (switches to the other eye in the SAME screening — audit B1) · Finish Screening |
| **States** | Loading text · Load error card · Busy states disable all buttons · Capture progress (socket) · Processing stage (socket) · `screening:failed` → error alert + back to Capture · `screening:stale` → redirect to the patient · LED "Unavailable" disables LED buttons · Over-time warning (warn only) · Action error alert |
| **Rules to keep** | Step is worked out from server state on load (latest AI result for this eye → Result; no images → Preparation/Confirm) · 150s budget is warn-only · Proceed to analysis needs a capture group for the current eye · Finish → status completed (then Results page); Cancel → status cancelled → patient page · Live events de-duplicated by eventId · LED turned off when the session ends |
| **Screenshots** | `screenings-id_confirm-step_*`, `screenings-id_preparation-step_*`, `screenings-id_alignment-step_*`, `screenings-id_capture-step_*`, `screenings-id_cancel-confirm-modal_*`, `screenings-id_wizard-result-step_*` |

---

### 3.11 Screening Results — `/screenings/:id` (completed / cancelled / pending_review)

| | |
|---|---|
| **Roles** | SuperAdmin, Admin, Health Worker |
| **File** | `pages/ScreeningResult.tsx` (rendered by `ScreeningSession` when `finished`) |
| **Purpose** | Final per-eye results, overall recommendation, workflow timing, reports (generate / preview / download / print), print queue |
| **UI parts** | Header ("Screening Result — {name}", codes, date, status, Back to patient) · one `EyeResultCard` per screened eye · **Overall screening recommendation** (worst eye wins) + disclaimer · **Workflow timing** (7 stage rows in ms + total vs 02:30, mock-mode note) · **Printer** (availability, global job list) · **Reports**: Provider Medical Chart and Patient Information Sheet cards (reference, version, generated time, last print; Preview / Download / Regenerate / Print or Generate PDF) · in-page "document preview" of the chart (LEFT EYE / RIGHT EYE table) |
| **Data / APIs** | `GET /api/screenings/:id/timings` · `GET /api/screenings/:id/reports` · `GET /api/print/queue` · `POST …/reports/:type/{generate,regenerate,print}` · `GET …/reports/:type/pdf[?download=1]` |
| **Actions** | Generate PDF · Regenerate (new version) · Preview (new tab) · Download · Print (mock or CUPS) · Back to patient |
| **States** | No AI results: "No AI results recorded for this screening." (e.g. cancelled) · Reports "Not generated yet." · Printer "Checking…" / Ready / Unavailable, "No print jobs yet in this session." · Busy labels · Action error alert · "Simulated" model badge in mock mode |
| **Rules to keep** | Overall recommendation = worst of normal < inconclusive < referral · Recommendation wording per classification (referral = ophthalmologist within two weeks) · "Not a diagnosis" disclaimer must stay · Two report types, versioned · Over-150s total turns amber |
| **Screenshots** | `screenings-id_results-page_*` (reports generated and printed), `screenings-id_results-no-reports_1440`, `screenings-id_cancelled_1440`, `screenings-id_not-found_1440` |

---

### 3.12 Operator entry points (shared auth pages — captured for context only)

| Route | Purpose | Screenshot |
|---|---|---|
| `/login/admin` | SuperAdmin / Admin sign-in | `login-admin_default_*`, `login-admin_session-expired_*` |
| `/login/healthworker` | Health Worker sign-in | `login-healthworker_default_*` |
| `/register/admin` | Admin access request (pending until SuperAdmin approves) | `register-admin_default_*` |
| `/register/healthworker` | Health Worker access request (facility select) | `register-healthworker_default_*` |

---

## 4. Navigation map

```
                          /login/admin ─────┐            /login/healthworker
                          (SA, Admin)       │            (HW)
                                            ▼                 │
 ┌──────────────── Sidebar (all screens) ── /dashboard ◄──────┘
 │  Dashboard · Patient Reports · Appointments · Activity Logs · Settings · Users(SA)
 │  Breadcrumb "Dashboard ›" on every page → /dashboard
 │  Right rail (≥1280px): Add Walk-in → /patients/new · View Schedule → /appointments
 │  Bell: access requests → /users?status=pending
 │        pending patients → /patients/:id
 │        sessions in progress → /screenings/:id
 │
 ├─ /dashboard
 │    ├─ Recent Screenings row ────────────► /screenings/:id
 │    ├─ "See more" ───────────────────────► /reports
 │    └─ "View detailed logs" / "…" ───────► /activity-logs   (HW: permission error)
 │
 ├─ /reports ── row eye / pencil icon ─────► /screenings/:id
 │
 ├─ /appointments ── row pencil ───────────► /patients/:id   (no rows exist today)
 │
 ├─ /patients/new ── Create ───────────────► /patients/:id
 │                └─ Cancel ───────────────► /appointments
 │
 ├─ /patients/:id
 │    ├─ Start Screening ──────────────────► /screenings/new?patientId=:id
 │    ├─ Session History row ──────────────► /screenings/:sid
 │    ├─ Delete (confirmed) ───────────────► /appointments
 │    └─ Not found → "Back to appointments" ► /appointments
 │
 ├─ /screenings/new ── Start Session ──────► /screenings/:newId
 │                  └─ Cancel ─────────────► /patients/:id
 │
 ├─ /screenings/:id  (wizard)
 │    ├─ Cancel (confirm step) ────────────► /patients/:id
 │    ├─ Cancel Session (confirmed) ───────► /patients/:id
 │    ├─ Screen other eye / eye tab ───────► same URL, other eye (same screening)
 │    ├─ Finish ───────────────────────────► same URL, Results view
 │    └─ socket "stale" ───────────────────► /patients/:id
 │
 ├─ /screenings/:id  (results) ── Back to patient ► /patients/:id
 │
 ├─ /settings (tabs: profile | sessions)
 └─ /users (SA)  — Admin/HW can type the URL and get a permission error
```

**Dead ends and gaps**
- **No patient list.** A patient record can only be reached through the bell (pending patients only), a report row → screening → "Back to patient", or the Appointments table (always empty). A verified patient with no screenings **can't be found at all** from the UI.
- "Back to appointments" is the fallback on every error and cancel screen, but Appointments is always empty.
- Add Walk-in only exists in the right rail, which is hidden below 1280px. **On tablets and phones there is no way to register a walk-in.**
- Breadcrumb is always "Dashboard › {page}", including "Dashboard › Dashboard". There is no parent level (e.g. Patient Record › Screening).

---

## 5. Shared components

| Component | File | Used by | Notes |
|---|---|---|---|
| `AppShell` | `components/AppShell.tsx` | every operator route (via `ShellPage`) | Sidebar, top bar, right rail, offline/update banners |
| `Logo` | `components/Logo.tsx` | AppShell, auth pages, landing | Wordmark image |
| `NotificationsMenu` | `components/NotificationsMenu.tsx` | AppShell; **also the Patient portal header** (with style overrides) | Derived work queues |
| `HelpMenu` | `components/HelpMenu.tsx` | AppShell; **also the Patient portal header** | Role-filtered static help |
| `HeaderPopover` (`useHeaderPopover`, `HeaderPanel`, `headerIconButtonClass`) | `components/HeaderPopover.tsx` | NotificationsMenu, HelpMenu | Outside-click/Escape/route-change close, focus return |
| `icons` | `components/icons.tsx` | AppShell, HeaderPopover, menus | Nav + utility icons. Pages mostly inline their own SVG paths instead. |
| `StatusBadge` | `components/Badges.tsx` | Users, Reports, PatientProfile, ScreeningSession, ScreeningResult | 9px text pill; unknown status falls back to "pending" styling |
| `SyncBadge` | `components/Badges.tsx` | PatientProfile | Local / Synced / Pending |
| `CountPill`, `ConflictChip` | `components/Badges.tsx` | **unused** | |
| `SearchSortBar` (+ `IS_MAC`) | `components/SearchSortBar.tsx` | Reports, Appointments (ActivityLogs imports only `IS_MAC`) | Label hard-coded "Search patients by name, ID, or date" |
| `Field`, `SelectField`, `SubmitButton`, `PasswordField` | `components/form.tsx` | PatientForm (operator); Login, Register, ForgotPassword (auth) | Floating-label pill inputs |
| `AuthChrome`, `SiteHeader` | `components/` | auth pages, landing | Not used inside the operator shell |
| `PatientForm` | `pages/PatientForm.tsx` | PatientNew, PatientProfile (edit) | Lives in `pages/` but is a component |
| `EyeResultCard`, `fmtMs` | exported from `pages/ScreeningSession.tsx` | ScreeningSession, ScreeningResult | Lives in a page file |
| `AVATAR_TINTS`, `parseDbDate`, `initialsOf`, `pageItems` | exported from `pages/Reports.tsx` | Reports, Appointments | Utilities living in a page file |
| `CameraCard` | `pages/CameraCard.tsx` | Dashboard | Phase-1 stand-in, labelled as such in the UI |

**Written more than once (candidates for shared components in the redesign)**

| Pattern | Copies |
|---|---|
| Initials function | AppShell, Dashboard, Reports (exported), ActivityLogs, Users, Settings, PatientProfile, ScreeningNew, ScreeningSession, ScreeningResult — 10 copies |
| UTC date parse | Dashboard, Reports, ActivityLogs, Settings (+ inline `+ 'Z'` in ScreeningSession/Result) |
| Avatar tint palettes | Dashboard (6), Reports (8), ActivityLogs (4, different colours) |
| Status pill maps | `Badges.STYLES`, Dashboard `STATUS_PILL`, ActivityLogs `STATUS_STYLES`, Results print-job pills, LED/camera/printer availability pills |
| Modal (overlay + card + close) | Users, PatientProfile ×3, ScreeningSession — all inline, none trap focus or close on Escape |
| Pagination | Reports, Appointments (same logic, different sizes), ActivityLogs (different logic and styling) |
| Error / success alert | ~25 inline copies of the same rose/emerald `<p role="alert">` |
| Text input | `form.tsx` pill (floating label) vs Settings `Field` (uppercase label, grey) vs Users modal inputs (rectangular) vs search inputs |

---

## 6. Current styling approach

- **Tailwind CSS 3** utility classes inline in JSX. No CSS modules or component library; very little custom CSS.
- **Source of truth:** the "Stitch" mock-ups (`docs/stitch/`, `docs/stitch-inventory.md`). Comments throughout reference Stitch screens.
- **Theme extensions** (`tailwind.config.js`):
  - `primary` `#185699` / hover `#154C84` / dark `#0e437c` — **but most code hard-codes `bg-[#185699]`, `hover:bg-[#154c84]`, `text-[#185699]` instead of the token** (ActivityLogs is the main page using `bg-primary`).
  - `brand-50…700` (sky-like blues), `canvas` `#EDF3F9` (app background), `surface.*` (barely used).
  - **Global slate override** for contrast: `slate-300 #9fb0c4`, `slate-400 #5f6f87`, `slate-500 #56657d`. 400 and 500 are now almost the same colour, so "muted" vs "secondary" text can't be told apart. It also affects every other page that uses `slate-*`.
  - Shadows: `soft-card` (the standard card), `soft-hover`, `soft-popover`, `soft-clay`, `inset-tactile`, `tactile-card`. Pages also use stock `shadow-sm`, `shadow-xs` (**not a stock Tailwind 3 class and not defined here, so it does nothing**), and `shadow-2xl`.
  - Fonts: `sans` = **Plus Jakarta Sans** (operator UI); `inter` alias.
- **Global CSS** (`styles/index.css`): self-hosted fonts via `@fontsource` (Plus Jakarta Sans 300–800, Inter 400–700), **Material Symbols Outlined** (icon font), body `bg-canvas text-slate-800`, slim scrollbars, `.tabular-nums`, `.touch-target` (44px minimum, **only when the viewport is ≤700px tall and ≤1100px wide**, aimed at the Pi's 1024×600 screen).
- **Icons:** three systems mixed — inline Heroicons-style SVG paths (most), `components/icons.tsx`, and Material Symbols ligatures (`visibility`, `verified`, `cloud_off`, `monitor`, …).
- **Typical visual language:** white cards `rounded-2xl border-slate-200/80 shadow-soft-card p-5/6`, page width `max-w-7xl`/`5xl`/`4xl`/`3xl` (varies per page), section headings `text-sm font-semibold`, body text 11–12px, tables 10–11px uppercase headers, pills everywhere (`rounded-full`), primary blue `#185699`, status colours from Tailwind emerald/amber/rose/sky.
- **Breakpoints in use:** `sm` 640, `md` 768 (sidebar becomes a drawer below this), `lg` 1024 (grids go multi-column), `xl` 1280 (right rail appears), `2xl` 1536 (ActivityLogs toolbar goes to one row).
- **Dark mode:** none.

---

## 7. Inconsistencies and UX problems

Listed only, not fixed. ⚠️ = could cause a clinical, data or access mistake.

### 7.1 Functional / safety

1. ⚠️ **OD and OS are labelled backwards.** Clinically, OD (*oculus dexter*) is the **right** eye and OS is the left. The UI maps `od` → "Left Eye" / "Scan Left Eye" / "LEFT EYE" and `os` → "Right Eye" in `ScreeningNew.tsx`, `ScreeningSession.tsx` (Preparation, Confirm, `EyeResultCard`) and `ScreeningResult.tsx`. The **backend PDF report has the same mapping** (`backend/src/services/reportService.ts:143`), and the Patient handoff spec also uses LEFT/RIGHT columns. Other places show the raw "OD"/"OS". (Question in §9.)
2. ⚠️ **Delete patient ignores failures.** `onDelete` uses raw `fetch` and never checks `res.ok`, so a 403 or 500 still navigates away as if the delete worked.
3. ⚠️ **Activity Logs is in the Health Worker nav but always fails** with "You do not have permission…" above an empty table and pagination. The Dashboard's "View detailed logs" link sends HWs there too.
4. **No per-role route guards.** Admin/HW can open `/users` and see a generic error rather than a proper "not allowed" screen or redirect. Permission-denied is never designed as its own state; it reuses the red error alert.
5. **Appointments is always empty** (no backend endpoint), yet it's a main nav item, the right-rail "View Schedule" button, and the fallback "Back to appointments" target on every error screen. The row "Reschedule" button is permanently disabled, and the "Edit note" tooltip opens the patient record.
6. **No patient directory or search** (see §4). Verified patients with no screenings can't be reached.
7. **Add Walk-in only appears at ≥1280px** (right rail). Tablets and phones can't register walk-ins from the UI.
8. **Session timer contradicts its own copy.** The Confirm step says "The 150-second workflow target starts at the first capture", but the timer starts at session creation. A session sitting on Preparation already shows "03:39 / 02:30 OVER TARGET" (`screenings-id_capture-step_1440`).
9. **"Stage timings" shows raw JSON** (`{"patient_id_entry":0}`) in the Session panel.
10. **Users screen gaps:** no empty state (blank table on no results); no pagination; no way to disable/re-enable active users even though `PATCH /api/users/:id` supports it; the "Patients" role filter lists patient accounts that can't be managed; Create form drops phone and facility.
11. **Cancelled sessions still offer "Generate PDF"** on the Results page, with "No AI results recorded".
12. **Printer panel shows the global queue**, not this session's jobs. A cancelled session lists another session's job `PSR-000001-MC`, while the empty text says "No print jobs yet in this session."
13. **Start Screening is offered for patients with no Patient ID** (pending). The session header then shows an empty code.

### 7.2 Layout / responsive (390px)

14. **Users table is unusable on phones:** name and email shrink to nothing, column headers overlap ("STATUS LAST LOGIN"), and the **Reject button is clipped off-screen** (`users_default_390`). It's `table-fixed` with no `min-width` and no horizontal scroll.
15. Reports and Appointments tables scroll sideways, so **Status and Action columns are off-screen** at 390px with no hint (`reports_default_390`).
16. Help is hidden below 640px; the code comment says "the nav drawer covers it", but the drawer has no help entry.
17. Status pills run off the edge on phones ("Pending Revie…" cut off).
18. The right rail (≥1280px) takes 224px for a placeholder ("the screening queue arrives in Phase 2/3") plus a profile card that repeats the sidebar's user card.

### 7.3 Consistency

19. **Breadcrumb "Dashboard › Dashboard"** on the dashboard. All other pages are flat "Dashboard › X" with no hierarchy.
20. **Dashboard chart is titled "Patients by Age" but opens in "Monthly"** mode (registrations by month).
21. **Dashboard "ID" column shows the patient code**, not the screening ID, and `captured`/`analyzed` display as "Pending" (Reports calls the same thing "Pending Review").
22. **Three different search + sort/filter controls:** `SearchSortBar` (label "Sort Filter", grey well) on Reports/Appointments, a different funnel-icon popover on Activity Logs, a plain input on Users. Search label/placeholder says "Search patients by name, ID or date" even on Appointments.
23. **Three pagination styles** (Reports/Appointments share one look but different sizes; Activity Logs differs). Footer text says "of N **patients**" on Reports (they're screenings) and Appointments.
24. **Three input styles:** pill floating-label (PatientForm), uppercase-label grey box (Settings), plain rectangle (Users modal). Plus a different `focus:ring` colour per style.
25. **Button shapes mixed:** `rounded-full` pills (modals, results) vs `rounded-xl` (page headers, wizard). Primary vs secondary vs success varies: green "Finish", blue "Start", green "Alignment confirmed", emerald-outline "Verify".
26. **Page widths vary** (`max-w-3xl`, `4xl`, `5xl`, `7xl`, or none). Reports and Appointments are full-width; Dashboard and Users are 7xl.
27. **Page titles are inconsistent:** some pages have an in-card H2 (Users "User Management", Appointments "Appointments"), Settings uses H1, Reports and Activity Logs have no heading (only the top-bar title).
28. **StatusBadge is 9px text** (below any readable minimum) and shows raw lowercase enum values ("in progress", "pending", "completed"). Other pills on the same page use 10–12px and Title Case.
29. **Icons come from three systems** (inline SVG, `icons.tsx`, Material Symbols font).
30. **Primary colour hard-coded** as `#185699` in ~60 places instead of `primary`.
31. **Modals:** none trap focus, close on Escape, or close on backdrop click (except header popovers). Max widths differ (`max-w-md` vs `max-w-sm`). The "Start Screening" page is a card styled like a modal.
32. **Roles are spelled differently:** "Superadmin" / "SuperAdmin", "Healthworker" / "Health Worker" / "healthworker" (raw, capitalised by CSS).
33. **Stale phase copy visible to users:** "Report preview arrives in Phase 2 (reports)" (Patient Record), "Phase 1: live preview… arrive in Phase 2" (Camera card), "screening queue arrives in Phase 2/3" (right rail). Those features already exist.
34. **Decorative controls that look real:** 2FA and Log-In Alert switches (always "on", disabled), avatar Delete/Update buttons.
35. **Required asterisk on every PatientForm field**, including optional Phone/Email/Address.
36. **Loading states** are plain grey text in most places. The dashboard shows "—" with no loading signal; there are no skeletons except the notifications panel.
37. **`slate-400` ≈ `slate-500`** after the global contrast override, so the muted/secondary text hierarchy is gone (§6).
38. **`shadow-xs` is used ~30 times but doesn't exist** in Tailwind 3 or this config, so it does nothing.
39. **Trend chips:** with a fresh database every card shows "New", which is easy to misread as a badge.

---

## 8. Conflicts with the Patient portal tokens

Patient tokens: `frontend/src/styles/patient-tokens.css` (copied from `docs/peeksee-ui-handoff/tokens.css`), exposed as `pk-*` Tailwind classes. Rules: `docs/peeksee-ui-handoff/HANDOFF.md`.

| Topic | Patient portal (`--pk-*`) | Operator UI today | Conflict |
|---|---|---|---|
| **Font** | Inter only (`--pk-font`) | Plus Jakarta Sans (`font-sans` default); Inter only as a fallback | Different typeface. Both are loaded, so the bundle carries two families. |
| **Primary brand blue** | Navy `#123A6B` (strong fills), link `#2F6FD0` | `#185699` (primary), hover `#154C84`, plus `sky-*` / `brand-*` | Two different "brand blues". `brand-500 #0284C7` is a third. |
| **Accent / primary CTA** | Orange gradient `#FFA36F→#F5793B`, ink text, **exactly one per screen** | No orange anywhere; primary CTA is solid `#185699` with white text; several primaries per screen | Different CTA colour and hierarchy rule |
| **Text colours** | ink `#0B2545`, text-2 `#23406A`, muted `#4A6488` | `slate-800/900`, overridden `slate-400/500` (`#5f6f87` / `#56657d`) | Different hue family (navy vs grey-slate) |
| **Page background** | `#F5F8FC` | `canvas #EDF3F9` | Close but not the same |
| **Borders** | `#DEE8F5` / `#DDE7F4` / `#D3DFF0` (blue-tinted) | `slate-200/80`, `slate-100` (grey) | Different border colours |
| **Type scale** | Body **15px**, labels 13px, badges **12px**, H1 34px | Body **12px** (`text-xs`), labels 10–11px, badges **9px**, page titles 14–18px | Operator UI is ~20–30% smaller everywhere; the 9px badge is under the patient minimum of 12px |
| **Radius** | panel 28, modal 32, card 20, row 16, input 14 | cards `rounded-2xl` (16), inputs `rounded-xl` (12) or pill, modals 16 | Different radius scale |
| **Touch target** | `--pk-hit` 44px always | 44px only on ≤700px-tall, ≤1100px-wide screens; many controls are 24–28px (`w-6 h-6`, `w-7 h-7` pagination/action icons) | Operator UI fails the 44px rule on desktop and phone |
| **Status colours** | Confirmed navy/white, Pending `#DCE7F6`, Cancelled peach `#FFE4D4`, Completed green `#E2EDD6`, **Referral orange `#F5793B`** | Tailwind emerald / amber / rose / sky / slate | Same statuses, different colours. **Referral is orange for patients but rose/red for operators.** Cancelled is peach vs grey. |
| **Shadows** | `--pk-shadow-menu/modal/cta` (navy, rgba 11,37,69) | `soft-card`, `soft-popover` (rgba 27,46,94), stock `shadow-2xl` | Different shadow tints and sizes |
| **Inputs** | 48px tall, radius 14, `--pk-border-input`, focus = ink border + 4px fill ring, label above | 44px pill with floating label, or 36–40px rectangle; focus = `#185699` 1px ring or `sky-500/20` 2px ring | Different input anatomy |
| **Navigation** | Top pill-nav, no sidebar | Left sidebar + top breadcrumb + right rail | Different shell model (expected for an operator tool, but worth noting) |
| **Rows vs buttons** | "Don't add per-row buttons where the whole row can be a link" | Reports / Appointments use small per-row icon buttons; Dashboard table links only the name | Conflicts with the patient rule |
| **Eye labels** | LEFT EYE / RIGHT EYE columns | `od` → LEFT (see §7 #1) | Both inherit the same OD/OS question |
| **Shared components across both** | `NotificationsMenu` and `HelpMenu` are reused in the patient header with class overrides | Default styling is operator | Changing these for the redesign affects the Patient portal too |
| **Global overrides** | `pk-*` classes only | The **global `slate` override** in `tailwind.config.js` also changes any `slate-*` class used by patient components | Possible cross-portal side effect |

---

## 9. Open questions (unreachable / unused / unclear)

Please confirm before the redesign:

1. **OD / OS mapping (high priority).** Is `od` = "Left Eye" intentional (e.g. camera-relative), or should OD be the patient's **right** eye per clinical convention? This affects the UI and the official PDF report.
2. **Appointments (`/appointments`)** has no backend. Should the redesign keep it as a main nav item (with a designed "not enabled" state), hide it until Phase 3, or design the full schedule now?
3. **Activity Logs for Health Workers.** Should HWs have read access (backend change), or should the nav item be hidden for them?
4. **Patient directory.** There's no `/patients` list, though `GET /api/patients` (search, status, sort, paging) already exists. Should the redesign add one? Today it's the only reliable way to find a verified patient.
5. **Right rail.** It's a placeholder queue plus a duplicate profile card. Keep it (as a real queue), or drop it?
6. **`pages/Placeholder.tsx`** and `Badges.tsx` `CountPill` / `ConflictChip` are **unused**. Remove, or keep for upcoming work (ConflictChip looks meant for offline sync conflicts)?
7. **Dashboard Camera card** describes itself as a "Phase 1 stand-in". Should it stay on the dashboard now that the guided session exists?
8. **Users screen.** Should SuperAdmin be able to disable/re-enable accounts (the API supports it) and edit users? Should patient accounts appear there at all?
9. **Start Screening for unverified patients.** Allowed by design, or should it wait for the Patient ID?
10. **`pending_review` status** shows the Results page, but nothing in the operator UI creates or clears it. Which workflow owns it?
11. **Decorative Settings controls** (2FA, login alerts, avatar buttons). Keep as disabled UI, or remove?

---

## 10. How the screenshots were made

- **Isolated stack, nothing in the repo touched:** backend started with `DB_PATH` / `DATA_DIR` pointed at a throwaway SQLCipher database in the session scratch folder (your `backend/data/peeksee.db` was not opened). Mock hardware, inference and printer. Vite dev server on `:5173` proxying to it. Service workers blocked.
- **Seed data (scratch DB only):** 1 SuperAdmin, 1 Admin, 1 Health Worker, 2 pending access requests, 1 disabled HW, 1 patient account with an unverified email · 11 patients (9 verified, 2 pending) · 7 completed screenings, 1 analyzed (wizard result step), 2 in progress (Preparation / Confirm), 1 cancelled · reports generated and printed for screening #1. Sessions were created through the real API (start → capture → analyze → finish), not inserted directly.
- **Loading / error states** were forced in the browser by delaying or failing specific API calls (`*_loading`, `*_error`). The offline banner was triggered with a browser `offline` event.
- **Not captured:** session-spinner flash, PWA update banner, offline-queued registration card, offline cached-record banner, socket-driven capture progress and processing animation, `screening:failed` state, camera Unavailable/Error, printer failure. These need mock failure flags (`MOCK_CAMERA_FAIL`, `MOCK_PRINTER_FAIL`) or a real offline device, and can be added if useful.
- Full-page captures expand the window to the height of the scrolling `<main>`, so long pages appear in full. Modal screenshots are viewport-height.

---

## 11. Screenshot index

All files are in `screenshots/` as `<name>_1440.png` and `<name>_390.png` unless marked (1440 only / 390 only).

| Screen | States |
|---|---|
| Dashboard | `dashboard_superadmin`, `dashboard_admin`, `dashboard_healthworker`, `dashboard_loading`, `dashboard_error`, `dashboard_offline-banner`, `dashboard_notifications-open` (SA), `dashboard_notifications-open-admin`, `dashboard_help-open` (1440), `dashboard_chart-age-group` (1440), `dashboard_nav-drawer-open` (390, SA), `dashboard_nav-drawer-open-healthworker` (390) |
| Patient Reports | `reports_default`, `reports_healthworker` (1440), `reports_sort-open`, `reports_pending-filter`, `reports_empty-search`, `reports_loading`, `reports_error` |
| Appointments | `appointments_unavailable`, `appointments_loading` |
| Activity Logs | `activity-logs_default` (This Month), `activity-logs_today` (1440), `activity-logs_filter-open`, `activity-logs_empty-search`, `activity-logs_forbidden-healthworker` |
| Settings | `settings_profile`, `settings_sessions`, `settings_password-error` (1440) |
| Users | `users_default`, `users_pending-filter`, `users_create-modal`, `users_create-error`, `users_empty-search`, `users_loading`, `users_forbidden-admin`, `users_forbidden-healthworker` |
| New Patient | `patients-new_form`, `patients-new_validation` |
| Patient Record | `patients-id_verified-admin`, `patients-id_verified-healthworker`, `patients-id_pending-admin`, `patients-id_verify-modal`, `patients-id_email-unverified` (1440), `patients-id_email-override-modal`, `patients-id_delete-modal`, `patients-id_edit`, `patients-id_not-found`, `patients-id_loading` (1440) |
| Start Screening | `screenings-new_default`, `screenings-new_no-patient` (1440) |
| Screening wizard | `screenings-id_confirm-step`, `screenings-id_preparation-step`, `screenings-id_alignment-step`, `screenings-id_capture-step`, `screenings-id_cancel-confirm-modal`, `screenings-id_wizard-result-step` |
| Screening Results | `screenings-id_results-page`, `screenings-id_results-no-reports` (1440), `screenings-id_cancelled` (1440), `screenings-id_not-found` (1440) |
| Auth entry points | `login-admin_default`, `login-admin_session-expired`, `login-healthworker_default`, `register-admin_default`, `register-healthworker_default` |

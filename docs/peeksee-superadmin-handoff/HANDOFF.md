# PeekSee: SuperAdmin Portal UI/UX implementation

## What's in this folder
- **`screens/*.html`**: the approved design for all 12 SuperAdmin screens. Replicate the layout, copy, components and behavior exactly.
- **`assets/peeksee-admin.css`**: the stylesheet every screen uses. It is the source of truth for tokens, components and responsiveness.
- **`assets/peeksee-logo.png`**: the logo.

## How to read the screen files
They are design-tool templates, not plain HTML, so they won't render in a browser as-is. Read them as specs and translate them to React + TS:

| In the file | Means | In React |
|---|---|---|
| `<x-dc>…</x-dc>` | The screen markup | The component's JSX |
| `<helmet>` | Font link and page-level styles | Global styles / index.html |
| `{{name}}` | A value from `renderVals()` | A prop, state value or derived value |
| `<sc-for list="{{rows}}" as="r">` | A loop | `rows.map(r => …)` |
| `<sc-if value="{{flag}}">` | A conditional | `{flag && …}` |
| `onClick="{{fn}}"` | An event handler | `onClick={fn}` |
| `class Component extends DCLogic` + `this.state` | Local UI state | `useState`, or Zustand for shared state |
| Hard-coded arrays in `renderVals()` | **Sample data** | Replace with API data |
| `<a href="Users.html">` | Navigation | `<Link to="/admin/users">` |
| `[PLACEHOLDER]` text | Copy to come from settings or the DB | Bind to real data |

Class names (`.panel`, `.tr.r`, `.bd.b-on`, `.tg.on`, etc.) map 1:1 to `peeksee-admin.css`. Port it into the app's styling (CSS modules or the global theme). Keep the values. Don't import it raw.

## Screen → file → route
| # | Screen | File | Route |
|---|---|---|---|
| 1 | Dashboard | `Main.html` | `/admin` |
| 2 | User Management | `Users.html` | `/admin/users` |
| 3 | Reset Password (modal on Users) | `ResetPassword.html` | modal, no route |
| 4 | Facilities | `Facilities.html` | `/admin/facilities` |
| 5 | Activity Logs | `ActivityLogs.html` | `/admin/activity-logs` |
| 6 | Sessions | `Sessions.html` | `/admin/sessions` |
| 7 | AI Model | `AIModel.html` | `/admin/ai-model` |
| 8 | Device & Hardware | `Device.html` | `/admin/device` |
| 9 | Consent Notice | `Consent.html` | `/admin/consent` |
| 10 | Email / SMTP | `Email.html` | `/admin/email` |
| 11 | Backup & Restore | `Backup.html` | `/admin/backup` |
| 12 | System Settings | `Settings.html` | `/admin/settings` |

Use the app's existing route prefix if it differs.

## Context
- Stack: React 18 + Vite + TS + Zustand PWA · Express 4 + zod · SQLite/SQLCipher · FastAPI sidecar.
- The Admin portal serves both `superadmin` and `admin`. These screens are **superadmin-only**. Hide their nav items for `admin`, and the server must return 403.
- Existing pages to restyle and extend, not rewrite: Dashboard, Users, Activity Logs, Settings.

## Rules
- **No git.** I do all merges, pushes and pulls. Edit files only.
- Work **one phase at a time**. After each phase, send a brief report (files changed, endpoints added, tests run) and **wait for my "go"**.
- **Check before adding.** Confirm which routes and migrations already exist, and extend those instead of duplicating them.
- **Every mutation:**
  - requires `superadmin`
  - validates with zod
  - passes the CSRF guard
  - writes an `audit_logs` entry
- **No QR code anywhere.** QR was removed from scope.
- **Mock-mode banner.** While `INFERENCE_MODE=mock`, show the warning note on the Dashboard and AI Model screens.

## Shared shell (identical on every screen; build once)
- **Header:**
  - logo
  - "SuperAdmin" chip
  - search
  - notifications bell with count badge
  - user menu (My profile, Log out)
- **Sidebar,** grouped as:
  - Overview: Dashboard
  - People: Users, Facilities, Sessions
  - Audit: Activity Logs
  - System: AI Model, Device & Hardware, Consent Notice, Email/SMTP, Backup & Restore, Settings
  - The active item uses `.ni.on` and `aria-current="page"`.
- **Responsive:** the sidebar stacks above the content below about 760px (`.row` flex-wrap), and wide tables scroll horizontally inside `.tw`.
- **Reusable components:** `Panel`, `PanelHeader`, `Kpi`, `Badge` (on/off/warn/neu), `DataTable` (`.tbl` row cards), `FilterChips`, `Toggle`, `Field`, `Modal`, `Note` (blue/orange), `ProgressBar`, `DropZone`.

## Phases and backend work

### Phase 1: Shell + core (`Main`, `Users`, `ResetPassword`)
- `GET /api/system/overview`: KPIs, health (API, sidecar mode, DB, camera, printer), storage, last backup, recent activity.
- Users: role filter, table, deactivate. There is no delete for users with audit history.
- Reset password:
  - Endpoint: `POST /api/users/:id/reset-password` with `{ forceChange, signOutAll }` → `{ tempPassword, expiresAt }`.
  - Hash with argon2id. It expires after 24h or first use. Show it once with a copy button.
  - Migration: add `must_change_password` and `temp_password_expires_at` to users.
  - Login must force a password change when the flag is set.

### Phase 2: People & audit (`Facilities`, `Sessions`, `ActivityLogs`)
- Facilities: `GET/POST/PATCH /api/facilities`. The code is the patient ID prefix.
- Sessions:
  - Migration: add `user_agent`, `ip`, `last_seen_at` to sessions, and update `last_seen_at` on each request (throttled).
  - Endpoints: `GET /api/admin/sessions`, `DELETE /api/admin/sessions/:id`, `POST /api/admin/sessions/revoke-others`.
- Activity logs: filters (user, action, date range, role) and CSV export. Read-only.

### Phase 3: AI & hardware (`AIModel`, `Device`)
- AI endpoints: `GET /api/system/ai`, `PUT /api/system/ai/mode` (ONNX blocked until a `.onnx` exists), `POST /api/system/ai/model` (upload), `POST /api/system/ai/test` (proxy to the sidecar; saves nothing).
- Device: camera preview and test frame, LED PWM sliders, CUPS printer list and test print, Pi/systemd status.
- Feature-detect: off the Pi, show "Not connected" instead of errors.

### Phase 4: Consent & email (`Consent`, `Email`)
- Consent: publishing appends a new notice version. Past consents keep their version. Show a versions list with agreed counts.
- SMTP:
  - Endpoints: `GET/PUT /api/system/smtp`, with the password encrypted and never returned, and `POST /api/system/smtp/test`.
  - Outbox: `GET /api/email-outbox`, `POST /api/email-outbox/:id/retry`. Mask recipients.

### Phase 5: Backup & settings (`Backup`, `Settings`)
- Backups: create (DB/images/PDFs), schedule, history, download, restore.
  - Restore requires a typed confirmation, then signs everyone out.
  - Backups stay encrypted.
- Settings:
  - Migration: a key-value `settings` table.
  - Endpoints: `GET/PUT /api/system/settings`.
  - "Hold results for review" stays locked on.

## Done when
- Each screen matches its `screens/*.html` at 1440px and 390px wide.
- `npm test`, `npm run test:e2e:ci` and the sidecar pytest all pass.
- New endpoints have Vitest coverage, including a "403 for admin/healthworker" case.

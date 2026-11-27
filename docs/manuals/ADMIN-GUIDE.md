# PeekSee Administrator Guide

For RHU administrators and the SuperAdmin. Covers account management,
patient verification, reports, printing, settings, and device maintenance.

## Roles and portals

| Portal | Accounts | What they do |
|---|---|---|
| Admin Portal | SuperAdmin + Admins | verify patients, manage accounts, audit logs, settings |
| Health Worker Portal | Health Workers | run screenings, register walk-ins |
| Patient Portal | Patients | view own results (screens arrive in the next phase) |

Sign-in is portal-locked: an account signed into the wrong portal sees
*"This account is not authorized to access this portal…"* — use the correct
portal for the account type.

## First steps (SuperAdmin)

1. Sign in at the Admin Portal with the seeded SuperAdmin credentials
   (from `SUPERADMIN_EMAIL`/`SUPERADMIN_PASSWORD` on the device).
2. **Users**: approve pending Admin access requests and Health Worker
   registrations; create Admin accounts directly. Every approval/rejection
   is recorded in the audit log.
3. Change the SuperAdmin password in **Settings → Password Management**
   (this also signs out every other device).

## Patient lifecycle

1. A patient self-registers at the Patient Portal (or a Health Worker
   registers a walk-in at **Patients → New Patient**).
2. The record starts **Pending** with no Patient ID.
3. Open the record → **Verify & Issue Patient ID**. This issues the unique
   ID (P001, P002, …) and activates the patient's login account. Identity
   must be checked against a valid ID — the confirmation dialog exists for
   that reason.

## Reports and printing

- After a screening is finished, the results page shows the per-eye result,
  the workflow timing vs the 150 s target, and the two reports:
  **Provider Medical Chart** and **Patient Information Sheet** (both carry
  the Patient ID and the report reference number).
- **Preview** opens the PDF; **Download** saves it; **Regenerate** re-renders
  a new version from the latest data; **Print** sends it to CUPS. The
  printer panel shows queue status and failures.
- The Patient Information Sheet is a plain-language summary for the patient
  (result per eye, what to do next, disclaimer). It has no QR code.

## Activity Logs

**Activity Logs** lists the append-only audit feed (who did what, when).
Filter by Today / Past 7 Days / This Month, sort, and **Export CSV** for
records. The feed can never be edited or deleted — by design.

## Device maintenance

- **Settings → Session / Device**: lists signed-in sessions; "Sign out other
  devices" revokes them instantly.
- **Offline behavior**: if the browser loses the device (the Pi keeps
  working), the app shows the offline banner. Registrations and edits made
  offline sync automatically when the connection returns; each record shows
  a **Local / Synced / Pending** badge, and a **Conflict** chip appears when
  a record changed on the device after an offline edit.
- **Backups**: `node deploy/backup-db.mjs` (see `deploy/SD-IMAGE.md`). The
  database is AES-256 encrypted — the backup needs the same `DB_KEY`.
- **Mock modes**: when the device runs with mock hardware/inference/printing
  (development), an amber bar labels it. In production all modes are real.

# Secretary / Doctor role split (P1–P8): deployment and rollback checklist

For the unit that currently runs `main` (schema 025). **Not yet performed on any
device.** Nothing here has been run on the Raspberry Pi; every migration check so
far used temporary encrypted databases with synthetic data
(`backend/test/migration-026-029.test.ts` and the per-migration tests).

What the upgrade changes in the database (four migrations, applied in order at
backend start-up, each in its own transaction, recorded in `schema_migrations`):

| Migration | Change | Existing rows |
|---|---|---|
| 026 | `users.subrole`, `professional_title`, assignment columns + triggers | every Health Worker stays **unassigned** (no clinic access) until a SuperAdmin assigns Secretary or Doctor |
| 027 | `email_outbox` rebuilt with `purpose` + token columns | known subjects classified; an unknown **pending** row is set `cancelled` (never sent), not guessed |
| 028 | `patients.registration_source`; `email_tokens.issued_by`, `revoked_at` | staff-created records → `walk_in`, self-registered → `online`; existing tokens untouched (hashes only) |
| 029 | `appointments` rebuilt to allow `no_show` | ids, timestamps, id counter, screening links and the double-booking index preserved |

## Before

1. Pick a quiet time: no screening in progress, nobody booking. The backend
   restarts once.
2. Confirm the unit's `DB_KEY` is recorded **off the Pi** (backups are useless
   without it). Do not change it.
3. Take an encrypted backup and check it opens:
   `cd /opt/peeksee/backend && . /etc/peeksee/peeksee.env && node ../deploy/backup-db.mjs /opt/peeksee/backups/pre-roles-$(date +%Y%m%d-%H%M).db`
   (or SuperAdmin → Backup → Create backup, then Verify).
4. Copy the backup off the device (USB) as well.
5. Note the current commit (`git -C /opt/peeksee rev-parse HEAD`) and that
   `SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1` reads
   `025_camera_only_capture_source.sql` (read-only, from the repository root with
   the unit's environment loaded: `npm run db:show --workspace backend -- schema_migrations`).
6. Decide who becomes Secretary and who becomes Doctor / Specialist, with the
   authorization note for each (required for Doctor).

## Deploy

1. Stop the backend: `sudo systemctl stop peeksee-backend`.
2. Update the code to the approved commit; `npm ci` in the repository root.
3. Build the PWA: `npm run build --workspace frontend`.
4. Start: `sudo systemctl start peeksee-backend`; watch
   `sudo journalctl -u peeksee-backend -f`. The backend comes up normally when
   the migrations succeeded; a failed migration or a
   `foreign_key_check failed after migrations` error stops start-up (each
   migration is its own transaction, so a failed one leaves nothing half-done).

## After (smoke checks, synthetic or test accounts only)

1. `schema_migrations` lists 026, 027, 028 and 029 once each.
2. SuperAdmin → Users: every existing Health Worker shows **no clinic role**.
   Assign each one (Users → Clinic role). Until then they see "Role not
   assigned" and cannot reach patients, appointments or screenings.
3. Secretary account: dashboard, Register Patient, Appointments load; no
   Screening Sessions, Patient Reports or My Activity.
4. Doctor account: Today's Confirmed Patients, Confirmed Appointments,
   Screening Sessions, Patient Reports, My Activity load.
5. A confirmed future appointment still blocks the same slot (book another
   patient into it: "That time was just taken").
6. SuperAdmin → Email: no unexpected `pending` rows; any `unclassified`
   rows are `cancelled` with the 027 note (they were never going to be sent).
7. Existing patients still sign in and see their own appointments and released
   results.

## Rollback

There are no down-migrations. Rolling back means restoring the pre-upgrade
backup **and** the previous code together (the old code does not know the new
columns, and the new code expects them).

1. `sudo systemctl stop peeksee-backend`.
2. Check out the commit noted in "Before" step 5; `npm ci`; rebuild the PWA.
3. Restore the pre-upgrade backup over `DB_PATH` (SuperAdmin → Backup →
   Restore uses the staged-restore path with a rollback copy; or copy the file
   with the backend stopped). Same `DB_KEY`.
4. Start the backend; confirm the latest migration is 025 again.
5. Anything recorded after the upgrade (new patients, bookings, screenings,
   No-Show marks, invitations) is **lost** by the restore: export or note it
   first if the rollback happens after clinic use.

Do not try to undo a migration by hand-editing the database.

## Known limitations carried into deployment

- Walk-in patients must still complete the in-person identity link before
  released results appear in the portal (P6 design).
- No public "resend my invitation"; staff resend from the patient record.
- Consent is not collected during account activation (staff record it).
- One backend process only: the email outbox has no multi-process lock.
- A legacy walk-in record without a portal account cannot be invited
  afterwards (the invitation is created at registration).
- The No-Show correction always moves the visit to a new time (its original
  time has passed); see `docs/clinic-roles.md`.

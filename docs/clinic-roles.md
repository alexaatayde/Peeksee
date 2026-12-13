# Clinic roles: Secretary and Doctor / Specialist

Health Worker accounts carry a **clinic role** (subrole) that a SuperAdmin
assigns. The clinic role decides what the account may do; the professional
title (Physician, Nurse, …) is display only and never grants access. A Health
Worker without a clinic role sees the "Role not assigned" screen and every
clinic API call is refused (`ROLE_NOT_ASSIGNED`).

The permission table is `backend/src/lib/permissions.ts` (pinned by
`backend/test/fixtures/capability-matrix.json`); the frontend mirror
`frontend/src/lib/capabilities.ts` only hides what the server would refuse.

## Portals (P4)

| Secretary portal | Doctor / Specialist portal |
|---|---|
| Dashboard | Dashboard |
| Register Patient (`/patients/new`) | Confirmed Appointments (`/appointments`) |
| Book Appointment (`/appointments/book`) | Screening Sessions (`/screenings`) |
| Appointments (`/appointments`) | Patients (`/patients`) |
| Patient Directory (`/patients`) | Patient Reports (`/reports`) |
| Settings | My Activity |
| | Settings |

Admins and SuperAdmins keep the combined clinic sidebar. Opening a page the
clinic role may not use (typed URL, old bookmark) goes to the dashboard.

Dashboards read `GET /api/dashboard/summary`, which returns one section per
capability: `frontDesk` (Secretary, Admin, SuperAdmin) and `clinical`
(Doctor / Specialist, Admin, SuperAdmin). The front-desk section carries no
screening ids, findings, clinical statuses, images or report information.

## Appointment lifecycle

1. A patient's online request is **Pending**.
2. The Secretary **confirms** or **declines** it, or books a walk-in
   directly (Pending, or Confirmed at once). The Secretary also reschedules
   and cancels.
3. The Doctor / Specialist sees **Confirmed** appointments only, records
   consent if needed, and runs the screening (the consent gate is unchanged).
4. The Doctor / Specialist marks the visit **Completed**.

### Completion rule

An appointment can be marked Completed only after its linked screening is
finished (awaiting review or released): `SCREENING_REQUIRED` when none was
started, `SCREENING_NOT_FINISHED` while it is still in progress. This applies
to every PeekSee appointment, because every PeekSee appointment is a
screening appointment; there are no other visit types.

## No-Show (P7)

`PATCH /api/appointments/:id` with `{ "status": "no_show", "reason"?: "…" }`
(capability `appointments.markNoShow`: Secretary, Admin, SuperAdmin).

- Only a **Confirmed** appointment, and only after its slot has **ended**
  (`ends_at`; rows without one use the fixed one-hour slot). Times are stored
  as UTC instants, so the clinic timezone is already applied.
- Refused when a screening was started for it (in progress, awaiting review
  or released): the patient came. A cancelled screening does not count.
- Pending, Cancelled, Declined and Completed appointments cannot become
  No-Show, and No-Show is final: no cancel, reschedule, complete or confirm.
  No follow-up appointment is created; the patient may request a new one.
- Repeating the request changes nothing: no second audit entry, no second
  live update. The audit entry (`appointment.updated`) records the appointment
  id, `from`/`to`, the acting staff member, the time and the optional reason
  (never shown to the patient). Activity Logs read "Marked appointment No-Show".
- The live `appointment:update` event carries ids and status only.
- Doctor / Specialist: never sees No-Show appointments (Confirmed only) and
  cannot screen from one (`APPOINTMENT_CLOSED`). **Matrix change in P7:**
  `appointments.markNoShow` was granted to all staff in P1; it is now front
  desk only (Doctor removed), per the P7 approval.
- Patients see "No-Show" on their own appointment and cannot set or reverse it.

Migration `029_appointment_no_show.sql` rebuilds `appointments` with the new
status allowed: same columns, ids, timestamps and id counter; the same three
indexes (including the double-booking guard on Pending/Confirmed);
`screenings.appointment_id` links unchanged and checked by
`PRAGMA foreign_key_check` after the migration.

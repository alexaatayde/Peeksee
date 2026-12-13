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

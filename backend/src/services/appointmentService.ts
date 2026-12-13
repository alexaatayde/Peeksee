import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError, Errors } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';
import { clinicParts, clinicWallTimeToUtc, isCalendarDate, type UtcRange } from '../lib/clinicTime.js';

export type AppointmentStatus = 'pending' | 'confirmed' | 'completed' | 'declined' | 'cancelled' | 'no_show';
export type SlotPeriod = 'morning' | 'afternoon';

/** Bookable times per day (HANDOFF §4.5), as CLINIC wall-clock times (config
 *  CLINIC_TIMEZONE, audit B2) — never the server OS timezone. Stored as UTC ISO. Every slot is 1 hour. */
export const SLOT_TIMES: { period: SlotPeriod; h: number; m: number }[] = [
  { period: 'morning', h: 8, m: 30 },
  { period: 'morning', h: 10, m: 0 },
  { period: 'morning', h: 11, m: 30 },
  { period: 'afternoon', h: 13, m: 0 },
  { period: 'afternoon', h: 14, m: 30 },
  { period: 'afternoon', h: 16, m: 0 },
];
const SLOT_MS = 60 * 60 * 1000;

/** Statuses that hold a slot. */
const ACTIVE = ['pending', 'confirmed'];

/** Staff status changes. Completed, declined, cancelled and no-show are final. */
const TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  pending: ['confirmed', 'declined', 'cancelled'],
  confirmed: ['completed', 'cancelled', 'no_show'],
  completed: [],
  declined: [],
  cancelled: [],
  no_show: [],
};

/** When a visit's slot ends: its stored end, or (rows from before ends_at was
 *  always written) the start plus the one fixed slot length every slot has. */
export function appointmentEnd(appt: { scheduled_at: string; ends_at: string | null }): Date {
  return appt.ends_at ? new Date(appt.ends_at) : new Date(new Date(appt.scheduled_at).getTime() + SLOT_MS);
}

export interface AppointmentRecord {
  id: number;
  patient_id: number;
  scheduled_at: string;
  ends_at: string | null;
  status: AppointmentStatus;
  notes: string | null;
  created_by: number | null;
  handled_by: number | null;
  client_uuid: string | null;
  created_at: string;
  updated_at: string;
}

interface JoinedRow extends AppointmentRecord {
  patient_uuid: string;
  patient_code: string | null;
  patient_name: string;
  handler_name: string | null;
  handler_role: string | null;
}

/** API shape shared by both portals. The patient is identified by UUID only. */
export interface PublicAppointment {
  id: number;
  patientId: string;
  patientCode: string | null;
  patientName: string;
  scheduledAt: string;
  endsAt: string | null;
  status: AppointmentStatus;
  notes: string | null;
  healthWorker: { name: string; role: string } | null;
  /** Clinical staff only (patients.clinical): the live screening started from
   *  this appointment (null = none). Never sent to a Secretary or a patient. */
  screening?: LinkedScreening | null;
  createdAt: string;
  updatedAt: string;
}

/** The screening an appointment started (screenings.appointment_id, migration 023). */
export interface LinkedScreening {
  id: number;
  status: string;
}

const ROLE_LABEL: Record<string, string> = {
  healthworker: 'Health worker',
  admin: 'Admin',
  superadmin: 'Admin',
};

const SELECT_JOINED = `
  SELECT a.*, p.uuid AS patient_uuid, p.patient_code, p.full_name AS patient_name,
         u.full_name AS handler_name, u.role AS handler_role
  FROM appointments a
  JOIN patients p ON p.id = a.patient_id
  LEFT JOIN users u ON u.id = a.handled_by`;

/** The appointment's live (not cancelled) screening — at most one (migration
 *  023's partial unique index). A cancelled session doesn't count, so the
 *  appointment can be started again. */
export function linkedScreening(db: Database.Database, appointmentId: number): LinkedScreening | null {
  const row = db
    .prepare(
      `SELECT id, status FROM screenings WHERE appointment_id = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1`,
    )
    .get(appointmentId) as LinkedScreening | undefined;
  return row ?? null;
}

function toPublic(db: Database.Database, row: JoinedRow, forPatient: boolean, withScreening = !forPatient): PublicAppointment {
  return {
    id: row.id,
    patientId: row.patient_uuid,
    patientCode: row.patient_code,
    patientName: row.patient_name,
    scheduledAt: row.scheduled_at,
    endsAt: row.ends_at,
    status: row.status,
    // Staff notes stay internal.
    notes: forPatient ? null : row.notes,
    healthWorker: row.handler_name
      ? { name: row.handler_name, role: ROLE_LABEL[row.handler_role ?? ''] ?? 'Staff' }
      : null,
    // Clinical staff navigation only: patients follow the release rules on their
    // own screens, and a Secretary gets no screening id or clinical status (P3).
    ...(withScreening && !forPatient ? { screening: linkedScreening(db, row.id) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getAppointment(
  db: Database.Database,
  id: number,
  forPatient = false,
  withScreening = !forPatient,
): PublicAppointment | null {
  const row = db.prepare(`${SELECT_JOINED} WHERE a.id = ?`).get(id) as JoinedRow | undefined;
  return row ? toPublic(db, row, forPatient, withScreening) : null;
}

function getRecord(db: Database.Database, id: number): AppointmentRecord {
  const row = db.prepare(`SELECT * FROM appointments WHERE id = ?`).get(id) as AppointmentRecord | undefined;
  if (!row) throw Errors.notFound('Appointment');
  return row;
}

/** The patient record owned by a patient account (404 when there is none). */
export function ownPatient(db: Database.Database, userId: number): { id: number; patient_code: string | null } {
  const row = db
    .prepare(`SELECT id, patient_code FROM patients WHERE user_id = ? AND deleted_at IS NULL`)
    .get(userId) as { id: number; patient_code: string | null } | undefined;
  if (!row) throw Errors.notFound('Patient record');
  return row;
}

/* ---------------------------------------------------------------- slots --- */

/** All slot start instants for one CLINIC calendar day ("YYYY-MM-DD"). A slot
 *  whose local time doesn't exist that day (daylight-saving jump) is left out
 *  rather than moved to another time. */
function slotStarts(tz: string, day: string): { start: Date; period: SlotPeriod }[] {
  if (!isCalendarDate(day)) throw new ApiError(400, 'VALIDATION', 'Pick a valid date');
  const [y, mo, d] = day.split('-').map(Number);
  const out: { start: Date; period: SlotPeriod }[] = [];
  for (const { period, h, m } of SLOT_TIMES) {
    const start = clinicWallTimeToUtc(tz, y, mo, d, h, m);
    if (start) out.push({ start, period });
  }
  return out;
}

function isTaken(db: Database.Database, startIso: string, exceptId?: number): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM appointments WHERE scheduled_at = ? AND status IN ('pending', 'confirmed') AND id != ?`,
      )
      .get(startIso, exceptId ?? -1),
  );
}

export function listSlots(db: Database.Database, tz: string, day: string, now = new Date()) {
  return slotStarts(tz, day).map(({ start, period }) => {
    const iso = start.toISOString();
    return {
      start: iso,
      end: new Date(start.getTime() + SLOT_MS).toISOString(),
      period,
      available: start > now && !isTaken(db, iso),
    };
  });
}

/** Normalizes a requested start and checks it is a bookable future slot in
 *  the clinic's timezone: the instant must be exactly one of the clinic's slot
 *  times, and the one instant that slot label maps to (so an ambiguous or
 *  skipped local time can't become a second, different booking). */
export function assertBookable(db: Database.Database, tz: string, start: string, exceptId?: number, now = new Date()): Date {
  const when = new Date(start);
  if (Number.isNaN(when.getTime())) throw new ApiError(400, 'VALIDATION', 'Pick a valid appointment time');
  const local = clinicParts(tz, when);
  const isSlot =
    when.getUTCSeconds() === 0 &&
    when.getUTCMilliseconds() === 0 &&
    SLOT_TIMES.some(({ h, m }) => local.hour === h && local.minute === m) &&
    clinicWallTimeToUtc(tz, local.year, local.month, local.day, local.hour, local.minute)?.getTime() === when.getTime();
  if (!isSlot) throw new ApiError(400, 'INVALID_SLOT', 'That time is not one of the available slots.');
  if (when <= now) throw new ApiError(400, 'SLOT_IN_PAST', 'That time has already passed. Please pick another time.');
  if (isTaken(db, when.toISOString(), exceptId)) throw slotTaken();
  return when;
}

/**
 * Confirming a request (P3): only a live record that isn't archived, and only
 * while the slot hasn't ended (a request nobody handled in time is declined
 * or cancelled, not confirmed after the fact).
 */
function assertConfirmable(db: Database.Database, appt: AppointmentRecord, now = new Date()): void {
  assertPatientBookable(db, appt);
  const ends = new Date(appt.ends_at ?? appt.scheduled_at);
  if (ends <= now) {
    throw new ApiError(409, 'APPOINTMENT_EXPIRED', 'This appointment time has passed. Decline it or ask the patient to book again.');
  }
}

/** The appointment's patient record is live (not deleted) and not archived. */
function assertPatientBookable(db: Database.Database, appt: AppointmentRecord): void {
  const patient = db.prepare(`SELECT status, deleted_at FROM patients WHERE id = ?`).get(appt.patient_id) as
    | { status: string; deleted_at: string | null }
    | undefined;
  if (!patient || patient.deleted_at) throw Errors.notFound('Appointment');
  if (patient.status === 'archived') {
    throw new ApiError(409, 'PATIENT_ARCHIVED', "This patient record is archived and can't be booked.");
  }
}

/**
 * Completing a visit (P3): the appointment's screening has been finished
 * (awaiting review or released). A visit with no screening, or one still in
 * progress, can't be marked Completed. Cancelled screenings don't count.
 * Every PeekSee appointment is a screening appointment (there are no other
 * visit types), so the rule applies to all of them; see docs/clinic-roles.md.
 */
function assertCompletable(db: Database.Database, appt: AppointmentRecord): void {
  const screening = linkedScreening(db, appt.id);
  if (!screening) {
    throw new ApiError(409, 'SCREENING_REQUIRED', 'Start and finish this appointment’s screening before marking it completed.');
  }
  if (screening.status !== 'pending_review' && screening.status !== 'released') {
    throw new ApiError(409, 'SCREENING_NOT_FINISHED', 'Finish this appointment’s screening before marking it completed.');
  }
}

/**
 * No-Show (P7): the patient did not come to a Confirmed visit. Only once its
 * slot has ended (stored UTC instants, so the clinic timezone is already
 * applied), and only if no screening was started for it: a live or finished
 * screening means the patient did come. Cancelled screenings don't count.
 */
function assertNoShowable(db: Database.Database, appt: AppointmentRecord, now = new Date()): void {
  if (appointmentEnd(appt) > now) {
    throw new ApiError(
      409,
      'APPOINTMENT_NOT_ENDED',
      'This appointment has not ended yet. Mark it No-Show only after its time has passed.',
      { endsAt: appointmentEnd(appt).toISOString() },
    );
  }
  if (linkedScreening(db, appt.id)) {
    throw new ApiError(
      409,
      'APPOINTMENT_HAS_SCREENING',
      'A screening was started for this appointment, so the patient attended. It cannot be marked No-Show.',
    );
  }
}

const slotTaken = () => new ApiError(409, 'SLOT_TAKEN', 'That time was just taken. Please pick another time.');

function isUniqueSlotViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed: appointments\.scheduled_at/.test(err.message);
}

/**
 * Correcting an erroneous No-Show (P8, Admin / SuperAdmin only). The only
 * correction is back to Confirmed, and only into a slot that is bookable
 * now (assertBookable: a real slot, in the future, not taken). A No-Show is
 * recorded after its slot ended, so the original time is normally gone: the
 * caller then picks a new time (`scheduledAt`, the same slot rules as a
 * reschedule) and the appointment becomes Confirmed there, in one step. The
 * original No-Show audit entry stays; this writes its own
 * 'appointment.no_show_corrected' entry. A second request finds the
 * appointment no longer No-Show and is refused without writing anything.
 */
export function correctNoShow(
  db: Database.Database,
  audit: AuditService,
  id: number,
  input: { reason: string; scheduledAt?: string; expectedScheduledAt?: string },
  actorId: number,
  tz: string,
): { appointment: AppointmentRecord; rescheduled: boolean } {
  return db.transaction(() => {
    const appt = getRecord(db, id);
    if (appt.status !== 'no_show') {
      throw new ApiError(
        409,
        'NOT_NO_SHOW',
        `This appointment is ${appt.status}, not No-Show. It may already have been corrected.`,
        { status: appt.status },
      );
    }
    if (input.expectedScheduledAt !== undefined && new Date(input.expectedScheduledAt).toISOString() !== appt.scheduled_at) {
      throw new ApiError(409, 'APPOINTMENT_CHANGED', 'This appointment was changed by someone else. Review it and try again.');
    }
    assertPatientBookable(db, appt);
    const target = input.scheduledAt ?? appt.scheduled_at;
    let when: Date;
    try {
      when = assertBookable(db, tz, target, id);
    } catch (err) {
      if (input.scheduledAt === undefined && err instanceof ApiError) {
        throw new ApiError(
          409,
          'ORIGINAL_SLOT_UNAVAILABLE',
          'The original time has passed or is taken, so it cannot be confirmed again. Choose a new time.',
          { reason: err.code },
        );
      }
      throw err;
    }
    const rescheduled = when.toISOString() !== appt.scheduled_at;
    try {
      db.prepare(
        `UPDATE appointments SET status = 'confirmed', handled_by = ?, scheduled_at = ?, ends_at = ?, updated_at = datetime('now')
         WHERE id = ? AND status = 'no_show'`,
      ).run(actorId, when.toISOString(), new Date(when.getTime() + SLOT_MS).toISOString(), id);
    } catch (err) {
      if (isUniqueSlotViolation(err)) throw slotTaken();
      throw err;
    }
    const updated = getRecord(db, id);
    audit.log({
      actorId,
      action: 'appointment.no_show_corrected',
      entityType: 'appointment',
      entityId: id,
      details: {
        from: 'no_show',
        to: 'confirmed',
        reason: input.reason.trim(),
        previousScheduledAt: appt.scheduled_at,
        scheduledAt: updated.scheduled_at,
        rescheduled,
      },
    });
    return { appointment: updated, rescheduled };
  })();
}

/* ----------------------------------------------------------------- list --- */

export interface ListOptions {
  q?: string;
  status?: AppointmentStatus;
  /** UTC bounds of one clinic calendar day (lib/clinicTime clinicDayRange). */
  range?: UtcRange;
  sort: 'date' | 'name' | 'code';
  page: number;
  pageSize: number;
  /** Only this patient's rows (patient viewers; staff Patient Record card). */
  patientId?: number;
  /** Upcoming (scheduled at/after `at`, soonest first) or past (before `at`, latest first). */
  split?: { at: string; side: 'upcoming' | 'past' };
  /** Staff caller: rows keep staff notes and the linked screening even when
   *  filtered to one patient. Without it, a patient filter means a patient viewer. */
  staffView?: boolean;
  /** Include each row's linked screening (clinical staff). Default: staff rows do. */
  withScreening?: boolean;
}

export function listAppointments(db: Database.Database, opts: ListOptions, now = new Date()) {
  const where: string[] = ['p.deleted_at IS NULL'];
  const params: Record<string, unknown> = { now: now.toISOString() };
  if (opts.patientId !== undefined) {
    where.push('a.patient_id = @patientId');
    params.patientId = opts.patientId;
  }
  if (opts.status) {
    where.push('a.status = @status');
    params.status = opts.status;
  }
  if (opts.range) {
    // Stored as ISO UTC; datetime() normalises it to the bounds' format.
    where.push('datetime(a.scheduled_at) >= @rangeStart AND datetime(a.scheduled_at) < @rangeEnd');
    params.rangeStart = opts.range.start;
    params.rangeEnd = opts.range.end;
  }
  if (opts.split) {
    where.push(
      opts.split.side === 'upcoming' ? 'datetime(a.scheduled_at) >= @splitAt' : 'datetime(a.scheduled_at) < @splitAt',
    );
    params.splitAt = opts.split.at;
  }
  if (opts.q) {
    where.push(`(p.full_name LIKE @q ESCAPE '\\' OR p.patient_code LIKE @q ESCAPE '\\')`);
    params.q = `%${opts.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  // Date: one day reads as a queue (earliest first); across all days,
  // upcoming first (soonest at the top), then past (most recent first).
  const order =
    opts.sort === 'name'
      ? 'p.full_name COLLATE NOCASE ASC, a.scheduled_at ASC'
      : opts.sort === 'code'
        ? 'p.patient_code ASC, a.scheduled_at ASC'
        : opts.split
          ? opts.split.side === 'upcoming'
            ? 'a.scheduled_at ASC'
            : 'a.scheduled_at DESC'
          : opts.range
            ? 'a.scheduled_at ASC'
          : `CASE WHEN a.scheduled_at >= @now THEN 0 ELSE 1 END,
           CASE WHEN a.scheduled_at >= @now THEN a.scheduled_at END ASC,
           a.scheduled_at DESC`;
  const total = (
    db
      .prepare(`SELECT count(*) AS n FROM appointments a JOIN patients p ON p.id = a.patient_id ${whereSql}`)
      .get(params) as { n: number }
  ).n;
  const rows = db
    .prepare(`${SELECT_JOINED} ${whereSql} ORDER BY ${order}, a.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: opts.pageSize, offset: (opts.page - 1) * opts.pageSize }) as JoinedRow[];
  return {
    appointments: rows.map((r) => {
      const forPatient = opts.patientId !== undefined && !opts.staffView;
      return toPublic(db, r, forPatient, opts.withScreening ?? !forPatient);
    }),
    total,
    page: opts.page,
    pageSize: opts.pageSize,
  };
}

/* ------------------------------------------------------------ screening --- */

/**
 * Starting a screening from an appointment (POST /api/screenings with
 * appointmentId). Called inside the route's write transaction. The
 * appointment must:
 *  - exist (404) and belong to the screened patient (409 APPOINTMENT_PATIENT_MISMATCH);
 *  - be Confirmed. A Pending request is confirmed first, explicitly, with the
 *    normal staff action (409 APPOINTMENT_NOT_CONFIRMED); Completed, Declined
 *    and Cancelled appointments take no new screening (409 APPOINTMENT_CLOSED);
 *  - have no live screening yet (409 APPOINTMENT_HAS_SCREENING, details.screeningId).
 * Starting never changes the appointment's status.
 */
export function assertScreenableAppointment(db: Database.Database, appointmentId: number, patientId: number): AppointmentRecord {
  const appt = db.prepare(`SELECT * FROM appointments WHERE id = ?`).get(appointmentId) as AppointmentRecord | undefined;
  if (!appt) throw Errors.notFound('Appointment');
  if (appt.patient_id !== patientId) {
    throw new ApiError(409, 'APPOINTMENT_PATIENT_MISMATCH', 'This appointment belongs to a different patient.');
  }
  if (appt.status === 'pending') {
    throw new ApiError(
      409,
      'APPOINTMENT_NOT_CONFIRMED',
      'Confirm this appointment before starting its screening.',
    );
  }
  if (appt.status !== 'confirmed') {
    throw new ApiError(
      409,
      'APPOINTMENT_CLOSED',
      `This appointment is ${appt.status}. Start a walk-in screening instead if the patient needs one.`,
      { status: appt.status },
    );
  }
  const existing = linkedScreening(db, appt.id);
  if (existing) throw appointmentHasScreening(existing.id);
  return appt;
}

export const appointmentHasScreening = (screeningId: number | null) =>
  new ApiError(409, 'APPOINTMENT_HAS_SCREENING', 'A screening has already been started for this appointment.', {
    screeningId,
  });

/* --------------------------------------------------------------- writes --- */

export function createAppointment(
  db: Database.Database,
  audit: AuditService,
  input: {
    patientId: number;
    start: string;
    notes?: string;
    clientUuid?: string;
    actorId: number;
    tz: string;
    /** Staff booking confirmed at once (the caller checked appointments.review).
     *  The slot rules are the same as for a request. */
    confirm?: boolean;
  },
): { appointment: AppointmentRecord; created: boolean } {
  // Same idempotency key = same booking (double click, retry after a dropped response).
  if (input.clientUuid) {
    const existing = db.prepare(`SELECT * FROM appointments WHERE client_uuid = ?`).get(input.clientUuid) as
      | AppointmentRecord
      | undefined;
    if (existing) {
      if (existing.patient_id !== input.patientId) throw Errors.conflict('This booking request was already used.');
      return { appointment: existing, created: false };
    }
  }
  const when = assertBookable(db, input.tz, input.start);
  let id: number;
  try {
    id = Number(
      db
        .prepare(
          `INSERT INTO appointments (patient_id, scheduled_at, ends_at, status, notes, created_by, client_uuid, handled_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.patientId,
          when.toISOString(),
          new Date(when.getTime() + SLOT_MS).toISOString(),
          input.confirm ? 'confirmed' : 'pending',
          input.notes?.trim() || null,
          input.actorId,
          input.clientUuid ?? null,
          input.confirm ? input.actorId : null,
        ).lastInsertRowid,
    );
  } catch (err) {
    if (isUniqueSlotViolation(err)) throw slotTaken();
    throw err;
  }
  audit.log({
    actorId: input.actorId,
    action: 'appointment.booked',
    entityType: 'appointment',
    entityId: id,
    details: { scheduledAt: when.toISOString(), status: input.confirm ? 'confirmed' : 'pending' },
  });
  return { appointment: getRecord(db, id), created: true };
}

/** Patient cancel (own, Pending/Confirmed only) — staff use updateAppointment. */
export function cancelOwnAppointment(
  db: Database.Database,
  audit: AuditService,
  id: number,
  patientId: number,
  actorId: number,
): AppointmentRecord {
  const appt = getRecord(db, id);
  if (appt.patient_id !== patientId) throw Errors.notFound('Appointment');
  if (!ACTIVE.includes(appt.status)) throw Errors.conflict('This appointment can no longer be cancelled.');
  db.prepare(`UPDATE appointments SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`).run(id);
  audit.log({
    actorId,
    action: 'appointment.cancelled',
    entityType: 'appointment',
    entityId: id,
    details: { from: appt.status, by: 'patient' },
  });
  return getRecord(db, id);
}

/** Staff: change status, reschedule, or edit notes.
 *
 * Rescheduling (audit M7b) keeps the patient and the status; only the slot
 * moves. Rules, all checked inside one transaction:
 *  - only Pending / Confirmed appointments, and not for a deleted record;
 *  - the target must be a future CLINIC_TIMEZONE slot that no other active
 *    booking holds (the partial unique index is the final guard);
 *  - the appointment's own current slot is a no-op, not a change — so a
 *    repeated submission (double click, retry after a dropped response)
 *    returns the moved appointment without a second audit entry or event;
 *  - `expectedScheduledAt` is the slot the caller saw. If the appointment has
 *    moved since (another staff member), the request is refused with
 *    APPOINTMENT_CHANGED instead of silently overwriting their change.
 * `changed` is false when nothing was written (the route then emits nothing). */
export function updateAppointment(
  db: Database.Database,
  audit: AuditService,
  id: number,
  changes: {
    status?: AppointmentStatus;
    scheduledAt?: string;
    notes?: string | null;
    expectedScheduledAt?: string;
    /** No-Show only: why, kept in the audit entry (never sent to the patient). */
    reason?: string;
  },
  actorId: number,
  tz: string,
): { appointment: AppointmentRecord; changed: boolean; rescheduled: boolean } {
  return db.transaction(() => {
    const appt = getRecord(db, id);
    const sets: string[] = [];
    const params: unknown[] = [];

    if (changes.status && changes.status !== appt.status) {
      if (!TRANSITIONS[appt.status].includes(changes.status)) {
        throw Errors.conflict(`A ${appt.status} appointment cannot be marked ${changes.status}.`);
      }
      if (changes.status === 'confirmed') assertConfirmable(db, appt);
      if (changes.status === 'completed') assertCompletable(db, appt);
      if (changes.status === 'no_show') assertNoShowable(db, appt);
      sets.push('status = ?', 'handled_by = ?');
      params.push(changes.status, actorId);
    }
    let rescheduled = false;
    if (changes.scheduledAt !== undefined) {
      if (!ACTIVE.includes(appt.status)) {
        throw new ApiError(
          409,
          'NOT_RESCHEDULABLE',
          `This appointment is ${appt.status} and can no longer be rescheduled. Only Pending or Confirmed appointments can be rescheduled.`,
        );
      }
      const patient = db.prepare(`SELECT deleted_at FROM patients WHERE id = ?`).get(appt.patient_id) as
        | { deleted_at: string | null }
        | undefined;
      if (!patient || patient.deleted_at) throw Errors.notFound('Appointment');
      const requested = new Date(changes.scheduledAt);
      if (Number.isNaN(requested.getTime())) throw new ApiError(400, 'VALIDATION', 'Pick a valid appointment time');
      // Already in that slot: nothing to move (same slot, or a repeat of a move that already happened).
      if (requested.toISOString() !== appt.scheduled_at) {
        if (changes.expectedScheduledAt !== undefined) {
          const expected = new Date(changes.expectedScheduledAt);
          if (Number.isNaN(expected.getTime()) || expected.toISOString() !== appt.scheduled_at) {
            throw new ApiError(
              409,
              'APPOINTMENT_CHANGED',
              'This appointment was changed by someone else. Review the current time and try again.',
            );
          }
        }
        const when = assertBookable(db, tz, changes.scheduledAt, id);
        sets.push('scheduled_at = ?', 'ends_at = ?');
        params.push(when.toISOString(), new Date(when.getTime() + SLOT_MS).toISOString());
        rescheduled = true;
      }
    }
    if (changes.notes !== undefined) {
      sets.push('notes = ?');
      params.push(changes.notes?.trim() || null);
    }
    if (sets.length === 0) return { appointment: appt, changed: false, rescheduled: false };

    try {
      db.prepare(`UPDATE appointments SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...params, id);
    } catch (err) {
      if (isUniqueSlotViolation(err)) throw slotTaken();
      throw err;
    }
    const updated = getRecord(db, id);
    audit.log({
      actorId,
      action: rescheduled ? 'appointment.rescheduled' : 'appointment.updated',
      entityType: 'appointment',
      entityId: id,
      details: {
        ...(updated.status !== appt.status ? { from: appt.status, to: updated.status } : {}),
        ...(rescheduled ? { previousScheduledAt: appt.scheduled_at, scheduledAt: updated.scheduled_at } : {}),
        ...(changes.notes !== undefined ? { notesChanged: true } : {}),
        ...(updated.status === 'no_show' && appt.status !== 'no_show' && changes.reason?.trim()
          ? { reason: changes.reason.trim() }
          : {}),
      },
    });
    return { appointment: updated, changed: true, rescheduled };
  })();
}

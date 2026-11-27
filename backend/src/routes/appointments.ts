import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { patientIdFromPublic } from '../lib/publicIds.js';
import { clinicDate, clinicDayRange, isCalendarDate } from '../lib/clinicTime.js';
import type { AuditService } from '../services/auditService.js';
import { assertCanViewPatient, PATIENT_ID_PENDING_MESSAGE } from '../services/patientService.js';
import {
  cancelOwnAppointment,
  createAppointment,
  getAppointment,
  listAppointments,
  listSlots,
  ownPatient,
  updateAppointment,
  type AppointmentStatus,
} from '../services/appointmentService.js';
import { emitAppointmentUpdate } from '../socket/appointmentEvents.js';

const STATUSES = ['pending', 'confirmed', 'completed', 'declined', 'cancelled'] as const;
const STAFF_ROLES = ['superadmin', 'admin', 'healthworker'];

const listQuerySchema = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(STATUSES).optional(),
  /** One clinic calendar day: 'today' (resolved on the server in CLINIC_TIMEZONE,
   *  never the browser's zone) or "YYYY-MM-DD". Omitted = every day. */
  date: z.union([z.literal('today'), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')]).optional(),
  /** One patient's appointments (the patient's UUID; staff Patient Record card). */
  patientId: z.string().max(64).optional(),
  /** Split at the start of the clinic's current day (CLINIC_TIMEZONE):
   *  'upcoming' = today and later (soonest first), 'past' = earlier days (latest first). */
  when: z.enum(['upcoming', 'past']).optional(),
  sort: z.enum(['date', 'name', 'code']).default('date'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const slotsQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
});

const createSchema = z.object({
  start: z.string().datetime({ offset: true, message: 'Pick a valid appointment time' }),
  /** Staff only (walk-in / phone booking): the patient's UUID. */
  patientId: z.string().optional(),
  notes: z.string().max(500).optional(),
  /** Idempotency key: resending the same booking returns the first one. */
  clientUuid: z.string().uuid().optional(),
});

const updateSchema = z
  .object({
    status: z.enum(STATUSES).optional(),
    scheduledAt: z.string().datetime({ offset: true }).optional(),
    notes: z.string().max(500).nullable().optional(),
    /** Reschedule only: the slot the caller last saw. A different current slot
     *  means someone else moved it first (409 APPOINTMENT_CHANGED). */
    expectedScheduledAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine((v) => v.status !== undefined || v.scheduledAt !== undefined || v.notes !== undefined, {
    message: 'Nothing to update',
  });

function parseId(value: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'VALIDATION', 'Invalid appointment id');
  return id;
}

/**
 * Appointments (docs/architecture.md §4). One table, one API for both portals:
 *  - patients see and book only their own appointments (patient portal);
 *  - operators see all, and confirm/decline/complete/cancel/reschedule.
 * Every write emits `appointment:update` so open pages refresh live.
 */
export function createAppointmentsRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireAuth, requireRole, requirePortal } = createAuthMiddleware(db, config);
  const staffOnly: RequestHandler[] = [requireRole(...STAFF_ROLES), requirePortal('admin', 'healthworker')];
  const isPatient = (role: string) => role === 'patient';

  router.get('/', requireAuth, validate(listQuerySchema, 'query'), (req, res) => {
    const { date, patientId: patientParam, when, ...query } = req.query as unknown as z.infer<typeof listQuerySchema>;
    const user = req.user!;
    const tz = config.CLINIC_TIMEZONE;
    const clinicToday = clinicDate(tz);
    const day = date === 'today' ? clinicToday : date;
    if (day !== undefined && !isCalendarDate(day)) throw new ApiError(400, 'VALIDATION', 'Pick a valid date');
    const range = day !== undefined ? clinicDayRange(tz, day) : undefined;
    // Upcoming / past split at the clinic's midnight, so today's visits stay "upcoming" all day.
    const split = when ? { at: clinicDayRange(tz, clinicToday).start, side: when } : undefined;
    // `date` echoes the resolved day (null = all days); `clinicToday` lets the page label "Today".
    const meta = { date: day ?? null, clinicToday, timeZone: tz };
    if (isPatient(user.role)) {
      const own = ownPatient(db, user.id);
      // A patient may name only their own record (403 otherwise), never another's.
      if (patientParam !== undefined) assertCanViewPatient(db, patientIdFromPublic(db, patientParam), user);
      res.json({ ...listAppointments(db, { ...query, range, split, patientId: own.id }), ...meta });
      return;
    }
    if (!STAFF_ROLES.includes(user.role)) throw Errors.forbidden();
    // Patient Record card: one patient's appointments (same record access rule as GET /api/patients/:id).
    // Read-only — nothing is audited or changed by listing them.
    const patientId =
      patientParam !== undefined ? assertCanViewPatient(db, patientIdFromPublic(db, patientParam), user).id : undefined;
    res.json({ ...listAppointments(db, { ...query, range, split, patientId, staffView: true }), ...meta });
  });

  router.get('/slots', requireAuth, validate(slotsQuerySchema, 'query'), (req, res) => {
    const { date } = req.query as unknown as z.infer<typeof slotsQuerySchema>;
    // Slots are the clinic's wall-clock times (audit B2), whatever the server OS timezone.
    res.json({ slots: listSlots(db, config.CLINIC_TIMEZONE, date), timeZone: config.CLINIC_TIMEZONE });
  });

  /** Staff: one appointment (New Screening shows which appointment it belongs to). */
  router.get('/:id', ...staffOnly, (req, res) => {
    const appointment = getAppointment(db, parseId(req.params.id));
    if (!appointment) throw Errors.notFound('Appointment');
    res.json({ appointment });
  });

  router.post('/', requireAuth, validate(createSchema), (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const user = req.user!;
    let patientId: number;
    if (isPatient(user.role)) {
      if (req.portal !== 'patient') throw Errors.portalMismatch();
      const own = ownPatient(db, user.id);
      // Same rule the portal shows: booking opens once the Patient ID is issued.
      if (own.patient_code == null) throw new ApiError(403, 'PATIENT_ID_PENDING', PATIENT_ID_PENDING_MESSAGE);
      patientId = own.id;
    } else if (STAFF_ROLES.includes(user.role)) {
      if (!body.patientId) throw new ApiError(400, 'VALIDATION', 'Choose the patient for this appointment');
      patientId = patientIdFromPublic(db, body.patientId);
      // Staff booking (M7a): only a live record. A deleted one would hold a slot
      // nobody can see; an archived one is out of active care.
      const target = db.prepare(`SELECT status, deleted_at FROM patients WHERE id = ?`).get(patientId) as {
        status: string;
        deleted_at: string | null;
      };
      if (target.deleted_at) throw Errors.notFound('Patient');
      if (target.status === 'archived') {
        throw new ApiError(409, 'PATIENT_ARCHIVED', "This patient record is archived and can't be booked.");
      }
    } else {
      throw Errors.forbidden();
    }
    const { appointment, created } = createAppointment(db, audit, {
      patientId,
      start: body.start,
      notes: isPatient(user.role) ? undefined : body.notes,
      clientUuid: body.clientUuid,
      actorId: user.id,
      tz: config.CLINIC_TIMEZONE,
    });
    if (created) emitAppointmentUpdate(db, appointment, 'booked');
    res.status(created ? 201 : 200).json({ appointment: getAppointment(db, appointment.id, isPatient(user.role)) });
  });

  /** Patient: cancel own Pending/Confirmed appointment. */
  router.post('/:id/cancel', requireAuth, requirePortal('patient'), (req, res) => {
    const user = req.user!;
    if (!isPatient(user.role)) throw Errors.forbidden();
    const own = ownPatient(db, user.id);
    const appt = cancelOwnAppointment(db, audit, parseId(req.params.id), own.id, user.id);
    emitAppointmentUpdate(db, appt, 'cancelled');
    res.json({ appointment: getAppointment(db, appt.id, true) });
  });

  /** Staff: confirm / decline / complete / cancel, reschedule, notes. */
  router.patch('/:id', ...staffOnly, validate(updateSchema), (req, res) => {
    const body = req.body as {
      status?: AppointmentStatus;
      scheduledAt?: string;
      notes?: string | null;
      expectedScheduledAt?: string;
    };
    const { appointment: appt, changed, rescheduled } = updateAppointment(
      db,
      audit,
      parseId(req.params.id),
      body,
      req.user!.id,
      config.CLINIC_TIMEZONE,
    );
    // A no-op (same slot / repeated submission) changes nothing, so nobody needs to refresh.
    if (changed) {
      emitAppointmentUpdate(db, appt, rescheduled ? 'rescheduled' : appt.status === 'cancelled' ? 'cancelled' : 'updated');
    }
    res.json({ appointment: getAppointment(db, appt.id) });
  });

  return router;
}

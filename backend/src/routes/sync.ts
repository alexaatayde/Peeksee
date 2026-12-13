import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { can } from '../lib/permissions.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { patientUuidOf, publicPatient } from '../lib/publicIds.js';
import { assertCanViewPatient, PatientVersionConflict, updatePatient, type PatientRow } from '../services/patientService.js';
import { ApiError } from '../lib/ApiError.js';

/**
 * Offline sync (Increment 4, audit M3): applies queued client writes idempotently.
 *  - Every write carries a client UUID (idempotency key).
 *  - Patient create: applied once; replays return the existing row.
 *  - Patient update: applied once (the audit row's unique client_uuid marks
 *    it applied, so a replay after a lost response is not a false conflict).
 *    It goes through the online edit's service (updatePatient: same email
 *    uniqueness, access rule and audit) as a compare-and-set on
 *    patients.version (migration 022, audit M3.1), so even an edit made in
 *    the same second is never overwritten and no clock is trusted. A write
 *    without `baseVersion` (queued before M3.1) is never applied blindly: it
 *    comes back as VERSION_UNKNOWN for review. Conflicts are reported with a
 *    `code` and the server's current version, and audited.
 *  - Each write is validated on its own, so one bad write can't block the
 *    rest of the queue. Every refusal carries a `code` the UI can explain.
 *  - Screenings/audit remain append-only and are never accepted as offline
 *    overwrites.
 */

const patientDataSchema = z.object({
  // The patient's public UUID (integers are internal and never accepted).
  id: z.string().uuid().optional(),
  fullName: z.string().min(2).max(120).optional(),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  gender: z.enum(['male', 'female', 'other', 'unspecified']).optional(),
  phone: z.string().max(40).optional(),
  email: z.string().email().max(120).optional(),
  address: z.string().max(300).optional(),
});

const clientUuidSchema = z.string().min(8).max(64);

const writeSchema = z.object({
  clientUuid: clientUuidSchema,
  op: z.enum(['patient_create', 'patient_update']),
  data: patientDataSchema,
  /** Client timestamp of the offline change (ISO 8601). */
  updatedAt: z.string().min(1).max(40),
  /** patient_update: the record version (patients.version) the worker edited. */
  baseVersion: z.number().int().positive().optional(),
  /** M3-era writes: a one-second timestamp. Accepted but not trusted (see applyPatientUpdate). */
  baseUpdatedAt: z.string().min(1).max(40).optional(),
});

/** Envelope only: each write is validated separately (see above). */
const syncSchema = z.object({
  writes: z.array(z.object({ clientUuid: clientUuidSchema }).passthrough()).max(100),
});

const discardSchema = z
  .object({
    clientUuid: clientUuidSchema,
    op: z.enum(['patient_create', 'patient_update']),
    /** Patient UUID for an edit; absent for a registration that never synced. */
    patientId: z.string().uuid().optional(),
    reason: z.enum(['conflict', 'failed', 'pending']),
  })
  .strict();

/**
 * Queued changes the device can't open or that outlived the retention
 * period (audit M3.1). Only ids leave the device, never patient data.
 */
const purgeSchema = z
  .object({
    reason: z.enum(['retention', 'unrecoverable']),
    entries: z
      .array(z.object({ clientUuid: clientUuidSchema, ownerId: z.number().int().positive().nullable() }).strict())
      .min(1)
      .max(100),
  })
  .strict();

/** Why a write was not applied (shown to staff; never contains patient data). */
export type SyncErrorCode = 'CONFLICT' | 'VERSION_UNKNOWN' | 'INVALID' | 'INCOMPLETE' | 'DUPLICATE_EMAIL' | 'NOT_FOUND' | 'FORBIDDEN';

function refused(clientUuid: string, code: SyncErrorCode, error: string, extra: Record<string, unknown> = {}) {
  return { clientUuid, ok: false, code, error, ...extra };
}

/** SQLite stores 'YYYY-MM-DD HH:MM:SS' (UTC); compare everything as ISO. */
function toIso(value: string): string {
  return value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
}

const SYNC_ROLES = ['superadmin', 'admin', 'healthworker'];

export function createSyncRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  // Same gate as online patient writes: staff roles signed in to a staff portal.
  const syncGuard = [requireRole(...SYNC_ROLES), requirePortal('admin', 'healthworker')];

  router.post('/', ...syncGuard, validate(syncSchema), (req, res) => {
    const body = req.body as z.infer<typeof syncSchema>;
    const actorId = req.user!.id;
    const results: Record<string, unknown>[] = [];

    for (const raw of body.writes) {
      const parsed = writeSchema.safeParse(raw);
      if (!parsed.success) {
        results.push(refused(raw.clientUuid, 'INVALID', 'This change has invalid or unsupported data'));
        continue;
      }
      const write = parsed.data;
      // Same capabilities as the online routes (P3): registering and editing
      // patients is front-desk work. A refused write stays in the device queue.
      if (!can(req.user!, write.op === 'patient_create' ? 'patients.register' : 'patients.edit')) {
        results.push(refused(write.clientUuid, 'FORBIDDEN', 'Your clinic role cannot make this change'));
        continue;
      }
      if (write.op === 'patient_create') {
        results.push(applyPatientCreate(db, audit, write, actorId));
      } else {
        results.push(applyPatientUpdate(db, audit, write, actorId, req.user!.role));
      }
    }

    // Refresh the operator's patient list so badges can flip to Synced.
    const patients = db
      .prepare(
        `SELECT * FROM patients WHERE deleted_at IS NULL
         ORDER BY updated_at DESC, id DESC LIMIT 200`,
      )
      .all() as PatientRow[];
    res.json({ results, patients: patients.map((p) => publicPatient(p)) });
  });

  /**
   * Records that staff discarded a queued offline change after reviewing it.
   * The client only deletes its copy once this audit row is written, so a
   * discard is never silent. No patient data is sent or stored.
   */
  router.post('/discard', ...syncGuard, validate(discardSchema), (req, res) => {
    const body = req.body as z.infer<typeof discardSchema>;
    const patient = body.patientId
      ? (db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(body.patientId) as { id: number } | undefined)
      : undefined;
    audit.log({
      actorId: req.user!.id,
      action: 'sync.write_discarded',
      entityType: 'patient',
      entityId: patient?.id,
      details: { clientUuid: body.clientUuid, op: body.op, reason: body.reason },
    });
    res.json({ ok: true });
  });

  /**
   * Records the removal of queued changes this device can't send: ones saved
   * under a key that no longer opens (password reset), or other accounts'
   * changes past the retention period. The client deletes them only after
   * this audit row exists.
   */
  router.post('/purge', ...syncGuard, validate(purgeSchema), (req, res) => {
    const body = req.body as z.infer<typeof purgeSchema>;
    audit.log({
      actorId: req.user!.id,
      action: 'sync.queue_purged',
      entityType: 'sync',
      details: { reason: body.reason, count: body.entries.length, entries: body.entries },
    });
    res.json({ ok: true });
  });

  return router;
}

function applyPatientCreate(
  db: Database.Database,
  audit: AuditService,
  write: z.infer<typeof writeSchema>,
  actorId: number,
): Record<string, unknown> {
  // Idempotency: a replayed write returns the existing row unchanged.
  const existing = db
    .prepare(`SELECT * FROM patients WHERE client_uuid = ?`)
    .get(write.clientUuid) as { id: number; uuid: string } | undefined;
  if (existing) {
    return { clientUuid: write.clientUuid, ok: true, patientId: existing.uuid, replayed: true };
  }

  const data = write.data;
  if (!data.fullName || !data.dob || !data.gender) {
    return refused(write.clientUuid, 'INCOMPLETE', 'Patient registration is incomplete');
  }
  const emailExists =
    data.email &&
    db.prepare(`SELECT 1 FROM patients WHERE email = ? COLLATE NOCASE AND deleted_at IS NULL LIMIT 1`).get(data.email);
  if (emailExists) {
    return refused(write.clientUuid, 'DUPLICATE_EMAIL', 'A patient with this email already exists');
  }

  const result = db
    .prepare(
      `INSERT INTO patients (full_name, dob, gender, phone, email, address, status, created_by, updated_by, client_uuid, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    )
    .run(
      data.fullName,
      data.dob,
      data.gender,
      data.phone ?? null,
      data.email ?? null,
      data.address ?? null,
      actorId,
      actorId,
      write.clientUuid,
      write.updatedAt,
    );
  const patientId = Number(result.lastInsertRowid);
  audit.log({
    actorId,
    action: 'patient.created_offline',
    entityType: 'patient',
    entityId: patientId,
    details: { clientUuid: write.clientUuid },
  });
  return { clientUuid: write.clientUuid, ok: true, patientId: patientUuidOf(db, patientId) };
}

function applyPatientUpdate(
  db: Database.Database,
  audit: AuditService,
  write: z.infer<typeof writeSchema>,
  actorId: number,
  actorRole: string,
): Record<string, unknown> {
  // Idempotency: this edit was already applied (its audit row holds the
  // client UUID, UNIQUE). A replay after a lost response is a success.
  const applied = db
    .prepare(`SELECT entity_id FROM audit_logs WHERE client_uuid = ? AND action = 'patient.updated_offline'`)
    .get(write.clientUuid) as { entity_id: number } | undefined;
  if (applied) {
    return { clientUuid: write.clientUuid, ok: true, patientId: patientUuidOf(db, applied.entity_id), replayed: true };
  }

  const row = (
    write.data.id
      ? db.prepare(`SELECT * FROM patients WHERE uuid = ? AND deleted_at IS NULL`).get(write.data.id)
      : db.prepare(`SELECT * FROM patients WHERE client_uuid = ? AND deleted_at IS NULL`).get(write.clientUuid)
  ) as PatientRow | undefined;
  if (!row) {
    return refused(write.clientUuid, 'NOT_FOUND', 'Patient not found');
  }
  // Same access rule as the online edit.
  assertCanViewPatient(db, row.id, { id: actorId, role: actorRole });

  const conflictOf = (current: PatientRow, code: 'CONFLICT' | 'VERSION_UNKNOWN', error: string) => {
    audit.log({
      actorId,
      action: 'patient.sync_conflict',
      entityType: 'patient',
      entityId: current.id,
      details: { clientUuid: write.clientUuid, code },
    });
    return refused(write.clientUuid, code, error, {
      conflict: true,
      patientId: current.uuid,
      serverVersion: current.version,
      serverUpdatedAt: toIso(current.updated_at),
    });
  };

  // Without a record version the edit's base can't be verified (writes
  // queued before M3.1 carried a one-second timestamp or nothing): it is
  // never applied blindly. Staff review it and re-base it on a version.
  if (write.baseVersion === undefined) {
    return conflictOf(row, 'VERSION_UNKNOWN', 'This offline edit was saved before record versions; review it before applying');
  }

  const { id: _id, ...fields } = write.data;
  try {
    db.transaction(() => {
      // The online edit's service: email uniqueness, columns, compare-and-set on version, audit.
      updatePatient(db, audit, row.id, fields, actorId, {
        expectedVersion: write.baseVersion,
        auditAction: 'patient.updated_offline',
        auditDetails: { clientUuid: write.clientUuid },
        auditClientUuid: write.clientUuid,
      });
    })();
  } catch (err) {
    if (err instanceof PatientVersionConflict) {
      return conflictOf(err.current, 'CONFLICT', 'This record was changed on PeekSee after the offline edit');
    }
    if (err instanceof ApiError && err.status === 409) {
      return refused(write.clientUuid, 'DUPLICATE_EMAIL', 'A patient with this email already exists');
    }
    if (err instanceof ApiError && err.status === 404) {
      return refused(write.clientUuid, 'NOT_FOUND', 'Patient not found');
    }
    throw err;
  }
  return { clientUuid: write.clientUuid, ok: true, patientId: row.uuid };
}

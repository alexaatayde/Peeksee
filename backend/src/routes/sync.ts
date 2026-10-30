import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { patientUuidOf, publicPatient } from '../lib/publicIds.js';
import type { PatientRow } from '../services/patientService.js';

/**
 * Offline sync (Increment 4): applies queued client writes idempotently.
 *  - Every write carries a client UUID (idempotency key).
 *  - Patient create: applied once; replays return the existing row.
 *  - Patient update: last-write-wins by updated_at; when the server copy is
 *    newer, the write is NOT applied and the row is returned with a conflict
 *    flag (surfaced in the UI). Screenings/audit remain append-only and are
 *    never accepted as offline overwrites.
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

const writeSchema = z.object({
  clientUuid: z.string().min(8).max(64),
  op: z.enum(['patient_create', 'patient_update']),
  data: patientDataSchema,
  /** Client timestamp for last-write-wins comparison (ISO 8601). */
  updatedAt: z.string().min(1).max(40),
});

const syncSchema = z.object({
  writes: z.array(writeSchema).max(100),
});

const SYNC_ROLES = ['superadmin', 'admin', 'healthworker'];

export function createSyncRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireRole } = createAuthMiddleware(db, config);

  router.post('/', requireRole(...SYNC_ROLES), validate(syncSchema), (req, res) => {
    const body = req.body as z.infer<typeof syncSchema>;
    const actorId = req.user!.id;
    const results: Record<string, unknown>[] = [];

    for (const write of body.writes) {
      if (write.op === 'patient_create') {
        results.push(applyPatientCreate(db, audit, write, actorId));
      } else {
        results.push(applyPatientUpdate(db, audit, write, actorId));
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
    return { clientUuid: write.clientUuid, ok: false, error: 'Patient registration is incomplete' };
  }
  const emailExists =
    data.email &&
    db.prepare(`SELECT 1 FROM patients WHERE email = ? COLLATE NOCASE AND deleted_at IS NULL LIMIT 1`).get(data.email);
  if (emailExists) {
    return { clientUuid: write.clientUuid, ok: false, error: 'A patient with this email already exists' };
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
): Record<string, unknown> {
  const row = (
    write.data.id
      ? db.prepare(`SELECT * FROM patients WHERE uuid = ? AND deleted_at IS NULL`).get(write.data.id)
      : db.prepare(`SELECT * FROM patients WHERE client_uuid = ?`).get(write.clientUuid)
  ) as
    | {
        id: number;
        uuid: string;
        full_name: string;
        dob: string;
        gender: string;
        phone: string | null;
        email: string | null;
        address: string | null;
        updated_at: string;
        client_uuid: string | null;
      }
    | undefined;
  if (!row) {
    return { clientUuid: write.clientUuid, ok: false, error: 'Patient not found' };
  }

  // Last-write-wins: the newer updated_at wins. A server copy that changed
  // after the offline edit is a conflict — reported, never overwritten.
  // SQLite stores 'YYYY-MM-DD HH:MM:SS' (UTC); normalize to ISO before the
  // string comparison so both sides use the same format.
  const serverIso = row.updated_at.includes('T') ? row.updated_at : `${row.updated_at.replace(' ', 'T')}Z`;
  if (serverIso > write.updatedAt) {
    return { clientUuid: write.clientUuid, ok: false, conflict: true, patientId: row.uuid };
  }

  const data = write.data;
  db.prepare(
    `UPDATE patients
     SET full_name = ?, dob = ?, gender = ?, phone = ?, email = ?, address = ?,
         updated_by = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    data.fullName ?? row.full_name,
    data.dob ?? row.dob,
    data.gender ?? row.gender,
    data.phone ?? row.phone,
    data.email ?? row.email,
    data.address ?? row.address,
    actorId,
    write.updatedAt,
    row.id,
  );
  audit.log({
    actorId,
    action: 'patient.updated_offline',
    entityType: 'patient',
    entityId: row.id,
    details: { clientUuid: write.clientUuid },
  });
  return { clientUuid: write.clientUuid, ok: true, patientId: row.uuid };
}


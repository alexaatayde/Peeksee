import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { Errors } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';

/**
 * Facilities (SuperAdmin Phase 2).
 *  - GET  /api/facilities       public: active facilities for the sign-up select
 *                               ({ code, name, type }); a SuperAdmin session gets
 *                               every facility with contact, status and counts.
 *  - POST /api/facilities       SuperAdmin: add a facility.
 *  - PATCH /api/facilities/:id  SuperAdmin: edit / deactivate / reactivate.
 * Facilities are never deleted: users and the audit trail point at them.
 */

const CODE = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{2,8}$/, 'Use 2–8 letters or digits (e.g. RHU3)'));

const createSchema = z
  .object({
    name: z.string().trim().min(2, 'Enter the facility name').max(120),
    code: CODE,
    type: z.enum(['rhu', 'bhs']).default('rhu'),
    address: z.string().trim().max(200).optional(),
    phone: z.string().trim().max(40).optional(),
  })
  .strict();

const patchSchema = z
  .object({
    name: z.string().trim().min(2, 'Enter the facility name').max(120).optional(),
    code: CODE.optional(),
    type: z.enum(['rhu', 'bhs']).optional(),
    address: z.string().trim().max(200).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    status: z.enum(['active', 'inactive']).optional(),
  })
  .strict();

interface FacilityRow {
  id: number;
  code: string;
  name: string;
  type: string;
  address: string | null;
  phone: string | null;
  status: string;
}

/** Empty strings from the form are stored as NULL. */
const orNull = (v: string | null | undefined): string | null => (v ? v : null);

export function createFacilitiesRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  const find = (id: number) => db.prepare(`SELECT * FROM facilities WHERE id = ?`).get(id) as FacilityRow | undefined;
  // Staff assigned to the facility, and patients registered by its staff
  // (patients carry no facility of their own).
  const counts = db.prepare(
    `SELECT
       (SELECT count(*) FROM users WHERE facility_id = @id AND role IN ('superadmin', 'admin', 'healthworker')) AS users,
       (SELECT count(*) FROM users WHERE facility_id = @id AND role IN ('superadmin', 'admin', 'healthworker') AND status = 'active') AS activeUsers,
       (SELECT count(*) FROM patients p JOIN users c ON c.id = p.created_by
          WHERE c.facility_id = @id AND p.deleted_at IS NULL) AS patients`,
  );
  const withCounts = (f: FacilityRow) => {
    const c = counts.get({ id: f.id }) as { users: number; activeUsers: number; patients: number };
    return {
      id: f.id,
      code: f.code,
      name: f.name,
      type: f.type,
      address: f.address,
      phone: f.phone,
      status: f.status,
      users: c.users,
      activeUsers: c.activeUsers,
      patients: c.patients,
    };
  };

  router.get('/', (req, res) => {
    if (req.user?.role === 'superadmin') {
      const rows = db.prepare(`SELECT * FROM facilities ORDER BY status = 'inactive', name COLLATE NOCASE`).all() as FacilityRow[];
      res.json({ facilities: rows.map(withCounts) });
      return;
    }
    const rows = db.prepare(`SELECT code, name, type FROM facilities WHERE status = 'active' ORDER BY name`).all();
    res.json({ facilities: rows });
  });

  router.post('/', ...superadminOnly, validate(createSchema), (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    if (db.prepare(`SELECT 1 FROM facilities WHERE code = ? COLLATE NOCASE`).get(body.code)) {
      throw Errors.conflict('A facility with this code already exists');
    }
    const result = db
      .prepare(
        `INSERT INTO facilities (code, name, type, address, phone, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', datetime('now'), datetime('now'))`,
      )
      .run(body.code, body.name, body.type, orNull(body.address), orNull(body.phone));
    const id = Number(result.lastInsertRowid);
    audit.log({ actorId: req.user!.id, action: 'facility.created', entityType: 'facility', entityId: id, details: { code: body.code } });
    res.status(201).json({ facility: withCounts(find(id)!) });
  });

  router.patch('/:id', ...superadminOnly, validate(patchSchema), (req, res) => {
    const id = Number(req.params.id);
    const facility = Number.isInteger(id) && id > 0 ? find(id) : undefined;
    if (!facility) throw Errors.notFound('Facility');
    const body = req.body as z.infer<typeof patchSchema>;
    const c = counts.get({ id }) as { users: number; activeUsers: number; patients: number };

    if (body.code && body.code !== facility.code) {
      // The code identifies the facility on records and printouts; freeze it once in use.
      if (c.users > 0 || c.patients > 0) throw Errors.conflict("The code can't change once staff or patients belong to the facility");
      if (db.prepare(`SELECT 1 FROM facilities WHERE code = ? COLLATE NOCASE AND id != ?`).get(body.code, id)) {
        throw Errors.conflict('A facility with this code already exists');
      }
    }
    if (body.status === 'inactive' && facility.status !== 'inactive' && c.activeUsers > 0) {
      throw Errors.conflict(
        `Move or deactivate its ${c.activeUsers} active staff account${c.activeUsers === 1 ? '' : 's'} first`,
      );
    }

    const next = {
      name: body.name ?? facility.name,
      code: body.code ?? facility.code,
      type: body.type ?? facility.type,
      address: body.address !== undefined ? orNull(body.address) : facility.address,
      phone: body.phone !== undefined ? orNull(body.phone) : facility.phone,
      status: body.status ?? facility.status,
    };
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== facility[k]);
    if (changed.length > 0) {
      db.prepare(
        `UPDATE facilities SET name = ?, code = ?, type = ?, address = ?, phone = ?, status = ?, updated_at = datetime('now')
         WHERE id = ?`,
      ).run(next.name, next.code, next.type, next.address, next.phone, next.status, id);
      audit.log({
        actorId: req.user!.id,
        action: 'facility.updated',
        entityType: 'facility',
        entityId: id,
        details: { changed, ...(changed.includes('status') ? { status: next.status } : {}) },
      });
    }
    res.json({ facility: withCounts(find(id)!) });
  });

  return router;
}

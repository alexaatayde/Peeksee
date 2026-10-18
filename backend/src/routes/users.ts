import { Router } from 'express';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserById, toPublicUserResolved } from '../db/index.js';
import { hashPassword } from '../lib/argon.js';
import { Errors } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';

const createUserSchema = z.object({
  role: z.enum(['admin', 'healthworker']),
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(2).max(120),
  phone: z.string().max(40).optional(),
  facilityCode: z.string().max(40).optional(),
});

const listQuerySchema = z.object({
  q: z.string().max(120).optional(),
  role: z.enum(['superadmin', 'admin', 'healthworker', 'patient']).optional(),
  status: z.enum(['pending', 'active', 'disabled']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
});

const patchSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  phone: z.string().max(40).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

/** SuperAdmin user management: create Admins/Healthworkers directly, and
 *  approve/reject pending access requests (admin + healthworker) —
 *  all audit-logged. */
export function createUsersRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  // Operator route group (portal-bound on top of the role checks).
  const superadminOnly: RequestHandler[] = [requireRole('superadmin'), requirePortal('admin', 'healthworker')];

  router.get('/', ...superadminOnly, validate(listQuerySchema, 'query'), (req, res) => {
    const query = req.query as unknown as z.infer<typeof listQuerySchema>;
    const where: string[] = [];
    const args: unknown[] = [];
    if (query.q) {
      where.push(`(full_name LIKE ? COLLATE NOCASE OR email LIKE ? COLLATE NOCASE)`);
      const like = `%${query.q}%`;
      args.push(like, like);
    }
    if (query.role) {
      where.push('role = ?');
      args.push(query.role);
    }
    if (query.status) {
      where.push('status = ?');
      args.push(query.status);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (db.prepare(`SELECT count(*) AS n FROM users ${clause}`).get(...args) as { n: number }).n;
    const rows = db.prepare(`SELECT * FROM users ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(
      ...args,
      query.pageSize,
      (query.page - 1) * query.pageSize,
    ) as Parameters<typeof toPublicUserResolved>[1][];
    res.json({
      users: rows.map((row) => toPublicUserResolved(db, row)),
      total,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  /** SuperAdmin creates an Admin (or Healthworker) directly — pre-approved. */
  router.post('/', ...superadminOnly, validate(createUserSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createUserSchema>;
    const existing = db.prepare(`SELECT 1 FROM users WHERE email = ? COLLATE NOCASE`).get(body.email);
    if (existing) throw Errors.conflict('An account with this email already exists');

    let facilityId: number | null = null;
    if (body.facilityCode) {
      const f = db.prepare(`SELECT id FROM facilities WHERE code = ?`).get(body.facilityCode) as { id: number } | undefined;
      if (!f) {
        res.status(400).json({ error: { code: 'VALIDATION', message: 'Unknown facility code' } });
        return;
      }
      facilityId = f.id;
    }

    const passwordHash = await hashPassword(body.password);
    const result = db
      .prepare(
        `INSERT INTO users (email, password_hash, full_name, phone, role, status, facility_id)
         VALUES (?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(body.email, passwordHash, body.fullName, body.phone ?? null, body.role, facilityId);
    const id = Number(result.lastInsertRowid);
    audit.log({ actorId: req.user!.id, action: 'user.created', entityType: 'user', entityId: id, details: { role: body.role } });
    res.status(201).json({ user: toPublicUserResolved(db, findUserById(db, id)!) });
  }));

  /** Approve a pending access request (admin or healthworker). */
  router.post('/:id/approve', ...superadminOnly, (req, res) => {
    const user = findUserById(db, Number(req.params.id));
    if (!user) throw Errors.notFound('User');
    if (user.status !== 'pending') throw Errors.conflict('Only pending accounts can be approved');
    db.prepare(`UPDATE users SET status = 'active', updated_at = datetime('now') WHERE id = ?`).run(user.id);
    audit.log({
      actorId: req.user!.id,
      action: 'user.approved',
      entityType: 'user',
      entityId: user.id,
      details: { role: user.role },
    });
    res.json({ user: toPublicUserResolved(db, findUserById(db, user.id)!) });
  });

  /** Reject a pending access request. The row is kept (audit trail), marked disabled. */
  router.post('/:id/reject', ...superadminOnly, (req, res) => {
    const user = findUserById(db, Number(req.params.id));
    if (!user) throw Errors.notFound('User');
    if (user.status !== 'pending') throw Errors.conflict('Only pending accounts can be rejected');
    db.prepare(`UPDATE users SET status = 'disabled', updated_at = datetime('now') WHERE id = ?`).run(user.id);
    audit.log({
      actorId: req.user!.id,
      action: 'user.rejected',
      entityType: 'user',
      entityId: user.id,
      details: { role: user.role },
    });
    res.json({ user: toPublicUserResolved(db, findUserById(db, user.id)!) });
  });

  router.patch('/:id', ...superadminOnly, validate(patchSchema), (req, res) => {
    const user = findUserById(db, Number(req.params.id));
    if (!user) throw Errors.notFound('User');
    const body = req.body as z.infer<typeof patchSchema>;
    db.prepare(
      `UPDATE users SET full_name = ?, phone = ?, status = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(body.fullName ?? user.full_name, body.phone ?? user.phone, body.status ?? user.status, user.id);
    audit.log({
      actorId: req.user!.id,
      action: 'user.updated',
      entityType: 'user',
      entityId: user.id,
      details: { status: body.status },
    });
    res.json({ user: toPublicUserResolved(db, findUserById(db, user.id)!) });
  });

  return router;
}

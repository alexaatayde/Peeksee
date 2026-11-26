import { randomInt } from 'node:crypto';
import { Router } from 'express';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserById, toPublicUserResolved } from '../db/index.js';
import { hashPassword } from '../lib/argon.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { disconnectSessions } from '../socket/events.js';
import { assertPasswordPolicy } from '../services/portalSettings.js';
import { deleteUserRows, describeDependencies, protectedDependencies } from '../services/userDeletion.js';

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
  /** 'staff' = SuperAdmin, Admin and Health Worker accounts; 'patients' =
   *  patient portal accounts. Omitted = every account. */
  scope: z.enum(['staff', 'patients']).optional(),
  /** Facility code: the staff assigned to one facility (Facilities screen). */
  facility: z.string().max(40).optional(),
  status: z.enum(['pending', 'active', 'disabled']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
});

const patchSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  phone: z.string().max(40).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  /** Assign to an active facility, or null to unassign. */
  facilityCode: z.string().max(40).nullable().optional(),
});

/** Permanent deletion must be confirmed explicitly (the UI asks the
 *  SuperAdmin to type DELETE); a bare DELETE request is refused. */
const deleteSchema = z.object({
  confirm: z.literal('DELETE', { errorMap: () => ({ message: 'Type DELETE to confirm permanent deletion' }) }),
});

const resetPasswordSchema = z
  .object({
    forceChange: z.boolean().default(true),
    signOutAll: z.boolean().default(true),
  })
  .strict();

export const STAFF_ROLES = ['superadmin', 'admin', 'healthworker'] as const;

/** A temporary password stays valid this long (or until its first use). */
export const TEMP_PASSWORD_TTL_MS = 24 * 60 * 60 * 1000;

/** No 0/O, 1/l/I: the password is read aloud or copied by hand. */
const TEMP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** Three groups of three, e.g. "K7m-Q2x-9Rf" (~52 bits, single use, 24 h). */
export function generateTempPassword(): string {
  const group = () => Array.from({ length: 3 }, () => TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]).join('');
  return `${group()}-${group()}-${group()}`;
}

/**
 * True when the account's latest status decision was a rejection (a refused
 * access request). It is stored as 'disabled' like a deactivation, so the
 * audit trail tells the two apart. A rejected request goes back through
 * Approve, never through Reactivate.
 */
const LAST_STATUS_DECISION = `
  SELECT action FROM audit_logs
  WHERE entity_type = 'user' AND entity_id = ?
    AND (action IN ('user.rejected', 'user.approved', 'user.created')
         OR (action = 'user.updated' AND json_extract(details, '$.status') IS NOT NULL))
  ORDER BY id DESC LIMIT 1`;

function isRejected(db: Database.Database, user: { id: number; status: string }): boolean {
  if (user.status !== 'disabled') return false;
  const last = db.prepare(LAST_STATUS_DECISION).get(user.id) as { action: string } | undefined;
  return last?.action === 'user.rejected';
}

const isStaffRole = (role: string) => (STAFF_ROLES as readonly string[]).includes(role);

/** True when `userId` is the only active SuperAdmin left. */
function isLastActiveSuperadmin(db: Database.Database, userId: number): boolean {
  const others = db
    .prepare(`SELECT count(*) AS n FROM users WHERE role = 'superadmin' AND status = 'active' AND id != ?`)
    .get(userId) as { n: number };
  return others.n === 0;
}

function userIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw Errors.notFound('User');
  return id;
}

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
      // Name, email, or (for patient accounts) the Patient ID.
      where.push(
        `(full_name LIKE ? COLLATE NOCASE OR email LIKE ? COLLATE NOCASE
          OR id IN (SELECT user_id FROM patients WHERE deleted_at IS NULL AND patient_code LIKE ? COLLATE NOCASE))`,
      );
      const like = `%${query.q}%`;
      args.push(like, like, like);
    }
    if (query.role) {
      where.push('role = ?');
      args.push(query.role);
    }
    if (query.status) {
      where.push('status = ?');
      args.push(query.status);
    }
    if (query.facility) {
      where.push('facility_id = (SELECT id FROM facilities WHERE code = ?)');
      args.push(query.facility);
    }
    if (query.scope === 'staff') {
      where.push(`role IN (${STAFF_ROLES.map(() => '?').join(', ')})`);
      args.push(...STAFF_ROLES);
    } else if (query.scope === 'patients') {
      where.push(`role = 'patient'`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (db.prepare(`SELECT count(*) AS n FROM users ${clause}`).get(...args) as { n: number }).n;
    const rows = db.prepare(`SELECT * FROM users ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(
      ...args,
      query.pageSize,
      (query.page - 1) * query.pageSize,
    ) as Parameters<typeof toPublicUserResolved>[1][];
    const facilityName = db.prepare('SELECT name FROM facilities WHERE id = ?');
    // The portal account's link to its patient profile (only the display ID
    // is exposed here; the medical record stays behind the patient routes).
    const patientCode = db.prepare(`SELECT patient_code FROM patients WHERE user_id = ? AND deleted_at IS NULL`);
    res.json({
      users: rows.map((row) => ({
        ...toPublicUserResolved(db, row),
        facilityName:
          row.facility_id != null
            ? ((facilityName.get(row.facility_id) as { name: string } | undefined)?.name ?? null)
            : null,
        createdAt: row.created_at,
        rejected: isRejected(db, row),
        ...(row.role === 'patient'
          ? {
              patientCode: (patientCode.get(row.id) as { patient_code: string | null } | undefined)?.patient_code ?? null,
              emailVerified: row.email_verified === 1,
            }
          : {}),
      })),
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
    assertPasswordPolicy(db, body.password);

    let facilityId: number | null = null;
    if (body.facilityCode) {
      const f = db.prepare(`SELECT id FROM facilities WHERE code = ? AND status = 'active'`).get(body.facilityCode) as
        | { id: number }
        | undefined;
      if (!f) {
        res.status(400).json({ error: { code: 'VALIDATION', message: 'Unknown or inactive facility code' } });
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

  /** Approve a pending (or previously rejected) access request (admin or healthworker). */
  router.post('/:id/approve', ...superadminOnly, (req, res) => {
    const user = findUserById(db, Number(req.params.id));
    if (!user) throw Errors.notFound('User');
    // Patient accounts are activated by verifying their email, not by approval.
    if (!isStaffRole(user.role)) throw Errors.conflict('Patient accounts are activated by email verification');
    if (user.status !== 'pending' && !isRejected(db, user)) {
      throw Errors.conflict('Only pending or rejected access requests can be approved');
    }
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
    if (!isStaffRole(user.role)) throw Errors.conflict('Patient accounts are activated by email verification');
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
    const user = findUserById(db, userIdParam(req.params.id));
    if (!user) throw Errors.notFound('User');
    const body = req.body as z.infer<typeof patchSchema>;
    const deactivating = body.status === 'disabled' && user.status !== 'disabled';
    if (body.status === 'disabled') {
      // Deactivating yourself would lock the only operator out mid-session.
      if (user.id === req.user!.id) throw Errors.conflict("You can't deactivate your own account");
      if (user.role === 'superadmin' && user.status === 'active' && isLastActiveSuperadmin(db, user.id)) {
        throw Errors.conflict("You can't deactivate the last active SuperAdmin");
      }
      // A pending staff request is refused with Reject (logged as such).
      // A pending patient (email not verified yet) can be deactivated.
      if (user.status === 'pending' && isStaffRole(user.role)) {
        throw Errors.conflict('Reject this access request instead');
      }
    }
    // Status the account gets back when reactivated.
    let nextStatus = body.status ?? user.status;
    if (body.status === 'active' && user.status !== 'active') {
      // Pending access requests go through Approve, which logs the approval.
      if (user.status === 'pending') {
        throw Errors.conflict(
          isStaffRole(user.role) ? 'Approve this access request instead' : 'This patient still needs to verify their email',
        );
      }
      if (isRejected(db, user)) throw Errors.conflict('This access request was rejected. Approve it instead.');
      // Reactivation never skips email verification: an unverified patient
      // goes back to 'pending' (waiting for the emailed link), not 'active'.
      if (user.role === 'patient' && user.email_verified !== 1) nextStatus = 'pending';
    }
    let facilityId = user.facility_id;
    if (body.facilityCode !== undefined) {
      if (body.facilityCode === null) facilityId = null;
      else {
        const f = db.prepare(`SELECT id, status FROM facilities WHERE code = ?`).get(body.facilityCode) as
          | { id: number; status: string }
          | undefined;
        if (!f) throw new ApiError(400, 'VALIDATION', 'Unknown facility code');
        if (f.status !== 'active' && f.id !== user.facility_id) throw Errors.conflict('That facility is inactive');
        facilityId = f.id;
      }
    }
    // One transaction: the status change, the session revocation and the
    // audit entry land together or not at all.
    const sessionsRevoked = db.transaction(() => {
      db.prepare(
        `UPDATE users SET full_name = ?, phone = ?, status = ?, facility_id = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(body.fullName ?? user.full_name, body.phone ?? user.phone, nextStatus, facilityId, user.id);
      // Deactivation ends every open session now (the auth middleware also
      // refuses a disabled account on each request).
      let jtis: string[] = [];
      if (deactivating) {
        jtis = (
          db.prepare(`SELECT jti FROM sessions WHERE user_id = ? AND revoked_at IS NULL`).all(user.id) as { jti: string }[]
        ).map((r) => r.jti);
        db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`).run(user.id);
      }
      audit.log({
        actorId: req.user!.id,
        action: 'user.updated',
        entityType: 'user',
        entityId: user.id,
        details: {
          status: body.status,
          // An unverified patient reactivated back to 'pending'.
          ...(body.status && nextStatus !== body.status ? { restoredStatus: nextStatus } : {}),
          ...(facilityId !== user.facility_id ? { facility: body.facilityCode ?? null } : {}),
          ...(deactivating ? { sessionsRevoked: jtis.length } : {}),
        },
      });
      return jtis;
    })();
    disconnectSessions(sessionsRevoked);
    res.json({ user: toPublicUserResolved(db, findUserById(db, user.id)!) });
  });

  /**
   * Reset password (Users → Reset password modal). Replaces the password with
   * a one-time temporary password (argon2id) that expires after 24 h or its
   * first sign-in, and returns it ONCE — it is never stored in plain text or
   * shown again. Optionally forces a change at the next sign-in and ends the
   * user's active sessions.
   */
  router.post(
    '/:id/reset-password',
    ...superadminOnly,
    validate(resetPasswordSchema),
    asyncHandler(async (req, res) => {
      const user = findUserById(db, userIdParam(req.params.id));
      if (!user) throw Errors.notFound('User');
      if (user.id === req.user!.id) {
        throw Errors.conflict('Change your own password from Settings');
      }
      // Patients reset from their own portal; this flow is for staff accounts.
      if (!(STAFF_ROLES as readonly string[]).includes(user.role)) {
        throw Errors.conflict('Only staff accounts can be reset here');
      }
      const body = req.body as z.infer<typeof resetPasswordSchema>;
      const tempPassword = generateTempPassword();
      const passwordHash = await hashPassword(tempPassword);
      const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS).toISOString();

      const sessionsRevoked = db.transaction(() => {
        db.prepare(
          `UPDATE users
           SET password_hash = ?, must_change_password = ?, temp_password_expires_at = ?, updated_at = datetime('now')
           WHERE id = ?`,
        ).run(passwordHash, body.forceChange ? 1 : 0, expiresAt, user.id);
        if (!body.signOutAll) return [] as string[];
        const jtis = (
          db.prepare(`SELECT jti FROM sessions WHERE user_id = ? AND revoked_at IS NULL`).all(user.id) as { jti: string }[]
        ).map((r) => r.jti);
        db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`).run(user.id);
        return jtis;
      })();
      disconnectSessions(sessionsRevoked);

      audit.log({
        actorId: req.user!.id,
        action: 'user.password_reset',
        entityType: 'user',
        entityId: user.id,
        details: { forceChange: body.forceChange, signOutAll: body.signOutAll, sessionsRevoked: sessionsRevoked.length },
      });
      res.set('Cache-Control', 'no-store');
      res.json({ tempPassword, expiresAt });
    }),
  );

  /** Whether the account can be permanently deleted, and if not, why. */
  router.get('/:id/deletion-check', ...superadminOnly, (req, res) => {
    const user = findUserById(db, userIdParam(req.params.id));
    if (!user) throw Errors.notFound('User');
    res.json(deletionCheck(user.id, user.role, user.status, req.user!.id));
  });

  /**
   * Permanent deletion — a real DELETE of the account row (password hash
   * included) and its short-lived rows (sessions, email/link tokens, queued
   * emails), in one transaction. Only for accounts with no protected records
   * (in practice: created or requested, but never used); anything else gets
   * a 409 with the reason and should be deactivated instead.
   */
  router.delete('/:id', ...superadminOnly, validate(deleteSchema), (req, res) => {
    const id = userIdParam(req.params.id);
    const blocked = (reason: string, dependencies: unknown[] = []) =>
      new ApiError(409, 'DELETE_BLOCKED', reason, { dependencies });
    let result: { role: string; jtis: string[]; removed: Record<string, number> };
    try {
      // Everything is checked inside the transaction, against the state at
      // that moment, so a concurrent change (a new record, a second delete,
      // a status change) can't slip in between the check and the delete.
      result = db.transaction(() => {
        const user = findUserById(db, id);
        if (!user) throw Errors.notFound('User');
        const check = deletionCheck(user.id, user.role, user.status, req.user!.id);
        if (!check.deletable) throw blocked(check.reason!, check.dependencies);
        const { jtis, removed } = deleteUserRows(db, user.id);
        audit.log({
          actorId: req.user!.id,
          action: 'user.deleted',
          entityType: 'user',
          entityId: user.id,
          // Account number (entity_id), role and what was removed; no name or
          // email is kept for a deleted account.
          details: { role: user.role, removed },
        });
        return { role: user.role, jtis, removed };
      })();
    } catch (err) {
      // Foreign keys stay ON: a reference we didn't foresee aborts the delete.
      if ((err as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
        throw blocked('This account has records that must be kept. Deactivate it instead.');
      }
      throw err;
    }
    disconnectSessions(result.jtis);
    res.json({ deleted: true, id, role: result.role, removed: result.removed });
  });

  function deletionCheck(userId: number, role: string, status: string, actorId: number) {
    if (userId === actorId) {
      return { deletable: false, reason: "You can't delete your own account", dependencies: [] };
    }
    if (role === 'superadmin' && status === 'active' && isLastActiveSuperadmin(db, userId)) {
      return { deletable: false, reason: "You can't delete the last active SuperAdmin", dependencies: [] };
    }
    const dependencies = protectedDependencies(db, userId);
    if (dependencies.length) {
      return {
        deletable: false,
        reason: `This account has ${describeDependencies(dependencies)}, which must be kept. Deactivate it instead.`,
        dependencies,
      };
    }
    return { deletable: true, reason: null, dependencies: [] };
  }

  return router;
}

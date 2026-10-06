import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { hashPassword } from '../lib/argon.js';
import { findUserByEmail } from '../db/index.js';
import type { AuditService } from '../services/auditService.js';

/** Idempotent SuperAdmin bootstrap from SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD.
 *  This is the ONLY way the first SuperAdmin comes into existence. */
export async function seedSuperAdmin(
  db: Database.Database,
  config: Pick<AppConfig, 'SUPERADMIN_EMAIL' | 'SUPERADMIN_PASSWORD'>,
  audit: AuditService,
): Promise<void> {
  const existing = findUserByEmail(db, config.SUPERADMIN_EMAIL);
  if (existing) return;

  const passwordHash = await hashPassword(config.SUPERADMIN_PASSWORD);
  const result = db
    .prepare(
      `INSERT INTO users (email, password_hash, full_name, role, status)
       VALUES (?, ?, ?, 'superadmin', 'active')`,
    )
    .run(config.SUPERADMIN_EMAIL, passwordHash, 'Super Admin');
  audit.log({
    actorId: Number(result.lastInsertRowid),
    action: 'auth.superadmin_seeded',
    entityType: 'user',
    entityId: Number(result.lastInsertRowid),
    details: { email: config.SUPERADMIN_EMAIL },
  });
}

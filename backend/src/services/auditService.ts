import type Database from 'better-sqlite3-multiple-ciphers';

export interface AuditEntry {
  actorId?: number | null;
  action: string;
  entityType?: string;
  entityId?: number;
  details?: Record<string, unknown>;
  clientUuid?: string;
}

export interface AuditService {
  log(entry: AuditEntry): void;
}

/** Append-only audit writer. The DB triggers in 001_init.sql reject any
 *  UPDATE/DELETE on audit_logs; this service only ever INSERTs. */
export function createAuditService(db: Database.Database): AuditService {
  const insert = db.prepare(
    `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details, client_uuid)
     VALUES (@actorId, @action, @entityType, @entityId, @details, @clientUuid)`,
  );
  return {
    log(entry) {
      insert.run({
        actorId: entry.actorId ?? null,
        action: entry.action,
        entityType: entry.entityType ?? null,
        entityId: entry.entityId ?? null,
        details: entry.details ? JSON.stringify(entry.details) : null,
        clientUuid: entry.clientUuid ?? null,
      });
    },
  };
}

/** Convenience wrappers used by routes. */
export const auditAuth = {
  loginSuccess: (audit: AuditService, userId: number, role: string) =>
    audit.log({ actorId: userId, action: 'auth.login', entityType: 'user', entityId: userId, details: { role } }),
  loginFailed: (audit: AuditService, email: string, reason: string) =>
    audit.log({ actorId: null, action: 'auth.login_failed', details: { email, reason } }),
  logout: (audit: AuditService, userId: number) =>
    audit.log({ actorId: userId, action: 'auth.logout', entityType: 'user', entityId: userId }),
  register: (audit: AuditService, userId: number, role: string) =>
    audit.log({ actorId: userId, action: 'auth.register', entityType: 'user', entityId: userId, details: { role } }),
};

export const auditCamera = {
  capture: (audit: AuditService, userId: number, details: Record<string, unknown>) =>
    audit.log({ actorId: userId, action: 'camera.capture', entityType: 'camera', details }),
  previewStarted: (audit: AuditService, userId: number) =>
    audit.log({ actorId: userId, action: 'camera.preview_started', entityType: 'camera' }),
};

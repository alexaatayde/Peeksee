import type { Server as HttpServer } from 'node:http';
import { Server as SocketServer } from 'socket.io';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from './config.js';
import { findUserById } from './db/index.js';
import { isAccountLinked } from './services/accountLinking.js';
import { verifyToken } from './lib/jwt.js';
import { can } from './lib/permissions.js';
import { AUTH_COOKIE } from './middleware/auth.js';
import { CLINICAL_ROOM, sessionRoom, setSocketServer, STAFF_ROOM } from './socket/events.js';

/**
 * Socket.IO server (Increment 3):
 *  - Authenticates with the same httpOnly JWT cookie as REST.
 *  - Rooms: `user:{id}` (personal), `staff` (all operators, auto-joined) and
 *    `screening:{id}` (joined explicitly).
 *  - `screening:join` is room-authorized against the account as it is in the
 *    database at join time: staff need `screening.view` (lib/permissions.ts:
 *    Doctor / Specialist, Admin, SuperAdmin; never a Secretary or an
 *    unassigned Health Worker); patients only their own, and only once its
 *    results are released (migration 009). The capability is checked before
 *    the lookup, so a refused socket can't probe which screenings exist.
 *    Unknown screenings (stale tabs) get `screening:stale` instead of a
 *    silent join.
 *  - The `staff` room carries appointment ids and statuses only (no results
 *    or images), for every assigned clinic role. The `clinical` room
 *    (screening.view) carries the appointment-linked screening updates.
 *  - All server-emitted events carry unique `eventId`s (see socket/events.ts)
 *    so clients can dedupe across reconnects; on reconnect the client re-joins
 *    and re-syncs state through REST — the socket is never the source of truth.
 */

const OPERATOR_ROLES = new Set(['superadmin', 'admin', 'healthworker']);

export function attachSocket(server: HttpServer, db: Database.Database, config: AppConfig): SocketServer {
  const io = new SocketServer(server, { serveClient: false });
  setSocketServer(io);

  io.use((socket, next) => {
    const cookieHeader = socket.handshake.headers.cookie ?? '';
    const token = cookieHeader
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${AUTH_COOKIE}=`))
      ?.slice(AUTH_COOKIE.length + 1);
    const payload = token ? verifyToken(token, config.JWT_SECRET) : null;
    if (!payload) return next(new Error('unauthorized'));
    const user = findUserById(db, payload.sub);
    if (!user || user.status !== 'active') return next(new Error('unauthorized'));
    // A session ended from the SuperAdmin Sessions screen (or Settings) can't open sockets.
    if (payload.jti && db.prepare(`SELECT 1 FROM sessions WHERE jti = ? AND revoked_at IS NOT NULL`).get(payload.jti)) {
      return next(new Error('unauthorized'));
    }
    socket.data.userId = user.id;
    socket.data.role = user.role;
    // Clinic access is fixed for the life of the socket: a subrole change
    // revokes the session, which disconnects this socket (disconnectSessions).
    socket.data.clinic = can(user, 'clinic.access');
    socket.data.screeningView = can(user, 'screening.view');
    socket.data.jti = payload.jti;
    next();
  });

  io.on('connection', (socket) => {
    socket.join(`user:${String(socket.data.userId)}`);
    // Per-session room so ending a session also drops its live connection.
    if (socket.data.jti) socket.join(sessionRoom(socket.data.jti as string));
    // Operators share a room for unit-wide updates (appointment:update).
    // A Health Worker with no assigned subrole is not an operator here.
    if (OPERATOR_ROLES.has(socket.data.role) && socket.data.clinic) socket.join(STAFF_ROOM);
    // Screening progress on appointments: clinical staff only (never a Secretary).
    if (OPERATOR_ROLES.has(socket.data.role) && socket.data.screeningView) socket.join(CLINICAL_ROOM);

    socket.on('screening:join', (msg: unknown, ack?: (res: unknown) => void) => {
      const screeningId = Number((msg as { screeningId?: unknown } | null)?.screeningId);
      const respond = (res: Record<string, unknown>) => {
        if (typeof ack === 'function') ack(res);
        else socket.emit('screening:join_response', res);
      };
      if (!Number.isInteger(screeningId) || screeningId <= 0) {
        respond({ ok: false, reason: 'invalid' });
        return;
      }
      // Re-read the account: a deactivated account or a changed clinic role
      // never joins, even on a socket that has not been dropped yet.
      const current = findUserById(db, socket.data.userId as number);
      if (!current || current.status !== 'active') {
        respond({ ok: false, reason: 'forbidden' });
        return;
      }
      if (OPERATOR_ROLES.has(current.role)) {
        if (!can(current, 'clinic.access')) {
          respond({ ok: false, reason: 'role_not_assigned' });
          return;
        }
        if (!can(current, 'screening.view')) {
          respond({ ok: false, reason: 'forbidden' });
          return;
        }
      }
      const screening = db
        .prepare(`SELECT id, patient_id, operator_id, status FROM screenings WHERE id = ?`)
        .get(screeningId) as { patient_id: number; operator_id: number; status: string } | undefined;
      if (!screening) {
        // Stale tab: the screening no longer exists anywhere.
        socket.emit('screening:stale', { screeningId, reason: 'not_found' });
        respond({ ok: false, reason: 'not_found' });
        return;
      }
      // Room authorization: clinical staff (checked above) may join any
      // screening; patients only screenings linked to their own record.
      if (!OPERATOR_ROLES.has(current.role)) {
        const own = db
          .prepare(`SELECT 1 FROM patients WHERE id = ? AND user_id = ?`)
          .get(screening.patient_id, socket.data.userId);
        if (!own) {
          respond({ ok: false, reason: 'forbidden' });
          return;
        }
        // Live events carry AI results (screening:result), so patients may
        // only follow a screening once its results have been released.
        if (screening.status !== 'released') {
          respond({ ok: false, reason: 'not_released' });
          return;
        }
        // ...and only once staff have linked the account in person.
        if (!isAccountLinked(db, { id: socket.data.userId, role: socket.data.role })) {
          respond({ ok: false, reason: 'account_not_linked' });
          return;
        }
      }
      socket.join(`screening:${screeningId}`);
      respond({ ok: true, screeningId, status: screening.status });
    });
  });

  return io;
}

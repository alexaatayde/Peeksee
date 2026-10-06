import type { Server as HttpServer } from 'node:http';
import { Server as SocketServer } from 'socket.io';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from './config.js';
import { findUserById } from './db/index.js';
import { verifyToken } from './lib/jwt.js';
import { AUTH_COOKIE } from './middleware/auth.js';

/**
 * Minimal Socket.IO bootstrap for Phase 1: authenticates via the same JWT
 * cookie and joins the `user:{id}` room. screening:{id} rooms and pairing
 * arrive with the screening feature (Phase 2+).
 */
export function attachSocket(server: HttpServer, db: Database.Database, config: AppConfig): SocketServer {
  const io = new SocketServer(server, { serveClient: false });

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
    socket.data.userId = user.id;
    socket.data.role = user.role;
    next();
  });

  io.on('connection', (socket) => {
    socket.join(`user:${String(socket.data.userId)}`);
  });

  return io;
}

import { randomUUID } from 'node:crypto';
import type { Server as SocketServer } from 'socket.io';

/**
 * Central emit helpers used by route handlers. Every server-emitted event
 * carries a unique `eventId` so clients can drop duplicates (reconnects,
 * overlapping room subscriptions). When no Socket.IO server is attached
 * (unit tests without sockets), emits are harmless no-ops.
 */

let io: SocketServer | null = null;

export function setSocketServer(server: SocketServer | null): void {
  io = server;
}

export function getSocketServer(): SocketServer | null {
  return io;
}

/** Emit to the `screening:{id}` room (operator UI + paired patient phone). */
export function emitScreeningEvent(
  screeningId: number,
  event: string,
  payload: Record<string, unknown> = {},
): void {
  if (!io) return;
  io.to(`screening:${screeningId}`).emit(event, {
    eventId: randomUUID(),
    screeningId,
    at: new Date().toISOString(),
    ...payload,
  });
}

/** Emit to a specific user's `user:{id}` room (shell notifications etc.). */
export function emitUserEvent(userId: number | null | undefined, event: string, payload: Record<string, unknown> = {}): void {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit(event, {
    eventId: randomUUID(),
    at: new Date().toISOString(),
    ...payload,
  });
}

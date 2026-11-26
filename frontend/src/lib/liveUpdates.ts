import { io, type Socket } from 'socket.io-client';

/**
 * Unit-wide live updates over Socket.IO (same httpOnly cookie as REST).
 * The server emits `appointment:update` to every operator and to the
 * patient whose appointment changed. Pages treat it as "re-fetch now":
 * the REST API stays the source of truth. The handler also runs after a
 * reconnect, so anything missed while offline is picked up.
 *
 * One socket is shared by all subscribers and closed when the last one leaves.
 */

export interface AppointmentUpdate {
  eventId?: string;
  appointmentId: number;
  patientId: string | null;
  status: string;
  /** 'screening' (staff only): a screening started from it began or changed state. */
  action: 'booked' | 'cancelled' | 'updated' | 'rescheduled' | 'screening';
}

type Handler = (update: AppointmentUpdate | null) => void;

/** `patient:updated` (the patient's own room): record edited or account linked (reason). */
export interface PatientUpdate {
  eventId?: string;
  patientId: string | null;
  reason?: string;
}
type PatientHandler = (update: PatientUpdate | null) => void;
const patientHandlers = new Set<PatientHandler>();

const DEDUPE_WINDOW = 5000;

let socket: Socket | null = null;
const handlers = new Set<Handler>();
const seen = new Map<string, number>();

function isDuplicate(eventId: string | undefined): boolean {
  if (!eventId) return false;
  const now = Date.now();
  for (const [id, at] of seen) if (now - at > DEDUPE_WINDOW) seen.delete(id);
  if (seen.has(eventId)) return true;
  seen.set(eventId, now);
  return false;
}

function ensureSocket(): void {
  if (socket) return;
  socket = io('/', { transports: ['websocket', 'polling'] });
  let connectedBefore = false;
  socket.on('connect', () => {
    // Re-sync after a reconnect (events sent while disconnected are lost).
    if (connectedBefore) {
      handlers.forEach((h) => h(null));
      patientHandlers.forEach((h) => h(null));
    }
    connectedBefore = true;
  });
  socket.on('appointment:update', (payload: AppointmentUpdate) => {
    if (isDuplicate(payload.eventId)) return;
    handlers.forEach((h) => h(payload));
  });
  socket.on('patient:updated', (payload: PatientUpdate) => {
    if (isDuplicate(payload.eventId)) return;
    patientHandlers.forEach((h) => h(payload));
  });
}

function closeIfUnused(): void {
  if (handlers.size === 0 && patientHandlers.size === 0 && socket) {
    socket.close();
    socket = null;
  }
}

/** Calls `handler` when the signed-in patient's record changes (null = reconnected, re-fetch). Returns unsubscribe. */
export function subscribePatientUpdates(handler: PatientHandler): () => void {
  patientHandlers.add(handler);
  ensureSocket();
  return () => {
    patientHandlers.delete(handler);
    closeIfUnused();
  };
}

/** Calls `handler` on every appointment change (null = reconnected, re-fetch). Returns unsubscribe. */
export function subscribeAppointmentUpdates(handler: Handler): () => void {
  handlers.add(handler);
  ensureSocket();
  return () => {
    handlers.delete(handler);
    closeIfUnused();
  };
}

import { io, type Socket } from 'socket.io-client';

/**
 * Screening-room Socket.IO client.
 *
 *  - Authenticates with the same httpOnly cookie as REST.
 *  - Every server event carries a unique eventId; duplicates are dropped here
 *    (reconnect replays, overlapping room subscriptions).
 *  - On (re)connect the caller re-joins the screening room and re-syncs state
 *    through REST — the socket is progress/notification only, never the
 *    source of truth.
 *  - `screening:stale` (cancelled elsewhere / deleted) is surfaced so open
 *    tabs stop the flow safely.
 */

export type ScreeningRoomEvent =
  | 'screening:started'
  | 'screening:capture'
  | 'screening:processing'
  | 'screening:completed'
  | 'screening:failed'
  | 'screening:result'
  | 'screening:stale'
  | 'patient:updated';

interface JoinResult {
  ok: boolean;
  screeningId?: number;
  status?: string;
  reason?: string;
}

const DEDUPE_WINDOW = 5000; // keep eventIds for 5 s

export interface ScreeningSocket {
  connect(): void;
  joinScreening(screeningId: number): Promise<JoinResult>;
  on<T>(event: ScreeningRoomEvent, handler: (payload: T) => void): () => void;
  close(): void;
}

export function createScreeningSocket(opts?: { url?: string }): ScreeningSocket {
  let socket: Socket | null = null;
  let screeningId: number | null = null;
  let closedByUser = false;

  const seenEventIds = new Map<string, number>();
  const handlers = new Map<ScreeningRoomEvent, Set<(payload: never) => void>>();

  const isDuplicate = (eventId: string | undefined): boolean => {
    if (!eventId) return false;
    const now = Date.now();
    const first = seenEventIds.get(eventId);
    if (first !== undefined) {
      seenEventIds.set(eventId, now);
      return true;
    }
    seenEventIds.set(eventId, now);
    for (const [id, at] of seenEventIds) {
      if (now - at > DEDUPE_WINDOW) seenEventIds.delete(id);
    }
    return false;
  };

  return {
    connect() {
      if (socket || closedByUser) return;
      socket = io(opts?.url ?? '/', { transports: ['websocket', 'polling'] });
      socket.on('connect', () => {
        // Re-join after reconnects; state itself is re-fetched via REST.
        if (screeningId !== null) {
          socket!.emit('screening:join', { screeningId }, () => undefined);
        }
      });
      socket.on('screening:stale', (payload: { screeningId: number }) => {
        if (payload.screeningId === screeningId) {
          handlers.get('screening:stale')?.forEach((h) => h(payload as never));
        }
      });
      for (const event of [
        'screening:started',
        'screening:capture',
        'screening:processing',
        'screening:completed',
        'screening:failed',
        'screening:result',
        'patient:updated',
      ] as const) {
        socket.on(event, (payload: { eventId?: string }) => {
          if (isDuplicate(payload.eventId)) return;
          handlers.get(event)?.forEach((h) => h(payload as never));
        });
      }
    },

    joinScreening(id) {
      screeningId = id;
      if (!socket) return Promise.resolve({ ok: false, reason: 'not_connected' });
      return new Promise((resolve) => {
        socket!.emit('screening:join', { screeningId: id }, (res: JoinResult) => resolve(res));
      });
    },

    on(event, handler) {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler as (payload: never) => void);
      return () => set!.delete(handler as (payload: never) => void);
    },

    close() {
      closedByUser = true;
      socket?.close();
      socket = null;
      screeningId = null;
    },
  };
}

let shared: ScreeningSocket | null = null;

/** Shared singleton for the app (created lazily, closed on unmount by owners). */
export function getScreeningSocket(): ScreeningSocket {
  if (!shared) shared = createScreeningSocket();
  return shared;
}

/** Test-only reset. */
export function resetScreeningSocket(): void {
  shared = null;
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScreeningSocket, resetScreeningSocket } from '../lib/socket';

/**
 * Socket client behavior (Increment 3): duplicate events are dropped by
 * eventId (reconnect replays / double room delivery), reconnect re-joins the
 * screening room, and screening:stale is surfaced only for the joined room.
 */

interface FakeIo {
  socket: { on: ReturnType<typeof vi.fn>; emit: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  listeners: Map<string, Set<(p: never) => void>>;
  fire(event: string, payload: unknown): void;
}

function makeFakeIo(): FakeIo {
  const listeners = new Map<string, Set<(p: never) => void>>();
  const socket = {
    on: vi.fn((event: string, handler: (p: never) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    }),
    emit: vi.fn(),
    close: vi.fn(),
  };
  return {
    socket,
    listeners,
    fire(event, payload) {
      listeners.get(event)?.forEach((h) => h(payload as never));
    },
  };
}

const state = vi.hoisted(() => ({ current: null as FakeIo | null }));

vi.mock('socket.io-client', () => ({
  io: () => {
    if (!state.current) state.current = makeFakeIo();
    return state.current.socket;
  },
}));

describe('screening socket client', () => {
  afterEach(() => {
    resetScreeningSocket();
    vi.clearAllMocks();
    state.current = null;
  });

  it('drops duplicate events by eventId and delivers distinct ones', () => {
    const fake = makeFakeIo();
    state.current = fake;
    const client = createScreeningSocket();
    client.connect();

    const received: number[] = [];
    client.on('screening:capture', (p: { eventId: string; shot: number }) => received.push(p.shot));

    const base = { screeningId: 1, at: '2026-10-06T00:00:00Z' };
    fake.fire('screening:capture', { ...base, eventId: 'evt-1', shot: 1 });
    fake.fire('screening:capture', { ...base, eventId: 'evt-1', shot: 1 }); // duplicate (reconnect replay)
    fake.fire('screening:capture', { ...base, eventId: 'evt-2', shot: 2 });
    expect(received).toEqual([1, 2]);
  });

  it('re-joins the screening room on reconnect', () => {
    const fake = makeFakeIo();
    state.current = fake;
    const client = createScreeningSocket();
    client.connect();
    void client.joinScreening(42);

    fake.fire('connect', {});
    // The client re-emits screening:join for the last joined screening.
    const joinCalls = fake.socket.emit.mock.calls.filter((c: unknown[]) => c[0] === 'screening:join');
    expect(joinCalls.length).toBeGreaterThanOrEqual(1);
    expect((joinCalls.at(-1) as unknown[])[1]).toMatchObject({ screeningId: 42 });
  });

  it('surfaces screening:stale only for the joined screening', () => {
    const fake = makeFakeIo();
    state.current = fake;
    const client = createScreeningSocket();
    client.connect();
    void client.joinScreening(42);

    const stale: unknown[] = [];
    client.on('screening:stale', (p: unknown) => stale.push(p));
    fake.fire('screening:stale', { screeningId: 99, reason: 'cancelled' }); // other screening — ignored
    fake.fire('screening:stale', { screeningId: 42, reason: 'cancelled' });
    expect(stale).toHaveLength(1);
  });
});

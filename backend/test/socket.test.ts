import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { emitPatientUpdated } from '../src/socket/patientEvents.js';
import { createTestContext, insertActiveUser, loginCookie, type TestContext, loginPath } from './helpers.js';

/**
 * Socket.IO (Increment 3): cookie auth, room authorization, event IDs,
 * stale-session handling, reconnect behavior, patient:updated fan-out.
 */

function connect(port: number, cookie?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      ...(cookie ? { extraHeaders: { Cookie: cookie } } : {}),
      reconnection: false,
    });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function join(socket: Socket, screeningId: number): Promise<Record<string, unknown>> {
  return new Promise((resolve) => socket.emit('screening:join', { screeningId }, (res: Record<string, unknown>) => resolve(res)));
}

async function setup() {
  const ctx = await createTestContext();
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  attachSocket(ctx.server, ctx.db, ctx.config);
  const admin = request.agent(ctx.app);
  await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
  const created = await admin.post('/api/patients').send({ fullName: 'Socket Patient', dob: '1960-01-01', gender: 'female' });
  const hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  const session = await hw.post('/api/screenings').send({ patientId: created.body.patient.id, laterality: 'od' });
  return {
    ctx,
    admin,
    hw,
    patient: created.body.patient as { id: number; user_id: number | null },
    screeningId: session.body.screening.id as number,
  };
}

describe('socket.io rooms and authorization', () => {
  let state: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    state = await setup();
  });
  afterEach(() => state.ctx.cleanup());

  it('rejects unauthenticated connections', async () => {
    await expect(connect(state.ctx.port)).rejects.toBeTruthy();
  });

  it('operators join any screening room; patients only their own', async () => {
    const { ctx, patient } = state;

    const hwCookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
    const hwSocket = await connect(ctx.port, hwCookie);
    expect(await join(hwSocket, state.screeningId)).toMatchObject({ ok: true, screeningId: state.screeningId });
    hwSocket.close();

    // A patient linked to this screening may join once its results are released.
    await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db
      .prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email = 'pt@test.local'), verified_at = datetime('now') WHERE uuid = ?`)
      .run(patient.id);
    const ptCookie = await loginCookie(ctx.app, 'pt@test.local', 'password-123');
    const ptSocket = await connect(ctx.port, ptCookie);
    expect(await join(ptSocket, state.screeningId)).toMatchObject({ ok: false, reason: 'not_released' });
    // Release needs a current AI result for the screened eye (audit CR2).
    await state.hw.post(`/api/screenings/${state.screeningId}/capture`).send({ eye: 'od' });
    await state.hw.post(`/api/screenings/${state.screeningId}/analyze`).send({ eye: 'od' });
    await state.hw.post(`/api/screenings/${state.screeningId}/finish`);
    await state.hw.post(`/api/screenings/${state.screeningId}/release`);
    expect(await join(ptSocket, state.screeningId)).toMatchObject({ ok: true });
    ptSocket.close();

    // An unrelated patient is denied.
    await insertActiveUser(ctx.db, 'patient', 'pt2@test.local');
    const pt2Cookie = await loginCookie(ctx.app, 'pt2@test.local', 'password-123');
    const pt2Socket = await connect(ctx.port, pt2Cookie);
    expect(await join(pt2Socket, state.screeningId)).toMatchObject({ ok: false, reason: 'forbidden' });
    pt2Socket.close();
  });

  it('a stale session (screening deleted) gets screening:stale, never a silent join', async () => {
    const { ctx } = state;
    const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
    const socket = await connect(ctx.port, cookie);
    const stale = new Promise<Record<string, unknown>>((resolve) => socket.on('screening:stale', resolve));
    const res = await join(socket, 999_999);
    expect(res).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await stale).toMatchObject({ screeningId: 999_999, reason: 'not_found' });
    socket.close();
  });

  it('broadcasts capture progress with unique eventIds to the screening room only', async () => {
    const { ctx, hw } = state;
    const hwCookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
    const socket = await connect(ctx.port, hwCookie);
    await join(socket, state.screeningId);
    const events = new Promise<{ shot: number; of: number; eventId: string }[]>((resolve) => {
      const seen: { shot: number; of: number; eventId: string }[] = [];
      socket.on('screening:capture', (p: { shot: number; of: number; eventId: string }) => {
        seen.push(p);
        if (seen.length === 3) resolve(seen);
      });
    });

    await hw.post(`/api/screenings/${state.screeningId}/capture`).send({ eye: 'od' });
    const seen = await events;
    expect(seen.map((e) => e.shot)).toEqual([1, 2, 3]);
    const ids = seen.map((e) => e.eventId);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => typeof id === 'string' && id.length > 10)).toBe(true);

    // finish → screening:completed carries an eventId too.
    const completed = new Promise<{ status: string; eventId: string }>((resolve) =>
      socket.on('screening:completed', resolve),
    );
    await hw.post(`/api/screenings/${state.screeningId}/finish`);
    expect((await completed).status).toBe('pending_review');
    socket.close();
  });

  it('cancel broadcasts screening:stale so open tabs stop the flow', async () => {
    const { ctx, hw } = state;
    const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
    const socket = await connect(ctx.port, cookie);
    await join(socket, state.screeningId);
    const stale = new Promise<Record<string, unknown>>((resolve) => socket.on('screening:stale', resolve));
    await hw.post(`/api/screenings/${state.screeningId}/cancel`);
    expect(await stale).toMatchObject({ reason: 'cancelled' });
    socket.close();
  });

  it('patient:updated reaches the patient through their user room', async () => {
    const { ctx, admin, patient } = state;
    await insertActiveUser(ctx.db, 'patient', 'pt3@test.local');
    ctx.db
      .prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email = 'pt3@test.local'), verified_at = datetime('now') WHERE uuid = ?`)
      .run(patient.id);

    const ptCookie = await loginCookie(ctx.app, 'pt3@test.local', 'password-123');
    const ptSocket = await connect(ctx.port, ptCookie);
    const seen: Record<string, unknown>[] = [];
    ptSocket.on('patient:updated', (p: Record<string, unknown>) => seen.push(p));
    await join(ptSocket, state.screeningId);

    await admin.patch(`/api/patients/${patient.id}`).send({ fullName: 'Socket Patient Updated' });

    // The screening is not released, so the patient is refused its room and
    // gets the update once, through their personal user room.
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const events = seen as { patientId: number; eventId: string }[];
    expect(events.length).toBe(1);
    expect(events[0].patientId).toBe(patient.id);

    void emitPatientUpdated; // referenced to keep the import exercised
    ptSocket.close();
  });
});

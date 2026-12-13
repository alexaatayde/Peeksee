import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { createTestContext, insertActiveUser, loginCookie, type TestContext, loginPath, deskAgent } from './helpers.js';

function connect(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}
const join = (socket: Socket, screeningId: number) =>
  new Promise<Record<string, unknown>>((resolve) => socket.emit('screening:join', { screeningId }, resolve));

describe('live screening room: patients only after release', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('refuses the patient until the results are released (live events carry AI results)', async () => {
    ctx = await createTestContext();
    attachSocket(ctx.server, ctx.db, ctx.config);
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const ptUser = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).run(ptUser);
    const hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    const created = await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Socket Patient', dob: '1960-01-01', gender: 'female' });
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUser, created.body.patient.id);
    const id = (await hw.post('/api/screenings').send({ patientId: created.body.patient.id, laterality: 'od' })).body.screening.id;

    const socket = await connect(ctx.port, await loginCookie(ctx.app, 'pt@test.local', 'password-123'));
    expect(await join(socket, id)).toMatchObject({ ok: false, reason: 'not_released' });

    // Release needs a current AI result for the screened eye (audit CR2).
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${id}/finish`);
    expect(await join(socket, id)).toMatchObject({ ok: false, reason: 'not_released' });

    await hw.post(`/api/screenings/${id}/release`);
    expect(await join(socket, id)).toMatchObject({ ok: true, screeningId: id });
    socket.close();
  });
});

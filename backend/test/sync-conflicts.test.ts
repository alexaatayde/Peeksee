import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Audit M3 / M3.1: offline edits are a compare-and-set on patients.version
 * (no clock, no one-second window), go through the online edit's rules
 * (email uniqueness, access), are reported with a code when refused, never
 * applied twice, and every discard / purge is audited.
 */

describe('sync conflicts (M3, M3.1)', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local', 'password-123', { subrole: 'secretary' });
    await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  const base = { fullName: 'Offline Patient', dob: '1955-01-01', gender: 'female' };
  let seq = 0;
  const uuid = () => `client-uuid-${String(++seq).padStart(6, '0')}-${Date.now()}`;

  async function createPatient(extra: Record<string, unknown> = {}): Promise<{ id: string; version: number }> {
    const res = await hw.post('/api/patients').send({ ...base, phone: '+63 900 000 0001', duplicatesReviewed: true, ...extra });
    expect(res.status).toBe(201);
    expect(typeof res.body.patient.version).toBe('number'); // the API exposes the version
    return { id: res.body.patient.id, version: res.body.patient.version };
  }
  const row = (id: string) =>
    ctx.db.prepare(`SELECT full_name, phone, email, version FROM patients WHERE uuid = ?`).get(id) as {
      full_name: string;
      phone: string;
      email: string | null;
      version: number;
    };
  const auditCount = (action: string) =>
    (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = ?`).get(action) as { n: number }).n;
  const edit = (id: string, baseVersion: number | undefined, data: Record<string, unknown>, clientUuid = uuid()) => ({
    clientUuid,
    op: 'patient_update',
    data: { id, ...data },
    updatedAt: new Date().toISOString(),
    ...(baseVersion !== undefined ? { baseVersion } : {}),
  });

  it('applies an edit based on the current version, through the online edit service', async () => {
    const p = await createPatient();
    const write = edit(p.id, p.version, { fullName: 'Edited Offline' });
    const res = await hw.post('/api/sync').send({ writes: [{ ...write, updatedAt: '2001-01-01T00:00:00.000Z' }] });
    expect(res.body.results[0]).toMatchObject({ ok: true, patientId: p.id });
    expect(row(p.id)).toMatchObject({ full_name: 'Edited Offline', version: p.version + 1 });
    const audit = ctx.db.prepare(`SELECT client_uuid FROM audit_logs WHERE action = 'patient.updated_offline'`).get() as {
      client_uuid: string;
    };
    expect(audit.client_uuid).toBe(write.clientUuid);
  });

  it('refuses an edit made against a version changed in the SAME second (no timestamp window)', async () => {
    const p = await createPatient();
    // Online edit and offline sync land within one second: updated_at can't tell them apart, version can.
    expect((await hw.patch(`/api/patients/${p.id}`).send({ phone: '+63 900 999 9999' })).status).toBe(200);
    const res = await hw.post('/api/sync').send({ writes: [edit(p.id, p.version, { fullName: 'Same Second' })] });
    const result = res.body.results[0];
    expect(result).toMatchObject({ ok: false, conflict: true, code: 'CONFLICT', patientId: p.id, serverVersion: p.version + 1 });
    expect(row(p.id)).toMatchObject({ full_name: 'Offline Patient', phone: '+63 900 999 9999' });
    expect(auditCount('patient.sync_conflict')).toBe(1);
    expect(auditCount('patient.updated_offline')).toBe(0);
    expect(JSON.stringify(result)).not.toContain('Offline Patient'); // ids and versions only
  });

  it('two offline edits from the same base in one batch: the first applies, the second conflicts (no lost update)', async () => {
    const p = await createPatient();
    const res = await hw.post('/api/sync').send({
      writes: [edit(p.id, p.version, { phone: '+63 900 222 2222' }), edit(p.id, p.version, { fullName: 'Second Device' })],
    });
    expect(res.body.results.map((r: { ok: boolean; code?: string }) => r.code ?? 'ok')).toEqual(['ok', 'CONFLICT']);
    expect(row(p.id)).toMatchObject({ full_name: 'Offline Patient', phone: '+63 900 222 2222' });
  });

  it('every update path bumps the version, so a stale offline edit is caught whatever changed the record', async () => {
    const p = await createPatient({ email: 'v@test.local' });
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    // A non-edit update (e.g. the soft-delete/verify family) also bumps via the trigger.
    ctx.db.prepare(`UPDATE patients SET status = status WHERE uuid = ?`).run(p.id);
    expect(row(p.id).version).toBe(p.version + 1);
    const res = await hw.post('/api/sync').send({ writes: [edit(p.id, p.version, { fullName: 'Stale' })] });
    expect(res.body.results[0].code).toBe('CONFLICT');
  });

  it('applies after staff re-base on the version they reviewed; a further change conflicts again', async () => {
    const p = await createPatient();
    await hw.patch(`/api/patients/${p.id}`).send({ phone: '+63 900 999 9999' });
    const clientUuid = uuid();
    const first = await hw.post('/api/sync').send({ writes: [edit(p.id, p.version, { fullName: 'Reviewed Edit' }, clientUuid)] });
    const serverVersion = first.body.results[0].serverVersion as number;

    const applied = await hw.post('/api/sync').send({ writes: [edit(p.id, serverVersion, { fullName: 'Reviewed Edit' }, clientUuid)] });
    expect(applied.body.results[0].ok).toBe(true);
    expect(row(p.id)).toMatchObject({ full_name: 'Reviewed Edit', phone: '+63 900 999 9999' });

    const stale = await hw.post('/api/sync').send({ writes: [edit(p.id, serverVersion, { fullName: 'Late' })] });
    expect(stale.body.results[0].code).toBe('CONFLICT');
  });

  it('a replayed edit (lost response) is a success, applied once, not a false conflict', async () => {
    const p = await createPatient();
    const write = edit(p.id, p.version, { fullName: 'Once' });
    expect((await hw.post('/api/sync').send({ writes: [write] })).body.results[0].ok).toBe(true);
    const replay = await hw.post('/api/sync').send({ writes: [write] });
    expect(replay.body.results[0]).toMatchObject({ ok: true, replayed: true, patientId: p.id });
    expect(auditCount('patient.updated_offline')).toBe(1);
    expect(row(p.id).version).toBe(p.version + 1);
  });

  it('edits queued before record versions (timestamp base or none) are never applied blindly', async () => {
    const p = await createPatient();
    const res = await hw.post('/api/sync').send({
      writes: [
        // M3-era: base timestamp equal to the server's (the ambiguous same-second case).
        { ...edit(p.id, undefined, { fullName: 'M3 Edit' }), baseUpdatedAt: new Date().toISOString() },
        // Pre-M3: no base, device clock far ahead.
        { ...edit(p.id, undefined, { fullName: 'Old Edit' }), updatedAt: new Date(Date.now() + 86_400_000).toISOString() },
      ],
    });
    for (const r of res.body.results) expect(r).toMatchObject({ ok: false, conflict: true, code: 'VERSION_UNKNOWN', serverVersion: p.version });
    expect(row(p.id).full_name).toBe('Offline Patient');
  });

  it('an offline email change goes through the same duplicate-email rule as online', async () => {
    await createPatient({ email: 'taken@test.local' });
    const p = await createPatient({ email: 'mine@test.local' });

    // Online refuses it...
    expect((await hw.patch(`/api/patients/${p.id}`).send({ email: 'TAKEN@test.local' })).status).toBe(409);
    // ...and so does sync (case-insensitive), without touching the record.
    const res = await hw.post('/api/sync').send({ writes: [edit(p.id, p.version, { email: 'TAKEN@test.local', fullName: 'Changed' })] });
    expect(res.body.results[0]).toMatchObject({ ok: false, code: 'DUPLICATE_EMAIL' });
    expect(row(p.id)).toMatchObject({ email: 'mine@test.local', full_name: 'Offline Patient', version: p.version });
    expect(auditCount('patient.updated_offline')).toBe(0);
    // Keeping its own email is fine.
    expect((await hw.post('/api/sync').send({ writes: [edit(p.id, p.version, { email: 'mine@test.local' })] })).body.results[0].ok).toBe(true);
  });

  it('validates each write on its own: an invalid write is refused, the rest apply', async () => {
    const goodUuid = uuid();
    const badUuid = uuid();
    const res = await hw.post('/api/sync').send({
      writes: [
        { clientUuid: badUuid, op: 'patient_create', data: { ...base, email: 'not-an-email' }, updatedAt: new Date().toISOString() },
        { clientUuid: goodUuid, op: 'patient_create', data: base, updatedAt: new Date().toISOString() },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ clientUuid: badUuid, ok: false, code: 'INVALID' });
    expect(res.body.results[1]).toMatchObject({ clientUuid: goodUuid, ok: true });
  });

  it('refusals carry a code: incomplete, duplicate email, record gone', async () => {
    await hw.post('/api/patients').send({ ...base, email: 'taken@test.local', duplicatesReviewed: true });
    const res = await hw.post('/api/sync').send({
      writes: [
        { clientUuid: uuid(), op: 'patient_create', data: { fullName: 'No Dob' }, updatedAt: new Date().toISOString() },
        { clientUuid: uuid(), op: 'patient_create', data: { ...base, email: 'taken@test.local' }, updatedAt: new Date().toISOString() },
        edit('11111111-1111-4111-8111-111111111111', 1, { fullName: 'Ghost' }),
      ],
    });
    expect(res.body.results.map((r: { code: string }) => r.code)).toEqual(['INCOMPLETE', 'DUPLICATE_EMAIL', 'NOT_FOUND']);
  });

  it('records a discard in the audit log without patient data', async () => {
    const p = await createPatient();
    const clientUuid = uuid();
    const res = await hw.post('/api/sync/discard').send({ clientUuid, op: 'patient_update', patientId: p.id, reason: 'conflict' });
    expect(res.status).toBe(200);
    const audit = ctx.db.prepare(`SELECT entity_id, details FROM audit_logs WHERE action = 'sync.write_discarded'`).get() as {
      entity_id: number;
      details: string;
    };
    expect(JSON.parse(audit.details)).toEqual({ clientUuid, op: 'patient_update', reason: 'conflict' });
    expect(audit.entity_id).toBeGreaterThan(0);
    expect(
      (await hw.post('/api/sync/discard').send({ clientUuid, op: 'patient_update', reason: 'conflict', data: { fullName: 'x' } })).status,
    ).toBe(400);
  });

  it('records a purge of unopenable or expired queued changes (ids only)', async () => {
    const entries = [
      { clientUuid: uuid(), ownerId: 7 },
      { clientUuid: uuid(), ownerId: null },
    ];
    expect((await hw.post('/api/sync/purge').send({ reason: 'retention', entries })).status).toBe(200);
    const audit = ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = 'sync.queue_purged'`).get() as { details: string };
    expect(JSON.parse(audit.details)).toEqual({ reason: 'retention', count: 2, entries });
    // Strict: no patient data rides along, no empty purges.
    expect((await hw.post('/api/sync/purge').send({ reason: 'retention', entries: [{ ...entries[0], data: { fullName: 'x' } }] })).status).toBe(400);
    expect((await hw.post('/api/sync/purge').send({ reason: 'unrecoverable', entries: [] })).status).toBe(400);
  });

  it('patients and signed-out callers cannot sync, discard or purge', async () => {
    const pat = request.agent(ctx.app);
    await pat.post(loginPath('pat@test.local')).send({ email: 'pat@test.local', password: 'password-123' });
    const discard = { clientUuid: uuid(), op: 'patient_create', reason: 'failed' };
    const purge = { reason: 'retention', entries: [{ clientUuid: uuid(), ownerId: null }] };
    expect((await pat.post('/api/sync').send({ writes: [] })).status).toBe(403);
    expect((await pat.post('/api/sync/discard').send(discard)).status).toBe(403);
    expect((await pat.post('/api/sync/purge').send(purge)).status).toBe(403);
    expect((await request(ctx.app).post('/api/sync/discard').send(discard)).status).toBe(401);
    expect((await request(ctx.app).post('/api/sync/purge').send(purge)).status).toBe(401);
    expect(auditCount('sync.write_discarded') + auditCount('sync.queue_purged')).toBe(0);
  });
});

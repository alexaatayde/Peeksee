import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

/**
 * Offline sync (Increment 4): idempotent writes by client UUID, LWW patient
 * updates with conflict flags, never overwriting append-only records.
 */

describe('sync', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    hw = request.agent(ctx.app);
    await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  const patientData = {
    fullName: 'Offline Patient',
    dob: '1955-01-01',
    gender: 'female',
    phone: '+63 900 111 0000',
  };

  it('applies a patient_create once; replays return the same row (no duplicates)', async () => {
    const write = { clientUuid: 'client-uuid-0001', op: 'patient_create', data: patientData, updatedAt: '2026-10-06T10:00:00.000Z' };

    const first = await hw.post('/api/sync').send({ writes: [write] });
    expect(first.status).toBe(200);
    expect(first.body.results[0].ok).toBe(true);
    // Sync answers with the patient's UUID (integers stay internal).
    const patientId = first.body.results[0].patientId as string;
    expect(patientId).toMatch(/^[0-9a-f-]{36}$/);

    // Replay (network retry after a lost response) — same row, flagged.
    const replay = await hw.post('/api/sync').send({ writes: [write] });
    expect(replay.body.results[0].ok).toBe(true);
    expect(replay.body.results[0].patientId).toBe(patientId);
    expect(replay.body.results[0].replayed).toBe(true);

    const count = ctx.db.prepare(`SELECT count(*) AS n FROM patients WHERE client_uuid = ?`).get('client-uuid-0001') as { n: number };
    expect(count.n).toBe(1);
    const row = ctx.db
      .prepare(`SELECT status, patient_code FROM patients WHERE client_uuid = ?`)
      .get('client-uuid-0001') as { status: string; patient_code: string };
    // A synced offline registration gets its Patient ID on arrival, once.
    expect(row).toEqual({ status: 'active', patient_code: 'PK01-P0001' });
    expect(first.body.patients.length).toBeGreaterThanOrEqual(1); // refreshed list for badges
  });

  it('patient_update is last-write-wins with a conflict flag when the server copy is newer', async () => {
    const staleIso = new Date(Date.now() - 3_600_000).toISOString();
    const created = await hw.post('/api/sync').send({
      writes: [{ clientUuid: 'client-uuid-0002', op: 'patient_create', data: patientData, updatedAt: staleIso }],
    });
    const patientId = created.body.results[0].patientId as number;

    // Server changes the patient AFTER the offline edit was made.
    const serverPatch = await hw.patch(`/api/patients/${patientId}`).send({ phone: '+63 900 999 9999' });
    expect(serverPatch.status).toBe(200);

    const conflict = await hw.post('/api/sync').send({
      writes: [
        {
          clientUuid: 'client-uuid-0002',
          op: 'patient_update',
          data: { id: patientId, fullName: 'Offline Edit', phone: '+63 900 111 0000' },
          updatedAt: staleIso, // older than the server edit
        },
      ],
    });
    expect(conflict.body.results[0].ok).toBe(false);
    expect(conflict.body.results[0].conflict).toBe(true);
    const row = ctx.db.prepare(`SELECT full_name FROM patients WHERE uuid = ?`).get(patientId) as { full_name: string };
    expect(row.full_name).toBe('Offline Patient'); // never overwritten by the stale edit

    // A newer client edit wins.
    const newer = await hw.post('/api/sync').send({
      writes: [
        {
          clientUuid: 'client-uuid-0003',
          op: 'patient_update',
          data: { id: patientId, fullName: 'Newer Offline Edit' },
          updatedAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
    });
    expect(newer.body.results[0].ok).toBe(true);
    const updated = ctx.db.prepare(`SELECT full_name FROM patients WHERE uuid = ?`).get(patientId) as { full_name: string };
    expect(updated.full_name).toBe('Newer Offline Edit');
  });

  it('rejects unknown ops and unauthenticated callers', async () => {
    const bad = await hw.post('/api/sync').send({ writes: [{ clientUuid: 'x', op: 'screening_overwrite', data: {}, updatedAt: 'x' }] });
    expect(bad.status).toBe(400);
    expect((await request(ctx.app).post('/api/sync').send({ writes: [] })).status).toBe(401);
  });
});

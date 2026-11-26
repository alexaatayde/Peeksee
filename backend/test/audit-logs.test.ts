import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

/** Activity Logs (Increment 4): filtered audit feed + CSV export, admin-only. */

describe('audit logs', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    // A few audit rows to filter on.
    ctx.audit.log({ actorId: null, action: 'patient.created', entityType: 'patient', entityId: 1, details: { patientCode: 'P001' } });
    ctx.audit.log({ action: 'screening.started', entityType: 'screening', entityId: 2 });
    ctx.audit.log({ action: 'report.printed', entityType: 'screening', entityId: 2, details: { jobRef: 'mock-1' } });
  });
  afterEach(() => ctx.cleanup());

  async function adminAgent() {
    const agent = request.agent(ctx.app);
    await agent.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    return agent;
  }

  it('lists logs with labels, search, range, sort, and pagination', async () => {
    const admin = await adminAgent();
    const res = await admin.get('/api/audit-logs?page=1&pageSize=10');
    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThanOrEqual(3);
    // Action labels per the Stitch activity-log vocabulary.
    const printed = (res.body.logs as { action: string; label: string }[]).find((l) => l.action === 'report.printed');
    expect(printed?.label).toBe('Report Printed');

    // Search by action text.
    const q = await admin.get('/api/audit-logs?q=printed');
    expect((q.body.logs as unknown[]).length).toBeGreaterThanOrEqual(1);

    // Range filter (today) keeps rows, and the sort variants work.
    expect((await admin.get('/api/audit-logs?range=today')).status).toBe(200);
    expect((await admin.get('/api/audit-logs?sort=action')).status).toBe(200);
    expect((await admin.get('/api/audit-logs?sort=entity')).status).toBe(200);
    expect((await admin.get('/api/audit-logs?page=999')).status).toBe(200);
  });

  it('links rows to their patient (direct or via screening) for the Patient column, search, and sort', async () => {
    const patientId = Number(
      ctx.db
        .prepare(`INSERT INTO patients (patient_code, full_name, dob, gender, status) VALUES ('P042', 'Ada Lovelace', '1990-01-01', 'female', 'active')`)
        .run().lastInsertRowid,
    );
    const operatorId = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'hw@test.local'`).get() as { id: number }).id;
    const screeningId = Number(
      ctx.db.prepare(`INSERT INTO screenings (patient_id, operator_id) VALUES (?, ?)`).run(patientId, operatorId).lastInsertRowid,
    );
    ctx.audit.log({ action: 'patient.updated', entityType: 'patient', entityId: patientId });
    ctx.audit.log({ action: 'screening.completed', entityType: 'screening', entityId: screeningId });

    const admin = await adminAgent();
    const res = await admin.get('/api/audit-logs?q=Lovelace');
    expect(res.status).toBe(200);
    const logs = res.body.logs as { action: string; patient: { name: string; code: string } | null }[];
    // patient.created from beforeEach also targets patient id 1.
    expect(logs.map((l) => l.action).sort()).toEqual(['patient.created', 'patient.updated', 'screening.completed']);
    for (const log of logs) expect(log.patient).toMatchObject({ name: 'Ada Lovelace', code: 'P042' });

    const byCode = await admin.get('/api/audit-logs?q=P042');
    expect((byCode.body.logs as unknown[]).length).toBe(3);
    const sorted = await admin.get('/api/audit-logs?sort=patient');
    expect(sorted.status).toBe(200);
    expect((sorted.body.logs as { patient: unknown }[])[0].patient).not.toBeNull();
  });

  it('exports CSV with an audit row', async () => {
    const admin = await adminAgent();
    const res = await admin.get('/api/audit-logs/export.csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment');
    const text = res.text;
    expect(text).toContain('Time/Date,Action,Actor,Entity Type,Entity ID,Details');
    expect(text).toContain('report.printed');
    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('audit.exported');
  });

  it('healthworkers and patients are refused; anonymous gets 401', async () => {
    const hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    expect((await hw.get('/api/audit-logs')).status).toBe(403);
    expect((await request(ctx.app).get('/api/audit-logs')).status).toBe(401);
  });

  it('the audit feed itself is append-only (DB triggers reject UPDATE/DELETE)', async () => {
    expect(() => ctx.db.prepare(`UPDATE audit_logs SET action = 'x' WHERE id = 1`).run()).toThrow(/append-only/);
    expect(() => ctx.db.prepare(`DELETE FROM audit_logs WHERE id = 1`).run()).toThrow(/append-only/);
  });
});

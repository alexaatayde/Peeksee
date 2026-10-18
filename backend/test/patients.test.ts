import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

describe('patients', () => {
  let ctx: TestContext;
  let admin: ReturnType<typeof request.agent>;
  let hw: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    admin = request.agent(ctx.app);
    hw = request.agent(ctx.app);
    await admin.post('/api/auth/login').send({ email: 'admin@test.local', password: 'password-123' });
    await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  const validPatient = {
    fullName: 'Anthony Edward Stark',
    dob: '1970-05-29',
    gender: 'male',
    phone: '212-970-4133',
    email: 'tony@test.local',
    address: '10880 Malibu Point',
  };

  describe('CRUD', () => {
    it('creates a pending patient without a Patient ID, updates, soft-deletes', async () => {
      const created = await admin.post('/api/patients').send(validPatient);
      expect(created.status).toBe(201);
      expect(created.body.patient.status).toBe('pending');
      expect(created.body.patient.patient_code).toBeNull();
      const id = created.body.patient.id as number;

      const updated = await hw.patch(`/api/patients/${id}`).send({ phone: '555-0001' });
      expect(updated.status).toBe(200);
      expect(updated.body.patient.phone).toBe('555-0001');

      const list = await hw.get('/api/patients');
      expect(list.body.total).toBe(1);

      const del = await admin.delete(`/api/patients/${id}`);
      expect(del.status).toBe(200);
      expect((await hw.get('/api/patients')).body.total).toBe(0);
      // Row still exists with deleted_at set (soft delete).
      const row = ctx.db.prepare(`SELECT deleted_at FROM patients WHERE id = ?`).get(id) as { deleted_at: string | null };
      expect(row.deleted_at).not.toBeNull();
    });

    it('rejects invalid input with VALIDATION', async () => {
      const bad = await admin.post('/api/patients').send({ fullName: 'X', dob: 'not-a-date', gender: 'alien' });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('VALIDATION');
    });

    it('rejects duplicate patient emails with 409', async () => {
      await admin.post('/api/patients').send(validPatient);
      const dup = await admin.post('/api/patients').send(validPatient);
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('CONFLICT');
    });

    it('enforces role rules: patient cannot write, healthworker cannot delete', async () => {
      await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
      const patient = request.agent(ctx.app);
      await patient.post('/api/auth/login').send({ email: 'pt@test.local', password: 'password-123' });

      const created = await admin.post('/api/patients').send(validPatient);
      const id = created.body.patient.id as number;

      expect((await patient.post('/api/patients').send(validPatient)).status).toBe(403);
      expect((await patient.patch(`/api/patients/${id}`).send({ phone: 'x' })).status).toBe(403);
      expect((await patient.delete(`/api/patients/${id}`)).status).toBe(403);
      expect((await hw.delete(`/api/patients/${id}`)).status).toBe(403);
      expect((await request(ctx.app).post('/api/patients').send(validPatient)).status).toBe(401);
    });
  });

  describe('verification (Patient ID issuance)', () => {
    it('issues sequential unique Patient IDs and activates the linked account', async () => {
      // Two patients, verified in order.
      const a = await admin.post('/api/patients').send(validPatient);
      const b = await admin.post('/api/patients').send({ ...validPatient, email: 'pepper@test.local' });
      const verifyA = await admin.post(`/api/patients/${a.body.patient.id}/verify`);
      const verifyB = await admin.post(`/api/patients/${b.body.patient.id}/verify`);
      expect(verifyA.body.patient.patient_code).toBe('P001');
      expect(verifyB.body.patient.patient_code).toBe('P002');
      expect(verifyA.body.patient.status).toBe('active');

      // Duplicate issuance is refused.
      const again = await admin.post(`/api/patients/${a.body.patient.id}/verify`);
      expect(again.status).toBe(409);
    });

    it('activates the self-registered login account on verification', async () => {
      await request(ctx.app).post('/api/auth/register').send({
        role: 'patient',
        email: 'selfreg@test.local',
        password: 'password-123',
        fullName: 'Self Registered',
        dob: '1960-01-01',
        gender: 'female',
      });
      // Before EMAIL verification the account cannot sign in.
      const before = await request(ctx.app)
        .post('/api/auth/login')
        .send({ email: 'selfreg@test.local', password: 'password-123' });
      expect(before.status).toBe(403);
      expect(before.body.error.code).toBe('EMAIL_UNVERIFIED');

      // Complete email verification via the mock outbox (EMAIL_MODE=mock).
      const outbox = await admin.get('/api/emails/outbox?email=selfreg@test.local');
      expect(outbox.status).toBe(200);
      const body = outbox.body.messages[0].body as string;
      const token = body.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1];
      expect(token).toBeTruthy();
      const verifiedEmail = await request(ctx.app)
        .post('/api/auth/patient/verify-email')
        .send({ token });
      expect(verifiedEmail.status).toBe(200);

      // After email verification the account is still pending Admin
      // verification (Patient ID) — sign-in says so explicitly.
      const stillPending = await request(ctx.app)
        .post('/api/auth/login')
        .send({ email: 'selfreg@test.local', password: 'password-123' });
      expect(stillPending.status).toBe(403);
      expect(stillPending.body.error.code).toBe('PENDING_APPROVAL');

      // The pending patient shows up in the admin's pending queue.
      const pending = (await admin.get('/api/patients?status=pending')).body;
      expect(pending.total).toBe(1);
      const patientId = pending.patients[0].id as number;

      // Admin verifies → Patient ID issued → login account activates.
      const verified = await admin.post(`/api/patients/${patientId}/verify`);
      expect(verified.body.patient.patient_code).toBe('P001');

      const after = await request(ctx.app)
        .post('/api/auth/login')
        .send({ email: 'selfreg@test.local', password: 'password-123' });
      expect(after.status).toBe(200);
    });
  });

  describe('patient-role data isolation', () => {
    it('a patient can only read their own record and screenings', async () => {
      // Patient P1 (linked account) and P2 (unlinked).
      const p1 = await admin.post('/api/patients').send(validPatient);
      const p2 = await admin.post('/api/patients').send({ ...validPatient, email: 'other@test.local' });
      await admin.post(`/api/patients/${p1.body.patient.id}/verify`);
      await admin.post(`/api/patients/${p2.body.patient.id}/verify`);
      await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
      ctx.db.prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email='pt@test.local') WHERE id = ?`).run(
        p1.body.patient.id,
      );
      const patient = request.agent(ctx.app);
      await patient.post('/api/auth/login').send({ email: 'pt@test.local', password: 'password-123' });

      expect((await patient.get(`/api/patients/${p1.body.patient.id}`)).status).toBe(200);
      expect((await patient.get(`/api/patients/${p2.body.patient.id}`)).status).toBe(403);

      const list = await patient.get('/api/patients');
      expect(list.status).toBe(200);
      expect(list.body.total).toBe(1);
      expect(list.body.patients[0].id).toBe(p1.body.patient.id);
    });
  });

  describe('search, filter, pagination', () => {
    it('filters by query and status and paginates', async () => {
      await admin.post('/api/patients').send({ ...validPatient, fullName: 'Alice Alpha' });
      await admin.post('/api/patients').send({ ...validPatient, fullName: 'Bob Beta', email: 'bob@test.local' });
      await admin.post('/api/patients').send({ ...validPatient, fullName: 'Carol Gamma', email: 'carol@test.local' });
      const bob = (await hw.get('/api/patients?q=bob')).body;
      expect(bob.total).toBe(1);
      expect(bob.patients[0].full_name).toBe('Bob Beta');

      const pending = (await hw.get('/api/patients?status=pending')).body;
      expect(pending.total).toBe(3);

      const page = (await hw.get('/api/patients?pageSize=2&page=2&sort=name')).body;
      expect(page.patients.length).toBe(1);
      expect(page.total).toBe(3);
    });
  });

  describe('audit', () => {
    it('logs create, update, delete, verify, and record access', async () => {
      const created = await admin.post('/api/patients').send(validPatient);
      const id = created.body.patient.id as number;
      await hw.get(`/api/patients/${id}`);
      await hw.patch(`/api/patients/${id}`).send({ phone: '555-1111' });
      await admin.post(`/api/patients/${id}/verify`);
      await admin.delete(`/api/patients/${id}`);

      const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map(
        (r) => r.action,
      );
      expect(actions).toContain('patient.created');
      expect(actions).toContain('patient.record_viewed');
      expect(actions).toContain('patient.updated');
      expect(actions).toContain('patient.verified');
      expect(actions).toContain('patient.deleted');
    });
  });
});

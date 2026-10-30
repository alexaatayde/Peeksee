import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

/**
 * Portal isolation (auth hardening): each Stitch portal accepts only its own
 * account types, enforced server-side.
 *
 *   Admin Portal       (/api/auth/admin/*)        → roles superadmin, admin
 *   Health Worker Portal (/api/auth/healthworker/*) → role healthworker
 *   Patient Portal     (/api/auth/patient/*)      → role patient
 *
 * Sign-in verifies the password FIRST (generic error), then compares the
 * account's role to the portal (403 PORTAL_MISMATCH, no cookie, audited).
 * Sign-up assigns the role from the route; body role/portal/status fields
 * are ignored. Sessions carry a portal claim; patient-portal tokens are
 * rejected on operator route groups.
 */

const PORTAL_MESSAGE =
  'This account is not authorized to access this portal. Please use the correct portal for your account type.';

describe('portal authentication', () => {
  let ctx: TestContext;
  const passwords: Record<string, string> = {
    superadmin: 'superadmin-test-pw',
    admin: 'pw-admin-123',
    healthworker: 'pw-hw-123',
    patient: 'pw-patient-123',
  };

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local', passwords.admin);
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local', passwords.healthworker);
    await insertActiveUser(ctx.db, 'patient', 'patient@test.local', passwords.patient);
  });
  afterEach(() => ctx.cleanup());

  const emails = (): Record<string, string> => ({
    superadmin: ctx.config.SUPERADMIN_EMAIL,
    admin: 'admin@test.local',
    healthworker: 'hw@test.local',
    patient: 'patient@test.local',
  });

  describe('sign-in matrix (3 portals × 4 roles)', () => {
    const matrix: Record<string, Record<string, number>> = {
      admin: { superadmin: 200, admin: 200, healthworker: 403, patient: 403 },
      healthworker: { superadmin: 403, admin: 403, healthworker: 200, patient: 403 },
      patient: { superadmin: 403, admin: 403, healthworker: 403, patient: 200 },
    };

    for (const [portal, roles] of Object.entries(matrix)) {
      for (const [role, expected] of Object.entries(roles)) {
        it(`${portal} portal login as ${role} → ${expected}`, async () => {
          const res = await request(ctx.app)
            .post(`/api/auth/${portal}/login`)
            .send({ email: emails()[role], password: passwords[role] });
          expect(res.status).toBe(expected);
          if (expected === 403) {
            expect(res.body.error.code).toBe('PORTAL_MISMATCH');
            expect(res.body.error.message).toBe(PORTAL_MESSAGE);
            // No session cookie on a denied attempt.
            expect(res.headers['set-cookie']).toBeUndefined();
          }
          if (expected === 200) {
            expect(res.headers['set-cookie']).toBeDefined();
            expect(res.body.portal).toBe(portal);
          }
        });
      }
    }
  });

  it('wrong password on the wrong portal returns the generic invalid-credentials response', async () => {
    // A healthworker account with a wrong password via the PATIENT portal:
    // the response must not reveal which mistake was made.
    const res = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: emails().healthworker, password: 'not-the-password' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(res.body.error.message).toBe('Invalid email or password');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('denied sign-in attempts are audit-logged with attempted portal + actual role', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: emails().admin, password: passwords.admin });
    expect(res.status).toBe(403);

    const row = ctx.db
      .prepare(`SELECT action, details FROM audit_logs WHERE action = 'auth.portal_denied' ORDER BY id DESC LIMIT 1`)
      .get() as { action: string; details: string };
    expect(row.action).toBe('auth.portal_denied');
    const details = JSON.parse(row.details) as { attemptedPortal: string; actualRole: string; email: string };
    expect(details.attemptedPortal).toBe('patient');
    expect(details.actualRole).toBe('admin');
    expect(details.email).toBe(emails().admin);
    // No password data anywhere in the audit details.
    expect(JSON.stringify(details)).not.toContain(passwords.admin);
  });

  describe('sign-up matrix (3 portals × 3 attempted roles)', () => {
    const body = {
      fullName: 'Portal Signup',
      password: 'signup-pass-123',
      // Tampered fields: the server must ignore role/portal/status.
      role: 'superadmin',
      portal: 'admin',
      status: 'active',
    };

    const portalRoles: Record<string, string> = {
      admin: 'admin',
      healthworker: 'healthworker',
      patient: 'patient',
    };

    for (const portal of ['admin', 'healthworker', 'patient']) {
      it(`${portal} portal sign-up always creates a ${portalRoles[portal]} account (tampered body ignored)`, async () => {
        const res = await request(ctx.app)
          .post(`/api/auth/${portal}/signup`)
          .send({
            ...body,
            email: `signup-${portal}@test.local`,
            ...(portal === 'patient' ? { dob: '1960-01-01', gender: 'female' } : {}),
          });
        expect(res.status).toBe(201);
        expect(res.body.portal).toBe(portal);

        const user = ctx.db.prepare(`SELECT role, status FROM users WHERE email = ?`).get(`signup-${portal}@test.local`) as {
          role: string;
          status: string;
        };
        expect(user.role).toBe(portalRoles[portal]);
        // Staff requests wait for approval; patients are active at once (offline units).
        expect(user.status).toBe(portal === 'patient' ? 'active' : 'pending');
      });
    }
  });

  it('duplicate email across portals → 403 portal message; same portal → 409', async () => {
    // Register via the patient portal…
    await request(ctx.app).post('/api/auth/patient/signup').send({
      fullName: 'Dup Patient',
      email: 'dup@test.local',
      password: 'dup-pass-123',
      dob: '1960-01-01',
      gender: 'male',
    });
    // …then the same email on another portal → 403 PORTAL_MISMATCH (audited).
    const cross = await request(ctx.app).post('/api/auth/healthworker/signup').send({
      fullName: 'Dup Worker',
      email: 'dup@test.local',
      password: 'dup-pass-123',
    });
    expect(cross.status).toBe(403);
    expect(cross.body.error.code).toBe('PORTAL_MISMATCH');
    expect(cross.body.error.message).toBe(PORTAL_MESSAGE);

    // Same portal → the normal duplicate-email error.
    const same = await request(ctx.app).post('/api/auth/patient/signup').send({
      fullName: 'Dup Patient 2',
      email: 'dup@test.local',
      password: 'dup-pass-123',
      dob: '1960-01-01',
      gender: 'male',
    });
    expect(same.status).toBe(409);

    const denied = ctx.db
      .prepare(`SELECT details FROM audit_logs WHERE action = 'auth.portal_denied' AND details LIKE '%signup_duplicate_email%'`)
      .get() as { details: string } | undefined;
    expect(denied).toBeTruthy();
    expect(JSON.parse(denied!.details).attemptedPortal).toBe('healthworker');
  });

  describe('token portal binding', () => {
    async function agentFor(role: string, portal: string) {
      const agent = request.agent(ctx.app);
      const res = await agent
        .post(`/api/auth/${portal}/login`)
        .send({ email: emails()[role], password: passwords[role] });
      expect(res.status).toBe(200);
      return agent;
    }

    it('a patient-portal token is rejected on operator route groups', async () => {
      const patient = await agentFor('patient', 'patient');

      // Dashboard stats: no role restriction existed before — the portal
      // claim now closes it.
      const stats = await patient.get('/api/dashboard/stats');
      expect(stats.status).toBe(403);
      expect(stats.body.error.code).toBe('PORTAL_MISMATCH');

      // Camera / GPIO / print queue: role checks still run first.
      expect((await patient.get('/api/camera/status')).status).toBe(403);
      expect((await patient.get('/api/gpio/status')).status).toBe(403);
      expect((await patient.get('/api/print/queue')).status).toBe(403);

      // Screening write routes.
      expect((await patient.post('/api/screenings').send({ patientId: 1 })).status).toBe(403);
    });

    it('operator-portal tokens reach operator routes; each token reports its portal', async () => {
      const admin = await agentFor('superadmin', 'admin');
      const hw = await agentFor('healthworker', 'healthworker');

      expect((await admin.get('/api/dashboard/stats')).status).toBe(200);
      expect((await hw.get('/api/dashboard/stats')).status).toBe(200);
      expect((await hw.get('/api/camera/status')).status).toBe(200);

      const meAdmin = await admin.get('/api/auth/me');
      expect(meAdmin.body.portal).toBe('admin');
      const meHw = await hw.get('/api/auth/me');
      expect(meHw.body.portal).toBe('healthworker');
      const mePatient = await (await agentFor('patient', 'patient')).get('/api/auth/me');
      expect(mePatient.body.portal).toBe('patient');
      expect(mePatient.body.patientId).toBeNull(); // no linked patient record for the test user
    });

    it('shared read routes keep the own-record scoping for patient-portal tokens', async () => {
      // Create a verified patient linked to the patient login.
      const admin = await agentFor('superadmin', 'admin');
      const created = await admin
        .post('/api/patients')
        .send({ fullName: 'Linked Patient', dob: '1950-02-02', gender: 'female' });
      const verified = created; // the Patient ID is assigned at registration
      const patientRecord = verified.body.patient as { id: number };
      ctx.db
        .prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email = 'patient@test.local') WHERE id = ?`)
        .run(patientRecord.id);

      const patient = await agentFor('patient', 'patient');
      // Own record + own screenings list are reachable.
      expect((await patient.get(`/api/patients/${patientRecord.id}`)).status).toBe(200);
      expect((await patient.get(`/api/patients/${patientRecord.id}/screenings`)).status).toBe(200);
      // /me now surfaces the linked patient id (patient home redirect).
      expect((await patient.get('/api/auth/me')).body.patientId).toBe(patientRecord.id);
    });
  });

  it('an unknown portal route is rejected', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/bogus/login')
      .send({ email: emails().admin, password: passwords.admin });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
  });

  it('legacy /api/auth/login still works and derives the portal from the account role', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: emails().patient, password: passwords.patient });
    expect(res.status).toBe(200);
    expect(res.body.portal).toBe('patient');
    const me = await request(ctx.app).get('/api/auth/me').set('Cookie', res.headers['set-cookie'][0].split(';')[0]);
    expect(me.body.portal).toBe('patient');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Audit M1: a patient's new email becomes the account email only after its
 * owner confirms it from the emailed link. Until then the verified address
 * stays the sign-in and password-recovery address.
 */
let ctx: TestContext;
let pt: ReturnType<typeof request.agent>;
let ptId: number;
const PW = 'password-123';

beforeEach(async () => {
  ctx = await createTestContext({ APP_BASE_URL: 'http://192.168.1.50:3000' });
  ptId = await insertActiveUser(ctx.db, 'patient', 'old@test.local');
  pt = request.agent(ctx.app);
  expect((await pt.post(loginPath('old@test.local')).send({ email: 'old@test.local', password: PW })).status).toBe(200);
});
afterEach(() => ctx.cleanup());

const change = (agent: ReturnType<typeof request.agent>, email: string) => agent.post('/api/settings/email-change').send({ email });
const confirm = (token: string) => request(ctx.app).post('/api/auth/patient/confirm-email-change').send({ token });
const login = (email: string, password = PW) => request(ctx.app).post('/api/auth/patient/login').send({ email, password });
const mails = (to: string) =>
  ctx.db.prepare(`SELECT subject, body FROM email_outbox WHERE "to" = ? ORDER BY id`).all(to) as { subject: string; body: string }[];
const tokenFor = (to: string) => mails(to).at(-1)?.body.match(/\/confirm-email#token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
const userRow = (id = ptId) =>
  ctx.db.prepare(`SELECT email, pending_email, email_verified FROM users WHERE id = ?`).get(id) as {
    email: string;
    pending_email: string | null;
    email_verified: number;
  };

describe('patient email change', () => {
  it('validates the address: format, same address, address already in use', async () => {
    await insertActiveUser(ctx.db, 'healthworker', 'taken@test.local');
    expect((await change(pt, 'not-an-email')).status).toBe(400);
    expect((await change(pt, 'OLD@test.local')).status).toBe(400);
    const taken = await change(pt, 'taken@test.local');
    expect(taken.status).toBe(409);
    expect(userRow().pending_email).toBeNull();
  });

  it('holds the new address as pending, mails a link to it, and keeps the old one active', async () => {
    const res = await change(pt, ' new@test.local ');
    expect(res.status).toBe(202);
    expect(res.body.pendingEmail).toBe('new@test.local');
    expect(res.body.user).toMatchObject({ email: 'old@test.local', pendingEmail: 'new@test.local' });
    expect(userRow()).toEqual({ email: 'old@test.local', pending_email: 'new@test.local', email_verified: 1 });
    expect((await pt.get('/api/auth/me')).body.user.pendingEmail).toBe('new@test.local');

    const [mail] = mails('new@test.local');
    expect(mail.body).toContain('http://192.168.1.50:3000/confirm-email#token=');
    const token = tokenFor('new@test.local');
    const stored = ctx.db.prepare(`SELECT token_hash FROM email_tokens WHERE purpose = 'email_change'`).all() as { token_hash: string }[];
    expect(stored).toHaveLength(1);
    expect(stored[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(ctx.db.prepare(`SELECT details FROM audit_logs`).all())).not.toContain(token);

    // Before confirmation: sign-in and password recovery use the OLD address only.
    expect((await login('old@test.local')).status).toBe(200);
    expect((await login('new@test.local')).status).toBe(401);
    await request(ctx.app).post('/api/auth/patient/forgot-password').send({ email: 'new@test.local' });
    expect(mails('new@test.local').filter((m) => /reset/i.test(m.subject))).toHaveLength(0);
    await request(ctx.app).post('/api/auth/patient/forgot-password').send({ email: 'old@test.local' });
    expect(mails('old@test.local').filter((m) => /reset/i.test(m.subject))).toHaveLength(1);
  });

  it('confirming moves the account to the new verified address, once; the old address is told; the clinical record is unchanged', async () => {
    ctx.db.prepare(`INSERT INTO patients (full_name, dob, gender, email, status, user_id) VALUES ('Old Email', '1970-01-01', 'female', 'old@test.local', 'pending', ?)`).run(ptId);
    const before = ctx.db.prepare(`SELECT id, uuid, email, user_id FROM patients WHERE user_id = ?`).get(ptId);

    await change(pt, 'new@test.local');
    const token = tokenFor('new@test.local');
    const res = await confirm(token);
    expect(res.status).toBe(200);
    expect(userRow()).toEqual({ email: 'new@test.local', pending_email: null, email_verified: 1 });
    expect((await login('new@test.local')).status).toBe(200);
    expect((await login('old@test.local')).status).toBe(401);
    expect(mails('old@test.local').some((m) => m.subject === 'Your PeekSee email address was changed')).toBe(true);
    expect(mails('old@test.local').some((m) => m.body.includes('new@test.local'))).toBe(false);
    expect(ctx.db.prepare(`SELECT id, uuid, email, user_id FROM patients WHERE user_id = ?`).get(ptId)).toEqual(before);

    const reused = await confirm(token);
    expect(reused.status).toBe(400);
    expect(reused.body.error.code).toBe('TOKEN_USED');
  });

  it('a new request or a resend replaces the earlier link; expired and cancelled links are refused', async () => {
    await change(pt, 'first@test.local');
    const first = tokenFor('first@test.local');
    await change(pt, 'second@test.local');
    expect((await confirm(first)).body.error.code).toBe('INVALID_TOKEN');
    const second = tokenFor('second@test.local');
    expect((await pt.post('/api/settings/email-change/resend')).status).toBe(200);
    expect((await confirm(second)).body.error.code).toBe('INVALID_TOKEN');
    const third = tokenFor('second@test.local');
    expect(third).not.toBe(second);

    ctx.db.prepare(`UPDATE email_tokens SET expires_at = ? WHERE purpose = 'email_change'`).run(new Date(Date.now() - 1000).toISOString());
    expect((await confirm(third)).body.error.code).toBe('TOKEN_EXPIRED');

    await pt.post('/api/settings/email-change/resend');
    const fourth = tokenFor('second@test.local');
    expect((await pt.delete('/api/settings/email-change')).body.user.pendingEmail).toBeNull();
    expect((await confirm(fourth)).body.error.code).toBe('INVALID_TOKEN');
    expect(userRow().email).toBe('old@test.local');
    expect((await pt.post('/api/settings/email-change/resend')).status).toBe(409); // nothing pending
  });

  it('a token changes only its own account; an address taken meanwhile is refused and the link stays unused', async () => {
    const otherId = await insertActiveUser(ctx.db, 'patient', 'other@test.local');
    const other = request.agent(ctx.app);
    await other.post(loginPath('other@test.local')).send({ email: 'other@test.local', password: PW });
    await change(pt, 'shared@test.local');
    await change(other, 'shared@test.local');
    const tokens = mails('shared@test.local').map((m) => m.body.match(/#token=([A-Za-z0-9_-]+)/)![1]);

    // The other account's link, opened anywhere, changes only the other account.
    expect((await confirm(tokens[1])).status).toBe(200);
    expect(userRow(otherId).email).toBe('shared@test.local');
    expect(userRow().email).toBe('old@test.local');
    // Now taken: the first account's confirmation is refused, nothing changes.
    const late = await confirm(tokens[0]);
    expect(late.status).toBe(409);
    expect(userRow()).toMatchObject({ email: 'old@test.local', pending_email: 'shared@test.local' });
    expect((ctx.db.prepare(`SELECT used_at FROM email_tokens WHERE user_id = ? AND purpose = 'email_change'`).get(ptId) as { used_at: string | null }).used_at).toBeNull();
  });

  it('a deactivated account cannot confirm', async () => {
    await change(pt, 'new@test.local');
    ctx.db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(ptId);
    expect((await confirm(tokenFor('new@test.local'))).body.error.code).toBe('INVALID_TOKEN');
    expect(userRow().email).toBe('old@test.local');
  });

  it('the profile form can no longer switch a patient email directly; name changes still save', async () => {
    const direct = await pt.patch('/api/settings/profile').send({ fullName: 'Renamed Patient', email: 'sneaky@test.local' });
    expect(direct.status).toBe(409);
    expect(direct.body.error.code).toBe('EMAIL_CHANGE_NEEDS_VERIFICATION');
    expect(userRow().email).toBe('old@test.local');
    const ok = await pt.patch('/api/settings/profile').send({ fullName: 'Renamed Patient', email: 'old@test.local' });
    expect(ok.status).toBe(200);
    expect(ok.body.user.fullName).toBe('Renamed Patient');
  });

  it('only signed-in patients; staff profile email editing is unchanged', async () => {
    expect((await request(ctx.app).post('/api/settings/email-change').send({ email: 'x@test.local' })).status).toBe(401);
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: PW });
    expect((await change(hw, 'hw2@test.local')).status).toBe(403);
    expect((await hw.patch('/api/settings/profile').send({ fullName: 'Health Worker', email: 'hw2@test.local' })).status).toBe(200);
  });

  it('limits verification emails per account', async () => {
    for (let i = 0; i < 5; i++) expect((await change(pt, `n${i}@test.local`)).status).toBe(202);
    const limited = await change(pt, 'n6@test.local');
    expect(limited.status).toBe(429);
    expect(userRow().pending_email).toBe('n4@test.local');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import type { ConsentAdmin, OutboxEmail, SmtpAdmin } from '../lib/types';
import { useAuth, type Role } from '../stores/auth';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const err = (status: number, code: string, message: string, details?: unknown) => json({ error: { code, message, details } }, status);

const CARE_BODY = 'We collect your eye images and details to screen for cataract. Only your health center sees them.';
const RESEARCH_BODY = 'With your permission, de-identified eye images may be used to improve the AI. Withdraw any time.';

const CONSENT_V1: ConsentAdmin = {
  current: { seq: 1, label: 'v1', version: '2026-10-30', care: { title: null, body: null }, research: { title: null, body: null }, publishedAt: '2026-10-30 00:00:00' },
  nextLabel: 'v2',
  versions: [{ seq: 1, label: 'v1', version: '2026-10-30', publishedAt: '2026-10-30 00:00:00', publishedBy: null, textStored: false, agreed: { care: 31, research: 12 }, current: true }],
  draft: null,
};
const CONSENT_V2: ConsentAdmin = {
  ...CONSENT_V1,
  current: { seq: 2, label: 'v2', version: 'v2', care: { title: 'Consent to Eye Screening and Care', body: CARE_BODY }, research: { title: 'Consent to Use Images for Research', body: RESEARCH_BODY }, publishedAt: '2026-11-02 05:00:00' },
  nextLabel: 'v3',
  versions: [
    { seq: 2, label: 'v2', version: 'v2', publishedAt: '2026-11-02 05:00:00', publishedBy: 'System Admin', textStored: true, agreed: { care: 0, research: 0 }, current: true },
    { ...CONSENT_V1.versions[0], current: false },
  ],
};

const SMTP: SmtpAdmin = {
  source: 'env', configured: true, host: 'smtp.gmail.com', port: 587, secure: false, user: 'unit@gmail.com', from: 'PeekSee <unit@gmail.com>',
  passwordSet: true, appBaseUrl: 'http://192.168.1.50:3000', savedAt: null, savedBy: null, lastCheck: null, queue: { queued: 0, failed: 2, sentToday: 1 },
};
const OUTBOX: OutboxEmail[] = [
  { id: 3, to: 'p0***@gmail.com', type: 'Email verification', status: 'failed', tries: 3, queuedAt: '2026-11-02 01:14:00', sentAt: null, reason: 'SMTP auth error', canRetry: true },
  { id: 2, to: 'ma***@yahoo.com', type: 'Email verification', status: 'failed', tries: 0, queuedAt: '2026-11-01 09:02:00', sentAt: null, reason: 'Replaced by a newer verification email', canRetry: false },
  { id: 1, to: 'jd***@gmail.com', type: 'Test email', status: 'queued', tries: 0, queuedAt: '2026-11-01 07:40:00', sentAt: null, reason: 'Waiting for the network', canRetry: false },
];

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function stubApi(routes: Record<string, (call: Call) => Response>) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const call = { url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
      calls.push(call);
      const handler = routes[`${method} ${url.split('?')[0]}`];
      return Promise.resolve(handler ? handler(call) : json({}, 404));
    }),
  );
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderAt(path: string, role: Role | null = 'superadmin') {
  useAuth.setState(
    role
      ? {
          status: 'signedIn',
          user: { id: 1, email: `${role}@x.y`, fullName: 'System Admin', phone: null, role, status: 'active', facilityCode: null, lastLoginAt: null, subrole: role === 'healthworker' ? 'doctor' : null },
          portal: role === 'healthworker' ? 'healthworker' : 'admin',
          patientId: null,
        }
      : { status: 'signedOut', user: null, portal: null, patientId: null },
  );
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('access', () => {
  it.each([
    ['admin', '/admin/consent'],
    ['healthworker', '/admin/email'],
  ] as const)('%s opening %s is sent to /dashboard without calling SuperAdmin APIs', (role, path) => {
    stubApi({});
    renderAt(path, role);
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
    expect(calls.some((c) => c.url.startsWith('/api/system/') || c.url.startsWith('/api/email-outbox'))).toBe(false);
  });
});

describe('Consent Notice', () => {
  it('shows versions with real agreed counts; v1 is marked as having no stored text', async () => {
    stubApi({ 'GET /api/system/consent': () => json(CONSENT_V1) });
    renderAt('/admin/consent');
    const versions = await screen.findByRole('region', { name: 'Versions' });
    expect(await within(versions).findByText('v1')).toBeInTheDocument();
    expect(within(versions).getByText(/31 agreed · text not stored in PeekSee/)).toBeInTheDocument();
    expect(within(versions).getByText('Current')).toHaveClass('b-on');
    expect(screen.getByRole('button', { name: 'Publish as v2' })).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('Consent to Eye Screening and Care');
    expect(screen.getByLabelText('Notice text')).toHaveValue('');
  });

  it('edits both notices, saves a draft, and publishes after confirming', async () => {
    stubApi({
      'GET /api/system/consent': () => json(CONSENT_V1),
      'PUT /api/system/consent/draft': (c) => json({ ...CONSENT_V1, draft: { ...(c.body as object), savedAt: '2026-11-02T05:00:00.000Z', savedBy: 'System Admin' } }),
      'POST /api/system/consent/publish': () => json(CONSENT_V2, 201),
    });
    renderAt('/admin/consent');
    fireEvent.change(await screen.findByLabelText('Notice text'), { target: { value: CARE_BODY } });
    fireEvent.click(screen.getByRole('button', { name: 'Research · optional' }));
    expect(screen.getByLabelText('Title')).toHaveValue('Consent to Use Images for Research');
    fireEvent.change(screen.getByLabelText('Notice text'), { target: { value: RESEARCH_BODY } });

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText('Draft saved. Patients still see the published version.')).toBeInTheDocument();
    const expected = { care: { title: 'Consent to Eye Screening and Care', body: CARE_BODY }, research: { title: 'Consent to Use Images for Research', body: RESEARCH_BODY } };
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual(expected);

    fireEvent.click(screen.getByRole('button', { name: 'Publish as v2' }));
    const dialog = screen.getByRole('dialog', { name: 'Publish v2?' });
    expect(within(dialog).getByText(/Consents already given stay linked to the version the patient agreed to/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Publish v2' }));
    expect(await screen.findByText('Published v2. New sign-ups agree to this version from now on.')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual(expected);
    expect(screen.getByRole('button', { name: 'Publish as v3' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Versions' })).getByText('Retired')).toHaveClass('b-neu');
  });

  it('will not publish an empty notice', async () => {
    stubApi({ 'GET /api/system/consent': () => json(CONSENT_V1) });
    renderAt('/admin/consent');
    fireEvent.click(await screen.findByRole('button', { name: 'Publish as v2' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Write the care notice in full');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Email / SMTP', () => {
  it('shows settings without the password and the outbox with masked recipients', async () => {
    stubApi({ 'GET /api/system/smtp': () => json(SMTP), 'GET /api/email-outbox': () => json({ emails: OUTBOX, failed: 2 }) });
    renderAt('/admin/email');
    expect(await screen.findByLabelText('SMTP host')).toHaveValue('smtp.gmail.com');
    expect(screen.getByLabelText('App password')).toHaveValue('');
    expect(screen.getByLabelText('App password')).toHaveAttribute('placeholder', '•••••••••••• (saved)');
    expect(screen.getByText('Not tested')).toHaveClass('b-neu');
    expect(screen.getByText(/Using the SMTP_\* settings from the environment/)).toBeInTheDocument();

    const out = screen.getByRole('region', { name: 'Outbox' });
    expect(await within(out).findByText('p0***@gmail.com')).toHaveClass('mono');
    expect(within(out).getByText('2 failed')).toHaveClass('chip');
    expect(within(out).getByText('Queued', { selector: '.bd' })).toHaveClass('b-warn');
    expect(within(out).getByText('Waiting for the network')).toBeInTheDocument();
    expect(within(out).getAllByRole('button', { name: /Retry/ })).toHaveLength(1);
  });

  it('P5: expired and cancelled emails show as never sent, by purpose, without a retry', async () => {
    const base = { tries: 0, queuedAt: '2026-11-02 05:00:00', sentAt: null, canRetry: false };
    stubApi({
      'GET /api/system/smtp': () => json(SMTP),
      'GET /api/email-outbox': () =>
        json({
          emails: [
            { ...base, id: 7, to: 'pt***@test.local', type: 'Password reset', status: 'expired', reason: 'Link expired before it could be sent' },
            { ...base, id: 8, to: 'pt***@test.local', type: 'Email change confirmation', status: 'cancelled', reason: 'Its link is no longer valid' },
          ],
          failed: 0,
        }),
    });
    renderAt('/admin/email');
    const out = await screen.findByRole('region', { name: 'Outbox' });
    expect(await within(out).findByText('Expired', { selector: '.bd' })).toHaveClass('b-neu');
    expect(within(out).getByText('Cancelled', { selector: '.bd' })).toHaveClass('b-neu');
    expect(within(out).getByText('Password reset')).toBeInTheDocument();
    expect(within(out).getByText('Its link is no longer valid')).toBeInTheDocument();
    expect(within(out).queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument();
  });

  it('save sends the settings (blank password = keep) and reports a passed login test', async () => {
    stubApi({
      'GET /api/system/smtp': () => json(SMTP),
      'GET /api/email-outbox': () => json({ emails: [], failed: 0 }),
      'PUT /api/system/smtp': () => json({ ...SMTP, source: 'settings', port: 465, lastCheck: { ok: true, at: '2026-11-02T05:00:00.000Z', stage: null, hint: null } }),
    });
    renderAt('/admin/email');
    fireEvent.change(await screen.findByLabelText('Port'), { target: { value: '465' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText(/Saved. The server accepted the login/)).toBeInTheDocument();
    const body = calls.find((c) => c.method === 'PUT')!.body as Record<string, unknown>;
    expect(body).toEqual({ host: 'smtp.gmail.com', port: 465, user: 'unit@gmail.com', from: 'PeekSee <unit@gmail.com>', appBaseUrl: 'http://192.168.1.50:3000' });
    expect(screen.getByText('Connected')).toHaveClass('b-on');
  });

  it('a failed login test is not saved; "Save anyway" needs a second, explicit click', async () => {
    stubApi({
      'GET /api/system/smtp': () => json(SMTP),
      'GET /api/email-outbox': () => json({ emails: [], failed: 0 }),
      'PUT /api/system/smtp': (c) =>
        (c.body as { saveWithoutTest?: boolean }).saveWithoutTest
          ? json({ ...SMTP, source: 'settings' })
          : err(422, 'SMTP_TEST_FAILED', 'The new settings were not saved: The SMTP server rejected the login', { stage: 'auth' }),
    });
    renderAt('/admin/email');
    fireEvent.change(await screen.findByLabelText('App password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText(/The new settings were not saved/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }));
    expect(await screen.findByText(/Saved without a successful login test/)).toBeInTheDocument();
    const puts = calls.filter((c) => c.method === 'PUT').map((c) => c.body as Record<string, unknown>);
    expect(puts[0]).toMatchObject({ password: 'wrong' });
    expect(puts[0]).not.toHaveProperty('saveWithoutTest');
    expect(puts[1]).toMatchObject({ password: 'wrong', saveWithoutTest: true });
  });

  it('connection test and test email are reported differently; queued is never called sent', async () => {
    let mode = 0;
    stubApi({
      'GET /api/system/smtp': () => json({ ...SMTP, lastCheck: { ok: true, at: '2026-11-02T05:00:00.000Z', stage: null, hint: null } }),
      'GET /api/email-outbox': () => json({ emails: [], failed: 0 }),
      'POST /api/system/smtp/test': (c) => {
        if ((c.body as { mode: string }).mode === 'connection') return json({ mode: 'connection', ok: true, stage: null, hint: null });
        mode++;
        return mode === 1
          ? json({ mode: 'email', delivery: 'sent', to: 'su***@x.y', outboxId: 9, stage: null, hint: null })
          : json({ mode: 'email', delivery: 'queued', to: 'su***@x.y', outboxId: 10, stage: 'connect', hint: 'Could not open a connection' });
      },
    });
    renderAt('/admin/email');
    fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected and logged in to smtp.gmail.com. No email was sent.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send test email' }));
    expect(await screen.findByText(/The mail server accepted the test email for su\*\*\*@x\.y/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send test email' }));
    expect(await screen.findByText(/Not sent yet — the test email is queued for retry/)).toBeInTheDocument();
    expect(screen.queryByText(/accepted the test email/)).not.toBeInTheDocument();
  });

  it('warns that a localhost APP_BASE_URL is unreachable from phones', async () => {
    stubApi({ 'GET /api/system/smtp': () => json({ ...SMTP, appBaseUrl: 'http://localhost:5173' }), 'GET /api/email-outbox': () => json({ emails: [], failed: 0 }) });
    renderAt('/admin/email');
    expect(await screen.findByText(/localhost only works on this machine/)).toBeInTheDocument();
  });

  it('retry posts to the outbox endpoint and reports the honest result', async () => {
    stubApi({
      'GET /api/system/smtp': () => json(SMTP),
      'GET /api/email-outbox': () => json({ emails: OUTBOX, failed: 2 }),
      'POST /api/email-outbox/3/retry': () => json({ id: 3, delivery: 'queued', stage: 'auth', hint: 'login rejected' }),
    });
    renderAt('/admin/email');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry email to p0***@gmail.com' }));
    expect(await screen.findByText(/Still not sent to p0\*\*\*@gmail\.com — back in the queue/)).toBeInTheDocument();
  });
});

describe('Patient sign-up shows the published notice', () => {
  const NOTICE = {
    version: 'v2',
    seq: 2,
    consents: [
      { type: 'care', required: true, label: 'Screening and care', title: 'Consent to Eye Screening and Care', body: CARE_BODY },
      { type: 'research', required: false, label: 'Use of my eye images', title: 'Consent to Use Images for Research', body: RESEARCH_BODY },
    ],
  };

  function fillPatientForm() {
    fireEvent.change(screen.getByLabelText(/Full Name/), { target: { value: 'Anthony Stark' } });
    fireEvent.change(screen.getByLabelText(/Date of Birth/), { target: { value: '1970-05-29' } });
    fireEvent.change(screen.getByLabelText(/Gender/), { target: { value: 'male' } });
    fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: 'tony@example.com' } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByLabelText(/Confirm Password/), { target: { value: 'password-123' } });
  }

  it('care consent is required; the choice is sent with the notice version', async () => {
    stubApi({
      'GET /api/consents/notice': () => json(NOTICE),
      'POST /api/auth/patient/signup': () => json({ userId: 9, status: 'pending', email: { delivery: 'sent', message: 'Verification email sent.' } }, 201),
    });
    renderAt('/register/patient', null);
    const box = await screen.findByTestId('consent-notice');
    expect(within(box).getByText(CARE_BODY)).toBeInTheDocument();
    expect(within(box).getByText(RESEARCH_BODY)).toBeInTheDocument();

    fillPatientForm();
    fireEvent.click(screen.getByRole('button', { name: /Register Patient/ }));
    expect(await within(box).findByRole('alert')).toHaveTextContent('Consent to screening and care is required');
    expect(calls.some((c) => c.url.includes('/signup'))).toBe(false);

    fireEvent.click(within(box).getByLabelText(/I agree: Consent to Eye Screening and Care/));
    fireEvent.click(screen.getByRole('button', { name: /Register Patient/ }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('/signup'))).toBe(true));
    expect((calls.find((c) => c.url.includes('/signup'))!.body as { consent: unknown }).consent).toEqual({ noticeVersion: 'v2', care: true, research: false });
  });
});

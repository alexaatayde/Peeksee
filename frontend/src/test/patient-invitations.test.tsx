import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ActivateAccount } from '../pages/ActivateAccount';
import { PatientNew } from '../pages/PatientNew';
import { InvitationCard } from '../components/hw/InvitationCard';
import type { InvitationStatus } from '../lib/types';
import { useAuth, type AuthUser } from '../stores/auth';

/** P6: walk-in account invitations (UI only; the server decides). */

const TOKEN = 'B'.repeat(43);
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

type Call = { url: string; method: string; body: Record<string, unknown> };
function stub(handler: (c: Call) => Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const c = { url: String(input), method: init?.method ?? 'GET', body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} };
      calls.push(c);
      return handler(c);
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Activate account (public page)', () => {
  const renderPage = (hash: string) => {
    window.history.replaceState(null, '', `/activate-account${hash}`);
    return render(
      <MemoryRouter>
        <ActivateAccount />
      </MemoryRouter>,
    );
  };

  it('checks the link, removes the token from the address bar, and activates with a confirmed password', async () => {
    const calls = stub((c) =>
      c.url.endsWith('/check')
        ? json({ ok: true, email: 'maria@example.com' })
        : json({ ok: true, email: 'maria@example.com', message: 'Your account is active. Sign in with your email address and new password.' }),
    );
    renderPage(`#token=${TOKEN}`);
    expect(await screen.findByRole('heading', { name: 'Activate your account' })).toBeInTheDocument();
    expect(window.location.href).not.toContain(TOKEN);
    expect(screen.getByText('maria@example.com')).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ url: '/api/auth/patient/invitation/check', body: { token: TOKEN } });

    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'Chosen-pass-1' } });
    fireEvent.change(screen.getByLabelText(/^Confirm new password/), { target: { value: 'different' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activate account' }));
    expect(await screen.findByText('The passwords do not match')).toBeInTheDocument();
    expect(calls).toHaveLength(1);

    fireEvent.change(screen.getByLabelText(/^Confirm new password/), { target: { value: 'Chosen-pass-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activate account' }));
    expect(await screen.findByRole('heading', { name: 'Your account is active' })).toBeInTheDocument();
    expect(calls[1]).toMatchObject({ url: '/api/auth/patient/invitation/accept', body: { token: TOKEN, password: 'Chosen-pass-1' } });
    expect(screen.getByRole('link', { name: 'Sign in to the Patient Portal' })).toHaveAttribute('href', '/login/patient');
    expect(screen.queryByLabelText(/^New password/)).toBeNull(); // no second redemption from this page
  });

  it.each([
    ['TOKEN_EXPIRED', 'Invitation expired', /send you a new invitation/],
    ['TOKEN_USED', 'Invitation already used', /Forgot password/],
    ['TOKEN_REVOKED', 'Link not valid', /send you a new invitation/],
    ['INVALID_TOKEN', 'Link not valid', /send you a new invitation/],
  ])('%s shows its own state, without a password form', async (code, title, next) => {
    stub(() => json({ error: { code, message: `server says ${code}` } }, 400));
    renderPage(`#token=${TOKEN}`);
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(`server says ${code}`);
    expect(screen.getByText(next)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^New password/)).toBeNull();
  });

  it('a link without a token is invalid and calls nothing', async () => {
    const calls = stub(() => json({}));
    renderPage('');
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('the server password rules are shown on the field; the link stays usable', async () => {
    stub((c) => (c.url.endsWith('/check') ? json({ ok: true, email: 'm@e.com' }) : json({ error: { code: 'VALIDATION', message: 'Use at least 12 characters' } }, 400)));
    renderPage(`#token=${TOKEN}`);
    await screen.findByRole('heading', { name: 'Activate your account' });
    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'eightchr' } });
    fireEvent.change(screen.getByLabelText(/^Confirm new password/), { target: { value: 'eightchr' } });
    fireEvent.click(screen.getByRole('button', { name: 'Activate account' }));
    expect(await screen.findByText('Use at least 12 characters')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Activate your account' })).toBeInTheDocument();
  });
});

const STATUS: InvitationStatus = {
  account: 'awaiting_activation',
  email: 'maria@example.com',
  invitation: { state: 'active', issuedAt: '2026-12-14 01:00:00', expiresAt: '2026-12-15T01:00:00.000Z', usedAt: null },
  delivery: { status: 'queued', attempts: 0, updatedAt: '2026-12-14 01:00:00', message: 'Waiting to be sent. PeekSee retries automatically while the email server is unreachable.' },
  canSend: true,
  canRevoke: true,
};

describe('Invitation card (patient record)', () => {
  it('shows account, link and email state honestly; resend reports an undelivered email as not delivered', async () => {
    const calls = stub((c) =>
      c.method === 'POST'
        ? json({ ...STATUS, delivery: { ...STATUS.delivery!, status: 'queued' } })
        : json(STATUS),
    );
    render(<InvitationCard patientId="p-1" />);
    const card = await screen.findByRole('region', { name: 'Account Invitation' });
    expect(within(card).getByText('Not activated yet')).toHaveClass('b-warn');
    expect(within(card).getByText('Email queued')).toBeInTheDocument();
    expect(within(card).getByText(/Waiting to be sent/)).toBeInTheDocument();
    expect(within(card).queryByText(/Email sent/)).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Resend invitation' }));
    expect(await within(card).findByText(/The email has not been delivered yet/)).toBeInTheDocument();
    expect(calls.at(-1)).toMatchObject({ url: '/api/patients/p-1/invitation', method: 'POST' });
  });

  it('withdrawing needs a confirmation', async () => {
    const calls = stub((c) => (c.method === 'POST' ? json({ ...STATUS, invitation: { ...STATUS.invitation, state: 'revoked' }, canRevoke: false }) : json(STATUS)));
    render(<InvitationCard patientId="p-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw invitation' }));
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    expect(await screen.findByText(/Its link no longer works/)).toBeInTheDocument();
    expect(calls.at(-1)).toMatchObject({ url: '/api/patients/p-1/invitation/revoke', method: 'POST' });
    expect(screen.queryByRole('button', { name: 'Withdraw invitation' })).toBeNull();
  });

  it('an activated account: no actions; a failed email says so', async () => {
    stub(() => json({ ...STATUS, account: 'active', invitation: { ...STATUS.invitation, state: 'used' }, delivery: { ...STATUS.delivery!, status: 'failed', message: 'The email could not be delivered.' }, canSend: false, canRevoke: false }));
    render(<InvitationCard patientId="p-1" />);
    expect(await screen.findByText('Activated')).toHaveClass('b-ok');
    expect(screen.getByText('Email failed')).toHaveClass('b-alert');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a record without an account shows no card', async () => {
    stub(() => json({ ...STATUS, account: 'none', email: null, invitation: { ...STATUS.invitation, state: 'none' }, delivery: null, canSend: false, canRevoke: false }));
    const { container } = render(<InvitationCard patientId="p-1" />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

describe('Register patient (walk-in) with an invitation', () => {
  function renderAs(user: Partial<AuthUser>) {
    useAuth.setState({
      status: 'signedIn',
      user: { id: 1, email: 'x@y.z', fullName: 'Desk', phone: null, status: 'active', facilityCode: null, lastLoginAt: null, role: 'healthworker', ...user } as AuthUser,
      portal: 'healthworker',
      patientId: null,
    });
    return render(
      <MemoryRouter initialEntries={['/patients/new']}>
        <Routes>
          <Route path="/patients/new" element={<PatientNew />} />
          <Route path="/patients/:id" element={<p>Patient record opened</p>} />
        </Routes>
      </MemoryRouter>,
    );
  }
  const fill = (email = '') => {
    fireEvent.change(screen.getByLabelText(/Full Name/), { target: { value: 'Maria Santos' } });
    fireEvent.change(screen.getByLabelText(/Date of Birth/), { target: { value: '1958-04-12' } });
    fireEvent.change(screen.getByLabelText(/Gender/), { target: { value: 'female' } });
    if (email) fireEvent.change(screen.getByLabelText(/Email Address/), { target: { value: email } });
  };
  const inviteBox = () => screen.getByRole('checkbox', { name: /Email the patient an invitation/ });

  it('Secretary: the invitation needs an email; it is sent with the registration', async () => {
    const calls = stub(() => json({ patient: { id: 'p-new' }, invitation: STATUS }, 201));
    renderAs({ subrole: 'secretary' });
    fill();
    expect(inviteBox()).toBeDisabled();
    expect(screen.getByText('Enter an email address to send an invitation.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Email Address/), { target: { value: 'maria@example.com' } });
    expect(inviteBox()).toBeEnabled();
    expect(inviteBox()).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Create Patient' }));
    expect(await screen.findByText('Patient record opened')).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ url: '/api/patients', method: 'POST', body: { email: 'maria@example.com', invite: true } });
    expect(calls[0].body).not.toHaveProperty('password');
  });

  it('unticked: the record is registered without an invitation', async () => {
    const calls = stub(() => json({ patient: { id: 'p-new' } }, 201));
    renderAs({ subrole: 'secretary' });
    fill('maria@example.com');
    fireEvent.click(inviteBox());
    fireEvent.click(screen.getByRole('button', { name: 'Create Patient' }));
    await screen.findByText('Patient record opened');
    expect(calls[0].body.invite).toBe(false);
  });

  it('possible duplicates are shown for review; "different person" registers with the review recorded', async () => {
    const calls = stub((c) =>
      c.body.duplicatesReviewed
        ? json({ patient: { id: 'p-new' } }, 201)
        : json(
            {
              error: {
                code: 'POSSIBLE_DUPLICATE',
                message: 'This patient may already be registered.',
                details: { matches: [{ id: 'p-old', patient_code: 'PK01-P0007', full_name: 'Maria Santos', dob: '1958-04-12', reason: 'name_and_dob', account: 'none' }] },
              },
            },
            409,
          ),
    );
    renderAs({ subrole: 'secretary' });
    fill('maria@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Create Patient' }));
    const list = await screen.findByRole('list', { name: 'Matching records' });
    expect(within(list).getByRole('link', { name: 'Maria Santos' })).toHaveAttribute('href', '/patients/p-old');
    expect(within(list).getByText('PK01-P0007')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Different person — register anyway' }));
    await screen.findByText('Patient record opened');
    expect(calls[1].body).toMatchObject({ duplicatesReviewed: true, invite: true, email: 'maria@example.com' });
  });

  it('staff without patients.invite never see the invitation option', () => {
    stub(() => json({}));
    renderAs({ subrole: 'doctor' });
    expect(screen.queryByRole('checkbox', { name: /invitation/ })).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountLinkPanel } from '../components/patient/AccountLinkPanel';
import { PatientProvider } from '../components/patient/PatientContext';
import { AccountLinkCard } from '../components/hw/AccountLinkCard';
import type { Patient, PatientAccount } from '../lib/types';

/**
 * Audit H1: account-linking screens on top of the existing backend
 * (POST /api/patients/me/link-code, POST /api/patients/:id/link-account).
 */

const live = vi.hoisted(() => ({ patient: [] as ((u: unknown) => void)[] }));
vi.mock('../lib/liveUpdates', () => ({
  subscribeAppointmentUpdates: () => () => undefined,
  subscribePatientUpdates: (h: (u: unknown) => void) => {
    live.patient.push(h);
    return () => {
      live.patient = live.patient.filter((x) => x !== h);
    };
  },
}));

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function record(verifiedAt: string | null) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    patient_code: 'PK01-P0007',
    user_id: 9,
    full_name: 'Maria Santos',
    dob: '1970-05-29',
    gender: 'female',
    phone: null,
    email: 'maria@x.y',
    address: null,
    status: 'active',
    verified_by: verifiedAt ? 3 : null,
    verified_at: verifiedAt,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
  };
}

describe('patient portal: Link Your Patient Record', () => {
  let state: { linkedAt: string | null; codes: number; expiresInMs: number };

  beforeEach(() => {
    live.patient = [];
    state = { linkedAt: null, codes: 0, expiresInMs: 15 * 60_000 };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/patients/me') return json({ patient: record(state.linkedAt) });
        if (url === '/api/patients/me/link-code' && init?.method === 'POST') {
          state.codes += 1;
          return json(
            { code: state.codes === 1 ? 'AB12-CD34' : 'EF56-GH78', expiresAt: new Date(Date.now() + state.expiresInMs).toISOString(), ttlMinutes: 15 },
            201,
          );
        }
        return json({ error: { code: 'NOT_FOUND' } }, 404);
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const renderPanel = () =>
    render(
      <PatientProvider>
        <AccountLinkPanel />
      </PatientProvider>,
    );

  it('shows the code with its expiry, replaces it on request, and never stores it', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    renderPanel();
    expect(await screen.findByText('Not linked yet')).toBeInTheDocument();
    expect(screen.getByText(/staff check a valid ID first/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show my linking code' }));
    expect(await screen.findByText('AB12-CD34')).toBeInTheDocument();
    expect(screen.getByText(/Expires at/)).toBeInTheDocument();
    expect(screen.getByText(/1[45]:\d\d/)).toBeInTheDocument(); // time left

    fireEvent.click(screen.getByRole('button', { name: 'Get a new code' }));
    expect(await screen.findByText('EF56-GH78')).toBeInTheDocument();
    expect(screen.queryByText('AB12-CD34')).toBeNull();

    expect(setItem).not.toHaveBeenCalled();
    expect(window.location.href).not.toContain('AB12');
    setItem.mockRestore();
  });

  it('an expired code is hidden and a new one is offered', async () => {
    state.expiresInMs = -1000;
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Show my linking code' }));
    expect(await screen.findByText(/This code has expired/)).toBeInTheDocument();
    expect(screen.queryByText('AB12-CD34')).toBeNull();
    expect(screen.getByRole('button', { name: 'Get a new code' })).toBeEnabled();
  });

  it('a linked account shows its status and no code button', async () => {
    state.linkedAt = '2026-11-16 08:00:00';
    renderPanel();
    expect(await screen.findByText(/Your account is linked to your patient record \(Patient ID PK01-P0007\)/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /linking code|new code/i })).toBeNull();
  });

  it('updates live when staff link the account, and drops the code', async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Show my linking code' }));
    expect(await screen.findByText('AB12-CD34')).toBeInTheDocument();
    state.linkedAt = '2026-11-16 08:00:00';
    act(() => live.patient.forEach((h) => h({ patientId: 'x', reason: 'account_linked' })));
    expect(await screen.findByText(/Your account is linked/)).toBeInTheDocument();
    expect(screen.queryByText('AB12-CD34')).toBeNull();
  });
});

describe('patient record: Online Account (staff)', () => {
  const PATIENT = record(null) as unknown as Patient;
  const UNLINKED: PatientAccount = { linked: false, email: 'maria@x.y', identityConfirmedAt: null, confirmedBy: null };
  const LINKED: PatientAccount = { linked: true, email: 'maria@x.y', identityConfirmedAt: '2026-11-16 08:00:00', confirmedBy: 3 };
  afterEach(() => vi.unstubAllGlobals());

  function stubLink(response: () => Promise<Response>) {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === `/api/patients/${PATIENT.id}/link-account` && init?.method === 'POST') return response();
      return json({ error: { code: 'NOT_FOUND' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function openDialog() {
    fireEvent.click(screen.getByRole('button', { name: /link online account/i }));
    return screen.getByRole('dialog');
  }

  it('requires the ID check and a full code before linking, then shows the linked state in place', async () => {
    const fetchMock = stubLink(() => json({ patient: record('2026-11-16 08:00:00'), account: LINKED }));
    const onLinked = vi.fn();
    const { rerender } = render(<AccountLinkCard patient={PATIENT} account={UNLINKED} canLink onLinked={onLinked} />);
    expect(screen.getByText('Not linked')).toBeInTheDocument();
    openDialog();
    const submit = screen.getByRole('button', { name: 'Link Account' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Linking code'), { target: { value: 'ab12 cd34' } });
    expect(submit).toBeDisabled(); // ID not confirmed yet
    fireEvent.click(screen.getByRole('checkbox'));
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    await waitFor(() => expect(onLinked).toHaveBeenCalledWith(expect.objectContaining({ id: PATIENT.id }), LINKED));
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({ code: 'ab12 cd34' }); // the server normalizes; no email is ever sent
    expect(screen.queryByRole('dialog')).toBeNull();

    rerender(<AccountLinkCard patient={PATIENT} account={LINKED} canLink onLinked={onLinked} />);
    expect(screen.getByText('Linked')).toBeInTheDocument();
    expect(screen.getByText(/Account linked\. The patient can now see released screening reports/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /link online account/i })).toBeNull();
  });

  it.each([
    ['LINK_CODE_EXPIRED', 'This code has expired (codes last 15 minutes).', /Get a new code/],
    ['LINK_CODE_USED', 'This code has already been used.', /Get a new code/],
    ['LINK_CODE_INVALID', 'This code is not valid.', /Check each character/],
    ['TOO_MANY_ATTEMPTS', 'Too many wrong codes.', /Wait a few minutes/],
    ['ALREADY_LINKED', 'This account is already linked to another patient record.', null],
  ])('%s: shows the server reason and stays unlinked', async (code, message, next) => {
    stubLink(() => json({ error: { code, message } }, code === 'TOO_MANY_ATTEMPTS' ? 429 : code === 'ALREADY_LINKED' ? 409 : 400));
    const onLinked = vi.fn();
    render(<AccountLinkCard patient={PATIENT} account={UNLINKED} canLink onLinked={onLinked} />);
    const dialog = openDialog();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText('Linking code'), { target: { value: 'AB12-CD34' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link Account' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    if (next) expect(alert).toHaveTextContent(next);
    expect(onLinked).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  it('closing the dialog clears the typed code', () => {
    stubLink(() => json({}));
    render(<AccountLinkCard patient={PATIENT} account={UNLINKED} canLink onLinked={vi.fn()} />);
    openDialog();
    fireEvent.change(screen.getByLabelText('Linking code'), { target: { value: 'AB12-CD34' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    openDialog();
    expect(screen.getByLabelText('Linking code')).toHaveValue('');
  });

  it('no link action without permission; a walk-in record with no account can still be linked', () => {
    stubLink(() => json({}));
    const { rerender } = render(<AccountLinkCard patient={PATIENT} account={UNLINKED} canLink={false} onLinked={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /link online account/i })).toBeNull();
    rerender(
      <AccountLinkCard patient={PATIENT} account={{ linked: false, email: null, identityConfirmedAt: null, confirmedBy: null }} canLink onLinked={vi.fn()} />,
    );
    expect(screen.getByText('No account')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /link online account/i })).toBeInTheDocument();
  });
});

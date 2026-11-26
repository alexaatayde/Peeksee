import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ConsentPrivacyPanel } from '../components/patient/ConsentPrivacyPanel';
import { PatientProvider } from '../components/patient/PatientContext';

/** Audit H7: the patient's own consent view and research withdrawal. */

const RECORD = '33333333-3333-4333-8333-333333333333';
const NOTICE = {
  version: 'v3',
  seq: 3,
  consents: [
    { type: 'care', required: true, label: 'Screening and care', title: 'Care consent', body: 'We screen your eyes.' },
    { type: 'research', required: false, label: 'Research', title: 'Research consent', body: 'Images may train the AI.' },
  ],
};
const state = (decision: string | null, version = 'v3') =>
  decision
    ? { decision, noticeVersion: version, method: 'online', at: '2026-11-10 09:00:00', uuid: `u-${decision}` }
    : { decision: null, noticeVersion: null, method: null, at: null, uuid: null };
const hist = (id: string, type: string, decision: string) => ({
  id,
  type,
  decision,
  noticeVersion: 'v3',
  method: 'online',
  signedBy: null,
  signerRelationship: null,
  hasSignature: 0,
  at: '2026-11-10 09:00:00',
});

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

interface Server {
  research: string | null;
  careVersion?: string;
  consentsStatus?: number;
  withdraw?: () => Promise<Response>;
}
function stub(server: Server) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/patients/me')
      return json({ patient: { id: RECORD, patient_code: 'PK01-P0003', full_name: 'Rosa Diaz', dob: '1980-01-01', gender: 'female', phone: null, address: null, verified_at: null } });
    if (url === '/api/consents/notice') return json(NOTICE);
    if (url === `/api/patients/${RECORD}/consents`) {
      if (server.consentsStatus) return json({ error: { code: 'INTERNAL', message: 'Server unavailable' } }, server.consentsStatus);
      const history = server.research === null && server.careVersion === undefined
        ? []
        : [hist('h1', 'care', 'granted'), ...(server.research ? [hist('h2', 'research', server.research === 'withdrawn' ? 'granted' : server.research)] : []), ...(server.research === 'withdrawn' ? [hist('h3', 'research', 'withdrawn')] : [])].reverse();
      return json({ current: { care: state(server.careVersion === undefined && server.research === null ? null : 'granted', server.careVersion ?? 'v3'), research: state(server.research) }, history });
    }
    if (url === '/api/patients/me/consents/research' && init?.method === 'POST') {
      if (server.withdraw) return server.withdraw();
      server.research = 'withdrawn';
      return json({ consents: { care: state('granted'), research: state('withdrawn') }, replayed: false });
    }
    return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const withdrawCalls = (f: ReturnType<typeof stub>) =>
  f.mock.calls.filter(([u, i]) => String(u) === '/api/patients/me/consents/research' && i?.method === 'POST');

const renderPanel = () =>
  render(
    <PatientProvider>
      <ConsentPrivacyPanel />
    </PatientProvider>,
  );

afterEach(() => vi.unstubAllGlobals());

describe('Consent & Privacy (patient portal)', () => {
  it('shows current care and research decisions with date, notice version and method, plus the history', async () => {
    stub({ research: 'granted' });
    renderPanel();
    const care = await screen.findByTestId('consent-care');
    expect(within(care).getByText('Agreed')).toBeInTheDocument();
    expect(within(care).getByText(/notice v3 · Online sign-up/)).toBeInTheDocument();
    expect(within(care).getByText(/talk to staff at the health center/)).toBeInTheDocument();
    // Care consent is view-only for patients.
    expect(within(care).queryByRole('button')).toBeNull();
    const research = screen.getByTestId('consent-research');
    expect(within(research).getByText('Agreed')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show consent history (2)' }));
    const list = screen.getByRole('list', { name: 'Consent history' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list).toHaveTextContent('Use of my eye images for AI research: Agreed · notice v3 · Online sign-up');
  });

  it('withdraws research consent after an explicit confirmation, once, and refreshes', async () => {
    const fetchMock = stub({ research: 'granted' });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw research consent' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Withdraw research consent' });
    expect(dialog).toHaveTextContent('will not be used for AI research from now on');
    expect(dialog).toHaveTextContent('cannot be undone');
    expect(dialog).toHaveTextContent('screenings, reports, appointments and account stay exactly as they are');
    expect(withdrawCalls(fetchMock)).toHaveLength(0);

    const yes = within(dialog).getByRole('button', { name: 'Yes, withdraw' });
    await waitFor(() => expect(yes).toBeEnabled()); // waits for the notice version
    fireEvent.click(yes);
    fireEvent.click(yes); // double tap

    expect(await screen.findByText('Your research consent has been withdrawn.')).toBeInTheDocument();
    expect(withdrawCalls(fetchMock)).toHaveLength(1);
    const body = JSON.parse(String(withdrawCalls(fetchMock)[0][1]?.body));
    expect(body).toMatchObject({ decision: 'withdrawn', noticeVersion: 'v3' });
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(within(screen.getByTestId('consent-research')).getByText('Withdrawn')).toBeInTheDocument());
    expect(within(screen.getByTestId('consent-care')).getByText('Agreed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw research consent' })).toBeNull();
  });

  it('"Keep my consent" closes without recording anything', async () => {
    const fetchMock = stub({ research: 'granted' });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw research consent' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep my consent' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(withdrawCalls(fetchMock)).toHaveLength(0);
  });

  it.each([['declined'], ['withdrawn']])('no withdrawal action when research is %s', async (research) => {
    stub({ research });
    renderPanel();
    await screen.findByTestId('consent-research');
    expect(screen.queryByRole('button', { name: 'Withdraw research consent' })).toBeNull();
  });

  it('shows the server reason when a withdrawal is refused and re-reads the records', async () => {
    const fetchMock = stub({
      research: 'granted',
      withdraw: () => json({ error: { code: 'RESEARCH_NOT_GRANTED', message: 'There is no research consent to withdraw.' } }, 409),
    });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw research consent' }));
    const yes = screen.getByRole('button', { name: 'Yes, withdraw' });
    await waitFor(() => expect(yes).toBeEnabled());
    const loadsBefore = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/consents')).length;
    fireEvent.click(yes);
    expect(await screen.findByText('There is no research consent to withdraw.')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/consents')).length).toBeGreaterThan(loadsBefore));
    expect(screen.queryByText('Your research consent has been withdrawn.')).toBeNull();
  });

  it('empty and error states', async () => {
    stub({ research: null });
    const { unmount } = renderPanel();
    expect(await screen.findByText(/No consent is recorded for your account yet/)).toBeInTheDocument();
    unmount();
    stub({ research: 'granted', consentsStatus: 500 });
    renderPanel();
    expect(await screen.findByText('Server unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows the published notice and the version the patient consented under', async () => {
    stub({ research: 'granted', careVersion: 'v2' });
    renderPanel();
    await screen.findByTestId('consent-care');
    fireEvent.click(screen.getByRole('button', { name: 'View consent notice' }));
    const dialog = screen.getByRole('dialog', { name: 'Consent notice' });
    expect(await within(dialog).findByText(/Current version v3 · you consented under version v2/)).toBeInTheDocument();
    expect(within(dialog).getByText('We screen your eyes.')).toBeInTheDocument();
    expect(within(dialog).getByText('Images may train the AI.')).toBeInTheDocument();
  });
});

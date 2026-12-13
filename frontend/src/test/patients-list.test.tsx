import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Patients } from '../pages/Patients';
import { PatientProfile } from '../pages/PatientProfile';
import { canAccessRoute } from '../lib/access';
import { useAuth } from '../stores/auth';
import type { PatientListItem } from '../lib/types';

/** Audit H3: the clinic Patient List on GET /api/patients. */

vi.mock('../lib/offline/store', () => ({
  cachePatient: vi.fn().mockResolvedValue(undefined),
  cachedPatient: vi.fn().mockResolvedValue(null),
  pendingWritesFor: vi.fn().mockResolvedValue([]),
  queueWrite: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/offline/sync', () => ({ syncNow: vi.fn() }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function row(n: number, extra: Partial<PatientListItem> = {}): PatientListItem {
  return {
    id: uuid(n),
    patient_code: `PK01-P${String(n).padStart(4, '0')}`,
    full_name: `Patient ${n}`,
    dob: '1960-01-01',
    gender: 'female',
    status: 'active',
    account: 'none',
    created_at: '2026-11-01 08:00:00',
    updated_at: '2026-11-01 08:00:00',
    ...extra,
  };
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

/** Records each list query; `respond` builds the answer from the query string. */
function stubList(respond: (qs: URLSearchParams) => Promise<Response> | Response) {
  const queries: URLSearchParams[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/patients?')) {
      const qs = new URLSearchParams(url.split('?')[1]);
      queries.push(qs);
      return Promise.resolve(respond(qs));
    }
    return json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return queries;
}
const page = (patients: PatientListItem[], total = patients.length) => json({ patients, total, page: 1, pageSize: 10 });

function renderList(url = '/patients') {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/patients" element={<Patients />} />
        <Route path="/patients/new" element={<p>Registration page</p>} />
        <Route path="/patients/:id" element={<PatientProfile />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() =>
  useAuth.setState({ user: { id: 3, email: 'hw@x.y', fullName: 'HW', role: 'healthworker', subrole: 'secretary', status: 'active' } as never, status: 'signedIn' }),
);
afterEach(() => vi.unstubAllGlobals());

describe('Patient List', () => {
  it('renders real rows: name, Patient ID, age · sex, online account, status', async () => {
    stubList(() => page([row(1, { account: 'linked' }), row(2, { account: 'not_linked', gender: 'male' }), row(3)]));
    renderList();
    const table = await screen.findByRole('table');
    expect(await within(table).findByText('Patient 1')).toBeInTheDocument();
    expect(within(table).getByText('PK01-P0002')).toBeInTheDocument();
    expect(within(table).getByText('Linked')).toBeInTheDocument();
    expect(within(table).getByText('Not linked')).toBeInTheDocument();
    expect(within(table).getByText('No account')).toBeInTheDocument();
    expect(within(table).getAllByText(/^\d+ · (female|male)$/)).toHaveLength(3);
    expect(screen.getByText(/of/).closest('div')).toHaveTextContent('3');
  });

  it('searches by name or Patient ID: trimmed, debounced, back to page 1', async () => {
    const queries = stubList((qs) => page(qs.get('q') === 'PK01-P0007' ? [row(7)] : [row(1), row(2)], qs.get('q') ? 1 : 25));
    renderList('/patients?page=2');
    await screen.findByText('Patient 1');
    expect(queries[0].get('page')).toBe('2');
    fireEvent.change(screen.getByLabelText(/Search patients/), { target: { value: '  PK01-P0007  ' } });
    expect(await screen.findByText('Patient 7')).toBeInTheDocument();
    const last = queries[queries.length - 1];
    expect(last.get('q')).toBe('PK01-P0007');
    expect(last.get('page')).toBe('1');
    // One request for the whole burst of typing (debounced).
    expect(queries.filter((q) => q.get('q'))).toHaveLength(1);
  });

  it('a slow older response never replaces newer results', async () => {
    let releaseFirst!: () => void;
    stubList((qs) => {
      if (!qs.get('q')) return new Promise<Response>((resolve) => (releaseFirst = () => void page([row(99, { full_name: 'Stale Result' })]).then(resolve)));
      return page([row(5, { full_name: 'Fresh Result' })]);
    });
    renderList();
    fireEvent.change(screen.getByLabelText(/Search patients/), { target: { value: 'fresh' } });
    expect(await screen.findByText('Fresh Result')).toBeInTheDocument();
    releaseFirst();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Stale Result')).toBeNull();
    expect(screen.getByText('Fresh Result')).toBeInTheDocument();
  });

  it('status chips, account filter and sort go to the server and reset to page 1', async () => {
    const queries = stubList(() => page([row(1)], 30));
    renderList('/patients?page=3');
    await screen.findByText('Patient 1');
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    await waitFor(() => expect(queries[queries.length - 1].get('status')).toBe('archived'));
    expect(queries[queries.length - 1].get('page')).toBe('1');
    fireEvent.change(screen.getByLabelText('Online account'), { target: { value: 'not_linked' } });
    await waitFor(() => expect(queries[queries.length - 1].get('account')).toBe('not_linked'));
    fireEvent.click(screen.getByRole('button', { name: /Sort:/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Name/ }));
    await waitFor(() => expect(queries[queries.length - 1].get('sort')).toBe('name'));
    const last = queries[queries.length - 1];
    expect([last.get('status'), last.get('account'), last.get('page')]).toEqual(['archived', 'not_linked', '1']);
  });

  it('paginates on the server with an exact count', async () => {
    const queries = stubList((qs) => page([row(Number(qs.get('page')) * 100)], 25));
    renderList();
    await screen.findByText('Patient 100');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    expect(await screen.findByText('Patient 200')).toBeInTheDocument();
    expect(queries[queries.length - 1].get('pageSize')).toBe('10');
    expect(screen.getByText('25')).toBeInTheDocument();
  });

  it('restores search, filters and page from the URL', async () => {
    const queries = stubList(() => page([row(1)], 21));
    renderList('/patients?q=ana&account=linked&status=active&sort=code&page=2');
    await screen.findByText('Patient 1');
    expect(screen.getByLabelText(/Search patients/)).toHaveValue('ana');
    expect(screen.getByLabelText('Online account')).toHaveValue('linked');
    expect(screen.getByRole('button', { name: 'Active' })).toHaveAttribute('aria-pressed', 'true');
    expect(Object.fromEntries(queries[0])).toMatchObject({ q: 'ana', account: 'linked', status: 'active', sort: 'code', page: '2' });
  });

  it('empty states: no patients yet, and no matches with a way to clear', async () => {
    const queries = stubList(() => page([], 0));
    renderList();
    expect(await screen.findByText('No patients yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    expect(await screen.findByText('No patients match')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }));
    await waitFor(() => expect(queries[queries.length - 1].get('status')).toBeNull());
  });

  it('shows the error with Retry, never stale or mock rows', async () => {
    let fail = true;
    stubList(() => (fail ? json({ error: { code: 'INTERNAL', message: 'Internal server error' } }, 500) : page([row(1)])));
    renderList();
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error');
    expect(screen.queryByText('Patient 1')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Patient 1')).toBeInTheDocument();
  });

  it('Register Patient opens the existing registration form', async () => {
    stubList(() => page([row(1)]));
    renderList();
    await screen.findByText('Patient 1');
    fireEvent.click(screen.getByRole('link', { name: /Register Patient/ }));
    expect(await screen.findByText('Registration page')).toBeInTheDocument();
  });

  it('Open record opens the existing record by UUID; Back to patients returns to the same search', async () => {
    const queries = stubList(() => page([row(4)], 1));
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/patients?')) {
          queries.push(new URLSearchParams(url.split('?')[1]));
          return page([row(4)], 1);
        }
        if (url === `/api/patients/${uuid(4)}`)
          return json({ patient: { ...row(4), user_id: null, phone: null, email: null, address: null, verified_by: null, verified_at: null }, screenings: [], account: { linked: false, email: null, identityConfirmedAt: null, confirmedBy: null } });
        if (url === `/api/patients/${uuid(4)}/consents`) return json({ current: { care: { decision: null }, research: { decision: null } }, history: [] });
        return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
      }),
    );
    renderList('/patients?q=patient&account=none');
    fireEvent.click(await screen.findByRole('link', { name: 'Open record for Patient 4' }));
    expect(await screen.findByRole('heading', { name: 'Patient 4' })).toBeInTheDocument();
    // Signed in as a Secretary: the record, without a screening shortcut (P3).
    expect(screen.queryByRole('link', { name: /Start Screening/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Edit/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: '← Back to patients' }));
    expect(await screen.findByLabelText(/Search patients/)).toHaveValue('patient');
    expect(Object.fromEntries(queries[queries.length - 1])).toMatchObject({ q: 'patient', account: 'none' });
  });

  it('controls are labelled and keyboard reachable', async () => {
    stubList(() => page([row(1)]));
    renderList();
    await screen.findByText('Patient 1');
    expect(screen.getByLabelText(/Search patients/)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Record status' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /Patients table/ })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('link', { name: 'Open record for Patient 1' })).toHaveAttribute('href', `/patients/${uuid(1)}`);
  });

  it('the Patients page is open to every clinic role', () => {
    for (const role of ['superadmin', 'admin', 'healthworker'] as const) expect(canAccessRoute(role, '/patients')).toBe(true);
  });
});

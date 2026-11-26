import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ScreeningNew } from '../pages/ScreeningNew';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Audit B3 (New Screening): one request id per intended start, kept across
 * retries; no navigation until the server confirms; an existing unfinished
 * session is offered as "Open Existing Screening" instead of a second start.
 */

const PATIENT_ID = '00000000-0000-4000-8000-000000000001';
const patientRow = { id: PATIENT_ID, patient_code: 'PK01-P0001', full_name: 'Ana Reyes', dob: '1950-01-01', gender: 'female' };
const GRANTED = { decision: 'granted', noticeVersion: 'v1', method: 'staff_assisted', at: '2030-01-01 00:00:00', uuid: 'c1' };
const EMPTY = { decision: null, noticeVersion: null, method: null, at: null, uuid: null };
const ACTIVE_MSG =
  'This patient already has an unfinished screening session, so a second one was not started. Open it to continue, or finish or cancel it first.';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

let screenings: { id: number; status: string }[];
let onPost: (n: number) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

const posts = () =>
  fetchMock.mock.calls
    .filter(([u, i]) => String(u) === '/api/screenings' && (i as RequestInit | undefined)?.method === 'POST')
    .map(([, i]) => JSON.parse(String((i as RequestInit).body)) as Record<string, unknown>);

beforeEach(() => {
  useMeta.setState({ clinicTimeZone: 'Asia/Manila', consentRequired: true });
  useAuth.setState({
    user: { id: 3, email: 'hw@x.y', fullName: 'HW', role: 'healthworker', status: 'active' } as never,
    status: 'signedIn',
  });
  screenings = [];
  onPost = () => json({ screening: { id: 55 } }, 201);
  let n = 0;
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `/api/patients/${PATIENT_ID}`) {
      return json({ patient: patientRow, consents: { care: GRANTED, research: EMPTY }, screenings });
    }
    if (url === '/api/screenings' && init?.method === 'POST') return onPost(++n);
    return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function renderPage() {
  render(
    <MemoryRouter initialEntries={[`/screenings/new?patientId=${PATIENT_ID}`]}>
      <Routes>
        <Route path="/screenings/new" element={<ScreeningNew />} />
        <Route path="/screenings/:id" element={<p>Session page</p>} />
        <Route path="/patients/:id" element={<p>Patient record</p>} />
      </Routes>
    </MemoryRouter>,
  );
}
const startButton = () => screen.getByRole('button', { name: /start session|starting/i });

describe('B3: New Screening duplicate protection', () => {
  it('a double click sends one request carrying a request id', async () => {
    let release!: () => void;
    onPost = () => new Promise((r) => (release = () => r(new Response(JSON.stringify({ screening: { id: 55 } }), { status: 201 }))));
    renderPage();
    await screen.findByText('Ana Reyes');
    fireEvent.click(startButton());
    fireEvent.click(startButton());
    expect(startButton()).toBeDisabled();
    expect(screen.queryByText('Session page')).not.toBeInTheDocument(); // nothing "succeeds" before the server answers
    release();
    expect(await screen.findByText('Session page')).toBeInTheDocument();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('a lost response is retried with the SAME request id; the replayed answer opens the session', async () => {
    onPost = (n) => (n === 1 ? Promise.reject(new TypeError('Failed to fetch')) : json({ screening: { id: 55 }, replayed: true }));
    renderPage();
    await screen.findByText('Ana Reyes');
    fireEvent.click(startButton());
    expect(await screen.findByText(/The server didn't answer. Try again: the same request is resent/)).toBeInTheDocument();
    expect(screen.queryByText('Session page')).not.toBeInTheDocument();
    fireEvent.click(startButton());
    expect(await screen.findByText('Session page')).toBeInTheDocument();
    const [a, b] = posts();
    expect(b.requestId).toBe(a.requestId);
  });

  it('a different eye after a failure is a different request (new id)', async () => {
    onPost = (n) => (n === 1 ? Promise.reject(new TypeError('Failed to fetch')) : json({ screening: { id: 55 } }, 201));
    renderPage();
    await screen.findByText('Ana Reyes');
    fireEvent.click(startButton());
    await screen.findByText(/The server didn't answer/);
    fireEvent.click(screen.getByRole('button', { name: /Scan Left Eye/ }));
    fireEvent.click(startButton());
    await screen.findByText('Session page');
    const [a, b] = posts();
    expect(b.laterality).toBe('os');
    expect(b.requestId).not.toBe(a.requestId);
  });

  it('another active session (other tab / other health worker): explains, offers Open Existing Screening, does not navigate', async () => {
    onPost = () =>
      json({ error: { code: 'ACTIVE_SCREENING_EXISTS', message: ACTIVE_MSG, details: { screeningId: 91, status: 'in_progress', fromAppointment: false } } }, 409);
    renderPage();
    await screen.findByText('Ana Reyes');
    fireEvent.click(startButton());
    expect(await screen.findByText(ACTIVE_MSG)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Existing Screening' })).toHaveAttribute('href', '/screenings/91');
    expect(startButton()).toBeDisabled();
    expect(screen.queryByText('Session page')).not.toBeInTheDocument();
    expect(posts()).toHaveLength(1);
  });

  it('an unfinished session on the record is offered before any start attempt', async () => {
    screenings = [
      { id: 12, status: 'released' },
      { id: 34, status: 'captured' },
    ];
    renderPage();
    expect(await screen.findByText(ACTIVE_MSG)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Existing Screening' })).toHaveAttribute('href', '/screenings/34');
    expect(startButton()).toBeDisabled();
  });

  it('finished history (awaiting review, released, cancelled) does not block a repeat screening', async () => {
    screenings = [
      { id: 1, status: 'pending_review' },
      { id: 2, status: 'released' },
      { id: 3, status: 'cancelled' },
    ];
    renderPage();
    await screen.findByText('Ana Reyes');
    expect(screen.queryByRole('link', { name: 'Open Existing Screening' })).not.toBeInTheDocument();
    await waitFor(() => expect(startButton()).toBeEnabled());
    fireEvent.click(startButton());
    expect(await screen.findByText('Session page')).toBeInTheDocument();
  });

  it('a refused (reused) request id is dropped, so the next attempt uses a fresh one', async () => {
    onPost = (n) =>
      n === 1
        ? json({ error: { code: 'REQUEST_ID_REUSED', message: 'This start request was already used for a different screening.' } }, 409)
        : json({ screening: { id: 55 } }, 201);
    renderPage();
    await screen.findByText('Ana Reyes');
    fireEvent.click(startButton());
    expect(await screen.findByText(/already used for a different screening/)).toBeInTheDocument();
    fireEvent.click(startButton());
    await screen.findByText('Session page');
    const [a, b] = posts();
    expect(b.requestId).not.toBe(a.requestId);
  });
});

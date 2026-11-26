import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PatientProfile } from '../pages/PatientProfile';
import { ScreeningSession } from '../pages/ScreeningSession';
import { useAuth } from '../stores/auth';

vi.mock('../lib/socket', () => {
  const fake = {
    connect: vi.fn(),
    joinScreening: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn().mockReturnValue(() => undefined),
    close: vi.fn(),
  };
  return { getScreeningSocket: () => fake, createScreeningSocket: () => fake, resetScreeningSocket: () => undefined };
});

vi.mock('../lib/offline/store', () => ({
  cachePatient: vi.fn().mockResolvedValue(undefined),
  cachedPatient: vi.fn().mockResolvedValue(null),
  pendingWritesFor: vi.fn().mockResolvedValue([]),
  queueWrite: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/offline/sync', () => ({ syncNow: vi.fn() }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const patient = { id: 1, patient_code: 'P001', full_name: 'Test Patient', dob: '1955-03-12', gender: 'female', status: 'active' };

function sessionPayload(firstCaptureAt: string | null) {
  return {
    screening: {
      id: 1,
      screening_code: 'P001_202610051030',
      patient_id: 1,
      laterality: 'od',
      status: 'in_progress',
      timings: '{}',
      // Opened 10 minutes ago: the old timer would already read "over target".
      started_at: new Date(Date.now() - 600_000).toISOString().slice(0, 19),
      completed_at: null,
      created_at: '2026-10-05 10:30:00',
    },
    images: [],
    aiResults: [],
    reports: [],
    patient,
    firstCaptureAt,
  };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | undefined) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(String(input), init) ?? json({}, 404))),
  );
}

beforeEach(() => {
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: 'a@x', fullName: 'Ana Admin', phone: null, role: 'admin', status: 'active', facilityCode: null, lastLoginAt: null },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('session timer starts at the first capture', () => {
  const renderSession = () =>
    render(
      <MemoryRouter initialEntries={['/screenings/1']}>
        <Routes>
          <Route path="/screenings/:id" element={<ScreeningSession />} />
        </Routes>
      </MemoryRouter>,
    );

  it('reads 00:00 and "Not started" before any capture, however long the session has been open', async () => {
    stubFetch((url) => (url.endsWith('/api/screenings/1') ? json(sessionPayload(null)) : undefined));
    renderSession();
    const timer = await screen.findByRole('timer');
    expect(timer).toHaveTextContent('00:00 / 02:30');
    expect(timer).toHaveTextContent('Not started');
    expect(timer).not.toHaveTextContent('Over target');
  });

  it('counts from the first capture', async () => {
    const firstCapture = new Date(Date.now() - 65_000).toISOString();
    stubFetch((url) => (url.endsWith('/api/screenings/1') ? json(sessionPayload(firstCapture)) : undefined));
    renderSession();
    const timer = await screen.findByRole('timer');
    expect(timer).toHaveTextContent(/01:0[5-7] \/ 02:30/);
    expect(timer).not.toHaveTextContent('Not started');
  });
});

describe('patient delete checks the server response', () => {
  const renderProfile = () =>
    render(
      <MemoryRouter initialEntries={['/patients/1']}>
        <Routes>
          <Route path="/patients/:id" element={<PatientProfile />} />
          <Route path="/patients" element={<p>patients page</p>} />
        </Routes>
      </MemoryRouter>,
    );

  function stubDelete(status: number) {
    stubFetch((url, init) => {
      if (url === '/api/patients/1' && init?.method === 'DELETE') {
        return status === 200 ? json({ ok: true }) : json({ error: { code: 'FORBIDDEN', message: 'Not allowed' } }, status);
      }
      if (url === '/api/patients/1') return json({ patient, screenings: [] });
      return undefined;
    });
  }

  it('keeps the dialog open and shows the error when the delete fails', async () => {
    stubDelete(403);
    renderProfile();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Record' }));
    expect(await screen.findByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByText('Delete patient record?')).toBeInTheDocument();
    expect(screen.queryByText('patients page')).not.toBeInTheDocument();
  });

  it('navigates away only after a successful delete', async () => {
    stubDelete(200);
    renderProfile();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Record' }));
    // A deleted record returns to the Patient List (audit H3).
    expect(await screen.findByText('patients page')).toBeInTheDocument();
  });
});

describe('results page labels both timing measures', () => {
  it('shows Total workflow (from Patient ID entry) and Capture time (from first capture)', async () => {
    const end = Math.floor(Date.now() / 1000) * 1000 - 5_000; // DB timestamps have whole seconds
    const iso = (ms: number) => new Date(ms).toISOString();
    const payload = {
      ...sessionPayload(iso(end - 60_000)),
      screening: {
        ...sessionPayload(null).screening,
        status: 'pending_review',
        started_at: iso(end - 180_000).slice(0, 19),
        completed_at: iso(end).slice(0, 19),
      },
    };
    stubFetch((url) => {
      if (url.endsWith('/api/screenings/1')) return json(payload);
      if (url.endsWith('/api/screenings/1/timings')) return json({ timings: {}, totalMs: 180_000 });
      if (url.endsWith('/api/screenings/1/reports')) return json({ reports: [] });
      if (url.endsWith('/api/print/queue')) return json({ printer: { available: true, mode: 'mock' }, jobs: [] });
      return undefined;
    });
    render(
      <MemoryRouter initialEntries={['/screenings/1']}>
        <Routes>
          <Route path="/screenings/:id" element={<ScreeningSession />} />
        </Routes>
      </MemoryRouter>,
    );
    const total = (await screen.findByText('From Patient ID entry')).closest('div')!;
    expect(total).toHaveTextContent('Total workflow');
    // The Total workflow row shows the server's total (03:00), not the badge alone.
    await waitFor(() => expect(total).toHaveTextContent('03:00'));
    const capture = screen.getByText('From first capture (live timer)').closest('div')!;
    expect(capture).toHaveTextContent('Capture time');
    expect(capture).toHaveTextContent('01:00');
  });
});

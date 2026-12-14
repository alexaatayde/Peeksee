import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ScreeningSession } from '../pages/ScreeningSession';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/* Mock the shared socket client — the wizard subscribes to screening-room
 * events; unit tests drive it with a controllable fake. */
vi.mock('../lib/socket', () => {
  const fake = {
    connect: vi.fn(),
    joinScreening: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn().mockReturnValue(() => undefined),
    close: vi.fn(),
  };
  return {
    getScreeningSocket: () => fake,
    createScreeningSocket: () => fake,
    resetScreeningSocket: () => undefined,
  };
});

function screeningPayload(status: string, aiResults: unknown[] = []) {
  return {
    screening: {
      id: 1,
      screening_code: 'P001_202610051030',
      patient_id: 1,
      operator_id: 3,
      laterality: 'od',
      status,
      classification: aiResults.length ? (aiResults[0] as { classification: string }).classification : null,
      confidence: aiResults.length ? (aiResults[0] as { confidence: number }).confidence : null,
      timings: JSON.stringify({ patient_id_entry: 4200, capture_od: 1800, preprocessing_od: 40, inference_od: 15 }),
      started_at: new Date(Date.now() - 65_000).toISOString().slice(0, 19),
      completed_at: status === 'pending_review' || status === 'released' ? new Date().toISOString().slice(0, 19) : null,
      created_at: '2026-10-05 10:30:00',
    },
    // A capture moves the session to 'captured' (backend), so an in_progress session has none yet.
    images:
      status === 'in_progress'
        ? []
        : [{ id: 11, screening_id: 1, eye: 'od', image_path: 'a.png', shot_index: 0, capture_group: 'g1', captured_at: '2026-10-05 10:31:00' }],
    aiResults,
    reports: [],
    patient: { id: 1, patient_code: 'P001', full_name: 'Test Patient', dob: '1955-03-12', gender: 'female' },
  };
}

function mockFetch(status: string, aiResults: unknown[] = [], gpioAvailable = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/screenings/1')) {
        return Promise.resolve(
          new Response(JSON.stringify(screeningPayload(status, aiResults)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/api/screenings/1/timings')) {
        return Promise.resolve(
          new Response(JSON.stringify({ timings: { total: 66_000 }, elapsedMs: 66_000, budgetMs: 150_000, totalMs: 66_000 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/api/screenings/1/reports')) {
        return Promise.resolve(new Response(JSON.stringify({ reports: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url.endsWith('/api/print/queue')) {
        return Promise.resolve(
          new Response(JSON.stringify({ printer: { mode: 'mock', available: true, jobsQueued: 0 }, jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/api/gpio/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ provider: 'mock', mode: 'ir', intensity: 100, available: gpioAvailable }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }),
  );
}

function renderSession() {
  return render(
    <MemoryRouter initialEntries={['/screenings/1']}>
      <Routes>
        <Route path="/screenings/:id" element={<ScreeningSession />} />
      </Routes>
    </MemoryRouter>,
  );
}

const AI_RESULT = {
  id: 5,
  screening_id: 1,
  eye: 'od',
  classification: 'referral',
  confidence: 0.92,
  inference_time_ms: 15,
  model_version: 'mock-1.0.0',
  provider: 'mock',
  preprocess_time_ms: 40,
  grad_cam_path: 'grad.png',
  processed_image_path: 'proc.png',
  seed: 'seed-1',
  created_at: '2026-10-05 10:32:00',
  current: true,
};

describe('screening wizard', () => {
  beforeEach(() => {
    useAuth.setState({
      user: { id: 3, email: 'hw@x.y', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
      status: 'signedIn',
    });
    useMeta.setState({ modes: { hardware: 'mock', inference: 'mock', printer: 'mock' }, loaded: true });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the patient, the 150 s timer, the step rail, and preparation checklist', async () => {
    mockFetch('in_progress');
    renderSession();
    expect(await screen.findByText('Test Patient')).toBeInTheDocument();
    expect(screen.getByRole('timer')).toHaveTextContent(/\/ 02:30/);
    // Step rail in the wizard order.
    for (const label of ['Preparation', 'Alignment', 'Capture', 'Processing', 'Result']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.getByText('Seat the patient comfortably and explain the brief white flash.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue to alignment/i })).toBeEnabled();
  });

  it('keeps the LED controls and shows the Unavailable state without crashing', async () => {
    mockFetch('in_progress', [], false);
    renderSession();
    // The LED panel lives in the viewport steps (alignment/capture/processing).
    (await screen.findByRole('button', { name: /Continue to alignment/i })).click();
    // Badge and the unit-output line both say so; no LED command is offered.
    expect((await screen.findAllByText('Unavailable')).length).toBe(2);
    expect(screen.getByTestId('led-output-state')).toHaveTextContent('Unavailable');
    expect(screen.queryAllByRole('button', { name: /^Unit LEDs:/ })).toEqual([]);
    expect(screen.getByTestId('illumination-preview')).toBeInTheDocument();
  });

  it('renders the results page for a finished screening (pending review): classification, disclaimer, timings, reports', async () => {
    mockFetch('pending_review', [AI_RESULT]);
    renderSession();
    expect(await screen.findByText('Referral Needed')).toBeInTheDocument();
    // Screening-vs-diagnosis disclaimer with ophthalmologist confirmation.
    expect(screen.getAllByText(/not a diagnosis/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/ophthalmologist/i).length).toBeGreaterThan(0);
    // Timings vs the 150 s target (async fetch — wait for the value).
    expect(screen.getByText('Total workflow')).toBeInTheDocument();
    expect(await screen.findByText('01:06 / 02:30')).toBeInTheDocument();
    // Only the Screening Report is offered; no printer or patient sheet here.
    expect(screen.getByText('Screening Report')).toBeInTheDocument();
    expect(screen.queryByText('Provider Medical Chart')).toBeNull();
    expect(screen.queryByText('Patient Information Sheet')).toBeNull();
    expect(screen.getAllByText('Generate PDF').length).toBe(1);
    expect(screen.queryByRole('button', { name: /^Print/ })).toBeNull();
    expect(screen.queryByText('Printer')).toBeNull();
    // Mock provider labeling.
    expect(screen.getByText('Simulated')).toBeInTheDocument();
    // Mock-mode timing note.
    expect(screen.getByText(/real-hardware numbers are unmeasured/i)).toBeInTheDocument();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { ScreeningSession } from '../pages/ScreeningSession';
import { eyeProgress, eyesAwaitingAnalysis, resumeEye, resumeStep } from '../lib/screeningEyes';
import type { AiResult, ScreeningDetail } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Audit B1: "Screen other eye" stays in the SAME screening session. The
 * wizard switches the eye, never POSTs a new screening, keeps both eyes'
 * results, and resumes at the right eye after a refresh.
 */

vi.mock('../lib/socket', () => {
  const fake = {
    connect: vi.fn(),
    joinScreening: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn().mockReturnValue(() => undefined),
    close: vi.fn(),
  };
  return { getScreeningSocket: () => fake, createScreeningSocket: () => fake, resetScreeningSocket: () => undefined };
});

type Eye = 'od' | 'os';

function result(id: number, eye: Eye, classification: AiResult['classification'], current = true): AiResult {
  return {
    id,
    screening_id: 1,
    eye,
    classification,
    confidence: 0.9,
    inference_time_ms: 10,
    model_version: 'mock-1.0.0',
    provider: 'mock',
    preprocess_time_ms: 10,
    grad_cam_path: null,
    processed_image_path: null,
    seed: null,
    created_at: '2026-11-17 01:00:00',
    current,
  };
}

function image(id: number, eye: Eye) {
  return { id, screening_id: 1, eye, image_path: `abcdef${id}0000.jpg`, shot_index: 0, capture_group: `g-${eye}`, capture_source: 'mock', captured_at: '' };
}

function payload(opts: { laterality: string; status?: string; captured: Eye[]; results: AiResult[] }) {
  return {
    screening: {
      id: 1,
      screening_code: 'PK01-P0001_202611170100',
      patient_id: 1,
      operator_id: 3,
      laterality: opts.laterality,
      status: opts.status ?? 'analyzed',
      classification: null,
      confidence: null,
      timings: '{}',
      started_at: '2026-11-17 01:00:00',
      completed_at: null as string | null,
      created_at: '2026-11-17 01:00:00',
    },
    images: opts.captured.map((eye, i) => image(i + 1, eye)),
    aiResults: opts.results,
    reports: [],
    patient: { id: '11111111-1111-1111-1111-111111111111', patient_code: 'PK01-P0001', full_name: 'Two Eyes', dob: '1950-01-01', gender: 'female' },
    firstCaptureAt: null,
  };
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

/** Fake API: GET /api/screenings/1 returns `state.detail`; POST analyze swaps in `state.afterAnalyze`. */
function mockApi(state: { detail: ReturnType<typeof payload>; afterAnalyze?: ReturnType<typeof payload> }) {
  const calls: { method: string; url: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      if (url.endsWith('/api/screenings/1') && method === 'GET') return json(state.detail);
      if (url.endsWith('/api/screenings/1/analyze')) {
        if (state.afterAnalyze) state.detail = state.afterAnalyze;
        return json({ result: {} }, 201);
      }
      if (url.endsWith('/api/screenings/1/finish')) {
        state.detail = { ...state.detail, screening: { ...state.detail.screening, status: 'pending_review', completed_at: '2026-11-17 01:05:00' } };
        return json({ screening: state.detail.screening });
      }
      if (url.endsWith('/api/gpio/status')) return json({ provider: 'mock', mode: 'off', intensity: 100, available: true });
      if (url.endsWith('/timings')) return json({ timings: {}, elapsedMs: 0, budgetMs: 150_000, totalMs: 0 });
      if (url.endsWith('/reports')) return json({ reports: [] });
      if (url.endsWith('/api/print/queue')) return json({ printer: { mode: 'mock', available: true, jobsQueued: 0 }, jobs: [] });
      return json({});
    }),
  );
  return calls;
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderWizard() {
  return render(
    <MemoryRouter initialEntries={['/screenings/1']}>
      <Routes>
        <Route
          path="/screenings/:id"
          element={
            <>
              <ScreeningSession />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

const switcher = () => within(screen.getByRole('group', { name: 'Eyes in this screening' }));
const newScreeningPosts = (calls: { method: string; url: string }[]) =>
  calls.filter((c) => c.method === 'POST' && /\/api\/screenings$/.test(c.url));

describe('eye helpers', () => {
  const d = (laterality: string, captured: Eye[], results: AiResult[]) =>
    ({ screening: { laterality }, images: captured.map((e, i) => image(i, e)), aiResults: results }) as unknown as ScreeningDetail;

  it('progress per eye comes from current results and captures only', () => {
    const detail = d('od', ['od', 'os'], [result(1, 'od', 'normal'), result(2, 'os', 'referral', false)]);
    expect(eyeProgress(detail, 'od')).toBe('analyzed');
    expect(eyeProgress(detail, 'os')).toBe('captured'); // superseded run doesn't count (CR1)
    expect(eyesAwaitingAnalysis(detail)).toEqual(['os']);
  });

  it('resumes at the eye waiting for analysis, else the chosen eye', () => {
    expect(resumeEye(d('od', ['od', 'os'], [result(1, 'od', 'normal')]))).toBe('os');
    expect(resumeEye(d('od', ['od'], [result(1, 'od', 'normal')]))).toBe('od');
    expect(resumeEye(d('os', [], []))).toBe('os');
    expect(resumeEye(d('unspecified', ['os'], [result(1, 'os', 'normal')]))).toBe('os');
  });

  it('resume step: confirm for a fresh unchosen session, then result / capture / preparation', () => {
    expect(resumeStep(d('unspecified', [], []), 'od')).toBe('confirm');
    expect(resumeStep(d('od', [], []), 'od')).toBe('preparation');
    expect(resumeStep(d('od', ['od'], []), 'od')).toBe('capture');
    expect(resumeStep(d('od', ['od'], [result(1, 'od', 'normal')]), 'od')).toBe('result');
  });
});

describe('screening wizard: both eyes in one session', () => {
  beforeEach(() => {
    useAuth.setState({
      user: { id: 3, email: 'hw@x.y', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
      status: 'signedIn',
    });
    useMeta.setState({ modes: { hardware: 'mock', inference: 'mock', printer: 'mock' }, loaded: true });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('OD done → "Screen Left Eye (OS)" switches eye in the same session (no new screening)', async () => {
    const calls = mockApi({ detail: payload({ laterality: 'od', captured: ['od'], results: [result(1, 'od', 'normal')] }) });
    renderWizard();
    expect(await screen.findByText(/Right Eye — Simulated Result/)).toBeInTheDocument();
    expect(switcher().getByRole('button', { name: /Right Eye \(OD\)\s*Normal/ })).toHaveAttribute('aria-pressed', 'true');
    expect(switcher().getByRole('button', { name: /Left Eye \(OS\)\s*Not screened/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Screen Left Eye (OS)' }));
    expect(await screen.findByText(/Preparation — Left Eye/)).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/screenings/1');
    expect(newScreeningPosts(calls)).toHaveLength(0);

    // Back on preparation returns to the first eye's result, still there.
    fireEvent.click(screen.getByRole('button', { name: 'Back to Right Eye (OD)' }));
    expect(await screen.findByText(/Right Eye — Simulated Result/)).toBeInTheDocument();
  });

  it('OS first → "Screen Right Eye (OD)"', async () => {
    const calls = mockApi({ detail: payload({ laterality: 'os', captured: ['os'], results: [result(1, 'os', 'referral')] }) });
    renderWizard();
    expect(await screen.findByText(/Left Eye — Simulated Result/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Screen Right Eye (OD)' }));
    expect(await screen.findByText(/Preparation — Right Eye/)).toBeInTheDocument();
    expect(newScreeningPosts(calls)).toHaveLength(0);
  });

  it('analyzing the second eye shows its result and stays on that eye after the reload', async () => {
    const state = {
      detail: payload({ laterality: 'od', status: 'captured', captured: ['od', 'os'], results: [result(1, 'od', 'normal')] }),
      afterAnalyze: payload({ laterality: 'od', captured: ['od', 'os'], results: [result(1, 'od', 'normal'), result(2, 'os', 'referral')] }),
    };
    const calls = mockApi(state);
    renderWizard();
    // Refresh/recovery: the session opens on the eye that was captured but not analyzed.
    expect(await screen.findByText(/Capture — OS/)).toBeInTheDocument();
    expect(switcher().getByRole('button', { name: /Left Eye \(OS\)\s*Captured · not analyzed/ })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: /Proceed to analysis/ }));
    expect(await screen.findByText(/Left Eye — Simulated Result/)).toBeInTheDocument();
    expect(switcher().getByRole('button', { name: /Left Eye \(OS\)\s*Referral Needed/ })).toBeInTheDocument();
    expect(switcher().getByRole('button', { name: /Right Eye \(OD\)\s*Normal/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review Right Eye (OD)' })).toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith('/analyze'))).toHaveLength(1);
    expect(newScreeningPosts(calls)).toHaveLength(0);

    // Either eye can be reviewed from the switcher.
    fireEvent.click(switcher().getByRole('button', { name: /Right Eye \(OD\)/ }));
    expect(await screen.findByText(/Right Eye — Simulated Result/)).toBeInTheDocument();
  });

  it('both eyes analyzed: Finish Screening finishes once, without a confirmation, and opens the results page', async () => {
    const calls = mockApi({
      detail: payload({ laterality: 'od', captured: ['od', 'os'], results: [result(1, 'od', 'normal'), result(2, 'os', 'normal')] }),
    });
    renderWizard();
    const finish = await screen.findByRole('button', { name: 'Finish Screening' });
    fireEvent.click(finish);
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/finish'))).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByText(/Screening Result — Two Eyes/)).toBeInTheDocument();
  });

  it('single eye: Finish Screening works as before', async () => {
    const calls = mockApi({ detail: payload({ laterality: 'od', captured: ['od'], results: [result(1, 'od', 'normal')] }) });
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: 'Finish Screening' }));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/finish'))).toHaveLength(1));
    expect(newScreeningPosts(calls)).toHaveLength(0);
  });

  it('finishing while the other eye is captured but not analyzed asks first and says release would be refused', async () => {
    const calls = mockApi({
      detail: payload({ laterality: 'od', status: 'captured', captured: ['od', 'os'], results: [result(1, 'od', 'normal')] }),
    });
    renderWizard();
    await screen.findByText(/Capture — OS/);
    fireEvent.click(switcher().getByRole('button', { name: /Right Eye \(OD\)/ }));
    expect(await screen.findByRole('button', { name: 'Continue Left Eye (OS)' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Finish Screening' }));
    expect(await screen.findByText('Finish this screening?')).toBeInTheDocument();
    expect(screen.getByText(/Left Eye \(OS\) has images but no AI result/)).toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith('/finish'))).toHaveLength(0);
  });
});

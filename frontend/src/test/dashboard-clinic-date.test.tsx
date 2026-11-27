import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Dashboard } from '../pages/Dashboard';
import { useAuth } from '../stores/auth';

/** Audit M4: the dashboard calendar and month chart follow the clinic's date
 *  from the server, even when the browser's clock is on another day (e.g. a
 *  kiosk left on UTC between midnight and 8 AM Manila). */

const json = (body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));

function stub(clinicToday: string | undefined, screeningDays: Record<string, number> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/dashboard/stats'))
        return json({
          totalPatients: 0,
          activeSessions: 0,
          screeningsToday: 4,
          completedToday: 1,
          ageDistribution: [],
          monthly: {},
          trends: { patients: { current: 0, previous: 0 }, sessions: { current: 0, previous: 0 }, completed: { current: 0, previous: 0 } },
          recentScreenings: [],
          screeningDays,
          ...(clinicToday ? { clinicToday, timeZone: 'Asia/Manila' } : {}),
          appointments: { total: 0, note: '' },
        });
      return json({});
    }),
  );
}

const renderDashboard = () =>
  render(
    <MemoryRouter>
      <Dashboard />
    </MemoryRouter>,
  );

beforeEach(() => {
  useAuth.setState({
    user: { id: 1, email: 'hw@x.y', fullName: 'Hana Worker', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
    status: 'signedIn',
  });
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('dashboard clinic date (M4)', () => {
  it("marks the clinic's today on the calendar, not the browser's", async () => {
    vi.setSystemTime(new Date(2026, 10, 16, 18, 0)); // browser thinks it's Nov 16
    stub('2026-11-17', { '2026-11-17': 4, '2026-11-16': 3 });
    renderDashboard();
    const today = await screen.findByText('17', { selector: '[aria-current="date"]' });
    expect(today).toHaveAttribute('title', '4 screenings');
    expect(screen.getByText('16', { selector: 'span' })).not.toHaveAttribute('aria-current');
  });

  it('opens the calendar on the clinic month across a year change', async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 20, 0)); // browser: Dec 31, 2026
    stub('2027-01-01', { '2027-01-01': 2 });
    renderDashboard();
    expect(await screen.findByRole('heading', { name: 'January 2027' })).toBeInTheDocument();
    expect(screen.getByText('2 screenings in Jan', { exact: false })).toBeInTheDocument();
  });

  it("falls back to the browser's date until the server answers (older servers)", async () => {
    vi.setSystemTime(new Date(2026, 10, 16, 12, 0));
    stub(undefined);
    renderDashboard();
    expect(await screen.findByRole('heading', { name: 'November 2026' })).toBeInTheDocument();
  });
});

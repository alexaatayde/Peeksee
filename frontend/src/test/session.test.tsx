import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ScreeningSession } from '../pages/ScreeningSession';
import { useAuth } from '../stores/auth';

function mockFetch(screeningStatus = 'in_progress', gpioAvailable = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/screenings/1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              screening: {
                id: 1,
                screening_code: 'P001_202610051030',
                patient_id: 1,
                operator_id: 3,
                laterality: 'od',
                status: screeningStatus,
                timings: JSON.stringify({ patient_id_entry: 4200 }),
                started_at: new Date(Date.now() - 65_000).toISOString().slice(0, 19),
                completed_at: null,
                created_at: '2026-10-05 10:30:00',
              },
              images: [],
              patient: { id: 1, patient_code: 'P001', full_name: 'Test Patient', dob: '1955-03-12', gender: 'female' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/api/gpio/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              provider: 'mock',
              mode: 'ir',
              intensity: 100,
              available: gpioAvailable,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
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

describe('screening session page', () => {
  beforeEach(() => {
    useAuth.setState({
      user: { id: 3, email: 'hw@x.y', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
      status: 'signedIn',
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the patient, the 150 s timer, LED controls, and capture buttons', async () => {
    mockFetch();
    renderSession();
    expect(await screen.findByText('Test Patient')).toBeInTheDocument();
    // Timer shows mm:ss / 02:30.
    expect(await screen.findByRole('timer')).toHaveTextContent(/\/ 02:30/);
    expect(screen.getByText('IR Alignment')).toBeInTheDocument();
    expect(screen.getByText('White Capture')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Capture Left Eye/i })).toBeEnabled();
  });

  it('disables capture once the session is completed', async () => {
    mockFetch('completed');
    renderSession();
    await screen.findByText('Test Patient');
    expect(screen.getByRole('button', { name: /Capture Left Eye/i })).toBeDisabled();
  });

  it('shows the GPIO failure error state without crashing', async () => {
    mockFetch('in_progress', false);
    renderSession();
    expect(await screen.findByText('Unavailable')).toBeInTheDocument();
    // Capture remains available (the sequence may still work without LEDs).
    expect(screen.getByRole('button', { name: /Capture Left Eye/i })).toBeEnabled();
  });
});

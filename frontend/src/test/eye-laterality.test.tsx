import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { eyeName } from '../lib/eyes';
import { ScreeningNew } from '../pages/ScreeningNew';
import { useAuth } from '../stores/auth';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const PID = '7a7a7a7a-0000-4000-8000-000000000007';

describe('eye laterality (OD = right, OS = left)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('maps the clinical codes to the correct side', () => {
    expect(eyeName('od')).toBe('Right Eye');
    expect(eyeName('os')).toBe('Left Eye');
  });

  it('starts an OD session from "Scan Right Eye" and an OS session from "Scan Left Eye"', async () => {
    const posts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `/api/patients/${PID}`) {
          return Promise.resolve(
            json({ patient: { id: PID, full_name: 'Test Patient', dob: '1960-01-01', gender: 'female', patient_code: 'P007' } }),
          );
        }
        if (url === '/api/screenings' && init?.method === 'POST') {
          posts.push(JSON.parse(String(init.body)));
          return Promise.resolve(json({ screening: { id: 99 } }, 201));
        }
        return Promise.resolve(json({}, 404));
      }),
    );
    useAuth.setState({
      status: 'signedIn',
      user: { id: 1, email: 'hw@x', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
    });

    for (const [label, code] of [
      ['Scan Right Eye', 'od'],
      ['Scan Left Eye', 'os'],
    ] as const) {
      const view = render(
        <MemoryRouter initialEntries={[`/screenings/new?patientId=${PID}`]}>
          <Routes>
            <Route path="/screenings/new" element={<ScreeningNew />} />
            <Route path="/screenings/:id" element={<p>session page</p>} />
          </Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(label) }));
      fireEvent.click(screen.getByRole('button', { name: /Start Session/ }));
      await waitFor(() => expect(screen.getByText('session page')).toBeTruthy());
      expect(posts.at(-1)).toEqual({ patientId: PID, laterality: code, requestId: expect.any(String) }); // + B3 idempotency key
      view.unmount();
    }
  });
});

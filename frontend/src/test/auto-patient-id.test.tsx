import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PatientProfile } from '../pages/PatientProfile';
import { useAuth } from '../stores/auth';

vi.mock('../lib/offline/store', () => ({
  cachePatient: vi.fn().mockResolvedValue(undefined),
  cachedPatient: vi.fn().mockResolvedValue(null),
  pendingWritesFor: vi.fn().mockResolvedValue([]),
  queueWrite: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/offline/sync', () => ({ syncNow: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

describe('Patient ID is automatic — no manual issue step', () => {
  it.each([
    ['P012', 'P012'],
    [null, 'Pending'], // fallback only (e.g. an offline record not yet synced)
  ])('admin sees the ID (%s) and no "Verify & Issue Patient ID" action', async (code, shown) => {
    useAuth.setState({
      status: 'signedIn',
      user: { id: 1, email: 'a@x', fullName: 'Ana', phone: null, role: 'admin', status: 'active', facilityCode: null, lastLoginAt: null },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              patient: { id: 1, patient_code: code, full_name: 'Test Patient', dob: '1960-01-01', gender: 'female', status: 'active' },
              screenings: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      ),
    );
    render(
      <MemoryRouter initialEntries={['/patients/1']}>
        <Routes>
          <Route path="/patients/:id" element={<PatientProfile />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Verify & Issue Patient ID/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });
});

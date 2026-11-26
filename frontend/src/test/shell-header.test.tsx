import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppShell } from '../components/AppShell';
import { useAuth } from '../stores/auth';

function json(body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
}

function mockFetch({ pendingUsers = 0, pendingPatients = 0 } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/users')) {
        const users = Array.from({ length: pendingUsers }, (_, i) => ({
          id: i + 1, email: `u${i}@x.y`, fullName: `Applicant ${i + 1}`, phone: null, role: 'healthworker',
          status: 'pending', facilityCode: null, lastLoginAt: null,
        }));
        return json({ users, total: pendingUsers, page: 1, pageSize: 25 });
      }
      if (url.startsWith('/api/patients')) {
        const patients = Array.from({ length: pendingPatients }, (_, i) => ({ id: i + 1, full_name: `Pending Patient ${i + 1}` }));
        return json({ patients, total: pendingPatients, page: 1, pageSize: 5 });
      }
      if (url.startsWith('/api/dashboard/stats')) {
        return json({ recentScreenings: [], activeSessions: 0 });
      }
      return json({});
    }),
  );
}

function renderShell() {
  return render(
    // A clinic page the SuperAdmin may open (their home is /admin, not /dashboard).
    <MemoryRouter initialEntries={['/reports']}>
      <AppShell pathname="/reports">
        <p>Reports body</p>
      </AppShell>
    </MemoryRouter>,
  );
}

describe('shell header', () => {
  beforeEach(() => {
    useAuth.setState({
      user: { id: 1, email: 'sa@x.y', fullName: 'Super Admin', phone: null, role: 'superadmin', status: 'active', facilityCode: null, lastLoginAt: null },
      status: 'signedIn',
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('no longer renders the mock-mode strip', () => {
    mockFetch();
    renderShell();
    expect(screen.queryByText(/Mock hardware/)).not.toBeInTheDocument();
  });

  it('bell shows a live badge and opens a panel with pending work', async () => {
    mockFetch({ pendingUsers: 2, pendingPatients: 1 });
    renderShell();
    const bell = await screen.findByRole('button', { name: 'Notifications (3 pending)' });
    fireEvent.click(bell);
    const panel = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(panel).toHaveTextContent('Applicant 1');
    expect(panel).toHaveTextContent('Pending Patient 1');
    expect(screen.getByRole('link', { name: /Pending Patient 1/ })).toHaveAttribute('href', '/patients/1');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
  });

  it('bell shows an empty state when nothing is pending', async () => {
    mockFetch();
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
    expect(await screen.findByText("You're all caught up")).toBeInTheDocument();
  });

  it('help button opens a panel that closes with Escape', () => {
    mockFetch();
    renderShell();
    const helpButton = screen.getByRole('button', { name: 'Help & Support' });
    fireEvent.click(helpButton);
    const panel = screen.getByRole('dialog', { name: 'Help & Support' });
    expect(panel).toHaveTextContent('Dashboard');
    expect(helpButton).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Close help' })).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Help & Support' })).not.toBeInTheDocument();
    expect(helpButton).toHaveFocus();
  });

  it('help panel shares the notifications panel chrome and closes on outside click or Got it', () => {
    mockFetch();
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
    const notificationsClass = screen.getByRole('dialog', { name: 'Notifications' }).className;

    const helpButton = screen.getByRole('button', { name: 'Help & Support' });
    fireEvent.mouseDown(helpButton);
    fireEvent.click(helpButton);
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Help & Support' }).className).toBe(notificationsClass);

    fireEvent.mouseDown(screen.getByText('Reports body'));
    expect(screen.queryByRole('dialog', { name: 'Help & Support' })).not.toBeInTheDocument();

    fireEvent.click(helpButton);
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('dialog', { name: 'Help & Support' })).not.toBeInTheDocument();
  });
});

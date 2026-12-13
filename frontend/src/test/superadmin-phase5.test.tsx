import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import type { BackupOverview, BackupSummary, SystemSettingsResponse } from '../lib/types';
import { useAuth, type Role } from '../stores/auth';
import { useMeta } from '../stores/meta';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const err = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

const CHECKS = [
  { name: 'Files match their checksums', ok: true, detail: '3 files' },
  { name: 'Database is encrypted', ok: true },
  { name: "Opens with this unit's key", ok: true },
  { name: 'SQLite integrity check', ok: true },
];
const BACKUP: BackupSummary = {
  id: 'peeksee-20261031-180000-ab12',
  type: 'automatic',
  createdAt: '2026-10-31T10:00:00.000Z',
  createdBy: null,
  contents: { database: true, images: true, reports: true },
  totalBytes: 1.25 * 1024 ** 3,
  fileCount: 3,
  latestMigration: '018_consent_notices.sql',
  rowCounts: { patients: 112, screenings: 140 },
  verification: { ok: true, at: '2026-10-31T10:01:00.000Z', checks: CHECKS },
};
const OVERVIEW: BackupOverview = {
  backups: [BACKUP, { ...BACKUP, id: 'peeksee-20261028-141500-cd34', type: 'manual', createdBy: 'System Admin', contents: { database: true, images: false, reports: false }, totalBytes: 48 * 1024 ** 2 }],
  schedule: { enabled: true, time: '18:00', keep: 7 },
  lastAutoError: null,
  freeBytes: 40 * 1024 ** 3,
  busy: null,
  restorePending: false,
  lastRestore: null,
  screeningInProgress: false,
};
const SETTINGS: SystemSettingsResponse = {
  settings: { sessionTimeoutMinutes: 60, minPasswordLength: 8, loginLockoutAttempts: 0, patientSignup: true, captureTimerSeconds: 150, captureShots: 3, autoPrintAfterRelease: false },
  branding: { name: null, address: null, logo: null },
  lockoutWindowMinutes: 15,
  environment: { nodeEnv: 'production', unitCode: 'PK01', hardwareMode: 'raspberrypi', gpioMode: 'raspberrypi', printerMode: 'cups', consentRequired: true, cookieSecure: false, emailVerificationTtlMinutes: 1440 },
};

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function stubApi(routes: Record<string, (call: Call) => Response>) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const call = { url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
      calls.push(call);
      const handler = routes[`${method} ${url.split('?')[0]}`];
      return Promise.resolve(handler ? handler(call) : json({}, 404));
    }),
  );
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderAt(path: string, role: Role | null = 'superadmin') {
  useAuth.setState(
    role
      ? {
          status: 'signedIn',
          user: { id: 1, email: `${role}@x.y`, fullName: 'System Admin', phone: null, role, status: 'active', facilityCode: null, lastLoginAt: null, subrole: role === 'healthworker' ? 'doctor' : null },
          portal: role === 'healthworker' ? 'healthworker' : 'admin',
          patientId: null,
        }
      : { status: 'signedOut', user: null, portal: null, patientId: null },
  );
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('access', () => {
  it.each([
    ['admin', '/admin/backup'],
    ['healthworker', '/admin/settings'],
  ] as const)('%s opening %s is sent to /dashboard without calling SuperAdmin APIs', (role, path) => {
    stubApi({});
    renderAt(path, role);
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
    expect(calls.some((c) => c.url.startsWith('/api/system/'))).toBe(false);
  });

  it('"My profile" opens the SuperAdmin\'s own account page; Settings is now System Settings', async () => {
    stubApi({ 'GET /api/system/settings': () => json(SETTINGS) });
    renderAt('/admin/settings');
    expect(await screen.findByRole('heading', { name: 'System Settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /System Admin/ }));
    expect(screen.getByRole('link', { name: 'My profile' })).toHaveAttribute('href', '/admin/profile');
  });
});

describe('Backup & Restore', () => {
  it('history shows real backups with verification; no fake progress', async () => {
    stubApi({ 'GET /api/system/backups': () => json(OVERVIEW) });
    renderAt('/admin/backup');
    const hist = await screen.findByRole('region', { name: 'Backup history' });
    expect(within(hist).getAllByText('Verified')[0]).toHaveClass('b-on');
    expect(within(hist).getByText('1.3 GB')).toBeInTheDocument();
    expect(within(hist).getByText('Database')).toBeInTheDocument(); // the database-only backup
    expect(within(hist).getAllByRole('link', { name: 'Download' })[0]).toHaveAttribute('href', `/api/system/backups/${BACKUP.id}/download`);
    expect(screen.getByLabelText('Daily backup')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('option', { name: 'USB drive (not available yet)' })).toBeDisabled();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  it('back up now sends the chosen contents and reports the verified result', async () => {
    stubApi({
      'GET /api/system/backups': () => json(OVERVIEW),
      'POST /api/system/backups': () => json({ backup: { ...BACKUP, type: 'manual', totalBytes: 50 * 1024 ** 2 }, ...OVERVIEW }, 201),
    });
    renderAt('/admin/backup');
    const panel = await screen.findByRole('region', { name: 'Create backup' });
    expect(within(panel).getByRole('checkbox', { name: /Database \(SQLCipher\)/ })).toBeDisabled();
    fireEvent.click(within(panel).getByRole('checkbox', { name: 'PDF reports' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Back up now' }));
    expect(await within(panel).findByText('Backup created and verified (50 MB).')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ images: true, reports: false });
  });

  it('a failed backup is reported as failed', async () => {
    stubApi({
      'GET /api/system/backups': () => json(OVERVIEW),
      'POST /api/system/backups': () => err(507, 'BACKUP_NO_SPACE', 'Not enough free space for a backup (needs about 1300 MB).'),
    });
    renderAt('/admin/backup');
    fireEvent.click(await screen.findByRole('button', { name: 'Back up now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not enough free space');
  });

  it('schedule changes are saved', async () => {
    stubApi({
      'GET /api/system/backups': () => json(OVERVIEW),
      'PUT /api/system/backups/schedule': (c) => json({ ...OVERVIEW, schedule: c.body }),
    });
    renderAt('/admin/backup');
    fireEvent.change(await screen.findByLabelText('Keep last'), { target: { value: '30' } });
    expect(await screen.findByText('Daily backup at 18:00, keeping the last 30.')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ enabled: true, time: '18:00', keep: 30 });
  });

  it('restore: verifies first, needs RESTORE typed, then stages and waits for the restart', async () => {
    stubApi({
      'GET /api/system/backups': () => json(OVERVIEW),
      [`POST /api/system/backups/${BACKUP.id}/verify`]: () => json({ backup: BACKUP }),
      [`POST /api/system/backups/${BACKUP.id}/restore`]: () => json({ staged: true, backupId: BACKUP.id, preRestoreBackupId: 'peeksee-x', restarting: true }, 202),
      'GET /api/health': () => json({ ok: true }),
    });
    renderAt('/admin/backup');
    const hist = await screen.findByRole('region', { name: 'Backup history' });
    fireEvent.click(within(hist).getAllByRole('button', { name: 'Restore' })[0]);
    const dialog = screen.getByRole('dialog', { name: 'Restore this backup?' });
    expect(await within(dialog).findByText("Opens with this unit's key")).toBeInTheDocument();
    expect(within(dialog).getByText(/112 patients, 140 screenings/)).toBeInTheDocument();
    const go = within(dialog).getByRole('button', { name: 'Restore' });
    expect(go).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Type RESTORE to confirm'), { target: { value: 'restore' } });
    expect(go).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Type RESTORE to confirm'), { target: { value: 'RESTORE' } });
    fireEvent.click(go);
    expect(await screen.findByText(/PeekSee is restarting to apply it. Everyone has been signed out/)).toBeInTheDocument();
    expect(calls.find((c) => c.url.endsWith('/restore'))!.body).toEqual({ confirm: 'RESTORE' });
  });

  it('a backup that fails verification cannot be restored', async () => {
    const bad = { ...BACKUP, verification: { ok: false, at: '', checks: [{ name: 'Files match their checksums', ok: false, detail: 'mismatch: peeksee.db' }] } };
    stubApi({ 'GET /api/system/backups': () => json(OVERVIEW), [`POST /api/system/backups/${BACKUP.id}/verify`]: () => json({ backup: bad }) });
    renderAt('/admin/backup');
    const hist = await screen.findByRole('region', { name: 'Backup history' });
    fireEvent.click(within(hist).getAllByRole('button', { name: 'Restore' })[0]);
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('mismatch: peeksee.db')).toHaveClass('b-off');
    expect(within(dialog).getByRole('alert')).toHaveTextContent("failed verification and can't be restored");
    expect(within(dialog).queryByLabelText('Type RESTORE to confirm')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Restore' })).toBeDisabled();
  });

  it('shows the outcome of the last restore', async () => {
    stubApi({
      'GET /api/system/backups': () =>
        json({ ...OVERVIEW, lastRestore: { ok: false, backupId: BACKUP.id, at: '2026-11-02T05:00:00.000Z', requestedBy: 'System Admin', rollbackDir: null, error: 'integrity check failed' } }),
    });
    renderAt('/admin/backup');
    expect(await screen.findByText(/failed and the original data was kept: integrity check failed/)).toBeInTheDocument();
  });
});

describe('System Settings', () => {
  it('editable settings, the locked review rule, and read-only environment values', async () => {
    stubApi({ 'GET /api/system/settings': () => json(SETTINGS) });
    renderAt('/admin/settings');
    expect(await screen.findByLabelText('Session timeout')).toHaveValue('60');
    expect(screen.getByLabelText('Hold results for review (locked on)')).toBeDisabled();
    expect(screen.getByLabelText('Lock after failed logins')).toHaveValue('0');
    const env = screen.getByRole('region', { name: 'Set in the environment (read-only)' });
    expect(within(env).getByText('PK01')).toBeInTheDocument();
    expect(within(env).getByText('raspberrypi · raspberrypi · cups')).toBeInTheDocument();
    expect(within(env).getByRole('link', { name: 'Email / SMTP' })).toHaveAttribute('href', '/admin/email');
  });

  it('saves every field together and refreshes the app-wide values', async () => {
    stubApi({
      'GET /api/system/settings': () => json(SETTINGS),
      'PUT /api/system/settings': (c) => {
        const body = c.body as { settings: SystemSettingsResponse['settings']; branding: { name: string; address: string } };
        return json({ ...SETTINGS, settings: body.settings, branding: { ...body.branding, logo: null } });
      },
      'GET /api/meta': () => json({ modes: null, camera: { browserSources: false, captureShots: 1 }, screening: { timerSeconds: 180 }, patientSignup: false }),
    });
    renderAt('/admin/settings');
    fireEvent.change(await screen.findByLabelText('Clinic / program name'), { target: { value: 'Rural Health Unit 1' } });
    fireEvent.change(screen.getByLabelText('Min. password length'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Lock after failed logins'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Shots per eye'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Capture timer per patient'), { target: { value: '180' } });
    fireEvent.click(screen.getByLabelText('Allow patient self sign-up'));
    fireEvent.click(screen.getByLabelText('Auto-print after release'));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Saved. Changes apply as described next to each setting.')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({
      settings: { sessionTimeoutMinutes: 60, minPasswordLength: 12, loginLockoutAttempts: 5, patientSignup: false, captureTimerSeconds: 180, captureShots: 1, autoPrintAfterRelease: true },
      branding: { name: 'Rural Health Unit 1', address: '' },
    });
    await waitFor(() => expect(useMeta.getState().screening?.timerSeconds).toBe(180));
  });

  it('shows the server message when saving fails', async () => {
    stubApi({ 'GET /api/system/settings': () => json(SETTINGS), 'PUT /api/system/settings': () => err(400, 'VALIDATION', 'The logo must be a PNG or JPEG image') });
    renderAt('/admin/settings');
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The logo must be a PNG or JPEG image');
  });
});

describe('settings reach the other portals', () => {
  it('patient sign-up shows a notice instead of the form when sign-up is off', async () => {
    stubApi({ 'GET /api/meta': () => json({ modes: null, patientSignup: false }), 'GET /api/consents/notice': () => json({}, 404) });
    useMeta.setState({ patientSignup: false });
    renderAt('/register/patient', null);
    expect(await screen.findByText('Online sign-up is turned off. Please register at the health center.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Register Patient/ })).not.toBeInTheDocument();
    useMeta.setState({ patientSignup: null });
  });
});

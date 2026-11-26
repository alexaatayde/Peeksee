import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ConsentDialog } from '../components/hw/ConsentDialog';
import { ConsentCard } from '../components/hw/ConsentCard';
import { ScreeningNew } from '../pages/ScreeningNew';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Audit H2: staff-assisted consent on the existing backend
 * (GET /api/consents/notice, POST /api/patients/:id/consents/assisted,
 * GET /api/patients/:id/consents). jsdom has no canvas, so the signature pad
 * is replaced by a button that "signs".
 */
const SIGNATURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
vi.mock('../components/hw/SignaturePad', () => ({
  SignaturePad: ({ onChange }: { onChange: (png: string | null) => void }) => (
    <div>
      <button type="button" onClick={() => onChange(SIGNATURE)}>
        Sign here
      </button>
      <button type="button" onClick={() => onChange(null)}>
        Clear signature
      </button>
    </div>
  ),
}));

const PATIENT_ID = '22222222-2222-4222-8222-222222222222';
const PATIENT = { id: PATIENT_ID, full_name: 'Juan Dela Cruz' };
const NOTICE = {
  version: 'v3',
  seq: 3,
  consents: [
    { type: 'care', required: true, withdrawable: false, label: 'Screening and care', title: 'Care consent', body: 'We screen your eyes for cataract.' },
    { type: 'research', required: false, withdrawable: true, label: 'Research', title: 'Research consent', body: 'Your images may train the AI.' },
  ],
};
const EMPTY = { decision: null, noticeVersion: null, method: null, at: null, uuid: null };
const state = (decision: string) => ({ decision, noticeVersion: 'v3', method: 'staff_assisted', at: '2026-11-16 09:00:00', uuid: `u-${decision}` });

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

type Handler = (url: string, init?: RequestInit) => Promise<Response> | undefined;
function stub(handler: Handler) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/consents/notice') return json(NOTICE);
    return handler(url, init) ?? json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const posts = (fetchMock: ReturnType<typeof stub>) =>
  fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith('/consents/assisted') && i?.method === 'POST');

afterEach(() => vi.unstubAllGlobals());

describe('ConsentDialog', () => {
  async function fillRecord(research: 'Agrees to research use' | 'Declines research use') {
    expect(await screen.findByText('We screen your eyes for cataract.')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Agrees to screening and care'));
    fireEvent.click(screen.getByLabelText(research));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign here' }));
  }

  it('shows the current notice and records care + research refusal under one signature', async () => {
    const fetchMock = stub((url, init) =>
      url.endsWith('/consents/assisted') && init?.method === 'POST'
        ? json({ consents: { care: state('granted'), research: state('declined') }, replayed: false }, 201)
        : undefined,
    );
    const onRecorded = vi.fn();
    render(<ConsentDialog patient={PATIENT} onClose={vi.fn()} onRecorded={onRecorded} />);
    expect(await screen.findByText((_, el) => el?.tagName === 'P' && el.textContent === 'Privacy notice v3 (current version)')).toBeInTheDocument();
    expect(screen.getByText('Your images may train the AI.')).toBeInTheDocument();
    // Nothing is preselected — research is never assumed.
    expect(screen.getByLabelText('Agrees to research use')).not.toBeChecked();
    expect(screen.getByLabelText('Declines research use')).not.toBeChecked();

    const save = screen.getByRole('button', { name: 'Save consent' });
    expect(save).toBeDisabled();
    await fillRecord('Declines research use');
    expect(save).toBeEnabled();
    fireEvent.click(save);
    fireEvent.click(save); // a double tap sends one request

    await waitFor(() => expect(onRecorded).toHaveBeenCalledWith({ care: state('granted'), research: state('declined') }));
    expect(posts(fetchMock)).toHaveLength(1);
    const body = JSON.parse(String(posts(fetchMock)[0][1]?.body));
    expect(body).toMatchObject({ noticeVersion: 'v3', care: 'granted', research: 'declined', signaturePng: SIGNATURE });
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.signedBy).toBeUndefined();
  });

  it('needs a choice for each part, the presentation confirmation and a signature', async () => {
    stub(() => undefined);
    render(<ConsentDialog patient={PATIENT} onClose={vi.fn()} onRecorded={vi.fn()} />);
    await screen.findByText('We screen your eyes for cataract.');
    const save = screen.getByRole('button', { name: 'Save consent' });
    fireEvent.click(screen.getByLabelText('Agrees to screening and care'));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign here' }));
    expect(save).toBeDisabled(); // research not decided
    fireEvent.click(screen.getByLabelText('Agrees to research use'));
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear signature' }));
    expect(save).toBeDisabled(); // signature cleared
  });

  it('a guardian signature needs the signer name and relationship', async () => {
    const fetchMock = stub((url) => (url.endsWith('/consents/assisted') ? json({ consents: { care: state('granted'), research: state('granted') } }, 201) : undefined));
    render(<ConsentDialog patient={PATIENT} onClose={vi.fn()} onRecorded={vi.fn()} />);
    await fillRecord('Agrees to research use');
    fireEvent.click(screen.getByLabelText('A guardian or representative'));
    const save = screen.getByRole('button', { name: 'Save consent' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Signer's full name"), { target: { value: 'Maria Dela Cruz' } });
    fireEvent.change(screen.getByLabelText('Relationship to the patient'), { target: { value: 'daughter' } });
    fireEvent.click(save);
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(JSON.parse(String(posts(fetchMock)[0][1]?.body))).toMatchObject({ signedBy: 'Maria Dela Cruz', signerRelationship: 'daughter' });
  });

  it('a refused save shows the server reason and records nothing; a retry reuses the same request id', async () => {
    let attempt = 0;
    const fetchMock = stub((url) => {
      if (!url.endsWith('/consents/assisted')) return undefined;
      attempt += 1;
      return attempt === 1
        ? json({ error: { code: 'NOTICE_OUTDATED', message: 'Consent must be given to the current privacy notice (v4).' } }, 409)
        : json({ consents: { care: state('granted'), research: state('declined') } }, 201);
    });
    const onRecorded = vi.fn();
    render(<ConsentDialog patient={PATIENT} onClose={vi.fn()} onRecorded={onRecorded} />);
    await fillRecord('Declines research use');
    fireEvent.click(screen.getByRole('button', { name: 'Save consent' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('current privacy notice (v4)');
    expect(onRecorded).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save consent' }));
    await waitFor(() => expect(onRecorded).toHaveBeenCalled());
    const ids = posts(fetchMock).map(([, i]) => JSON.parse(String(i?.body)).requestId);
    expect(ids[0]).toBe(ids[1]);
  });

  it('withdrawal mode records only a research withdrawal, signed', async () => {
    const fetchMock = stub((url) => (url.endsWith('/consents/assisted') ? json({ consents: { care: state('granted'), research: state('withdrawn') } }, 201) : undefined));
    render(<ConsentDialog patient={PATIENT} mode="withdraw" onClose={vi.fn()} onRecorded={vi.fn()} />);
    await screen.findByText('Your images may train the AI.');
    expect(screen.queryByText('We screen your eyes for cataract.')).toBeNull();
    expect(screen.queryByLabelText('Agrees to screening and care')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign here' }));
    fireEvent.click(screen.getByRole('button', { name: 'Record withdrawal' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    const body = JSON.parse(String(posts(fetchMock)[0][1]?.body));
    expect(body.research).toBe('withdrawn');
    expect(body.care).toBeUndefined();
  });
});

describe('ConsentCard (patient record)', () => {
  it('shows current status with notice version and who recorded it, the history, and withdrawal only when research is granted', async () => {
    stub((url) =>
      url === `/api/patients/${PATIENT_ID}/consents`
        ? json({
            current: { care: state('granted'), research: state('granted') },
            history: [
              { id: 'c2', type: 'research', decision: 'granted', noticeVersion: 'v3', method: 'staff_assisted', signedBy: null, signerRelationship: null, hasSignature: 1, recordedBy: 'Nurse Joy', at: '2026-11-16 09:00:00' },
              { id: 'c1', type: 'care', decision: 'granted', noticeVersion: 'v3', method: 'staff_assisted', signedBy: null, signerRelationship: null, hasSignature: 1, recordedBy: 'Nurse Joy', at: '2026-11-16 09:00:00' },
            ],
          })
        : undefined,
    );
    render(<ConsentCard patient={PATIENT} canRecord />);
    expect(await screen.findByText('Ready to screen')).toBeInTheDocument();
    expect(screen.getAllByText(/notice v3 · staff-assisted · recorded by Nurse Joy/)).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Withdraw research consent' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'History (2)' }));
    const list = screen.getByRole('list', { name: 'Consent history' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getAllByRole('button', { name: 'View signature' })).toHaveLength(2);
  });

  it('read-only for roles that cannot record; no withdrawal action when research was declined', async () => {
    stub((url) => (url.endsWith('/consents') ? json({ current: { care: EMPTY, research: state('declined') }, history: [] }) : undefined));
    const { unmount } = render(<ConsentCard patient={PATIENT} canRecord={false} />);
    expect(await screen.findByText('Care consent needed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record consent' })).toBeNull();
    unmount();
    render(<ConsentCard patient={PATIENT} canRecord />);
    expect(await screen.findByRole('button', { name: 'Record consent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw research consent' })).toBeNull();
  });
});

describe('ScreeningNew consent gate', () => {
  beforeEach(() =>
    useAuth.setState({ user: { id: 3, email: 'hw@x.y', fullName: 'HW', role: 'healthworker', status: 'active' } as never, status: 'signedIn' }),
  );

  const patientRow = { id: PATIENT_ID, patient_code: 'PK01-P0009', full_name: 'Juan Dela Cruz', dob: '1950-01-01', gender: 'male' };

  function renderPage() {
    render(
      <MemoryRouter initialEntries={[`/screenings/new?patientId=${PATIENT_ID}`]}>
        <Routes>
          <Route path="/screenings/new" element={<ScreeningNew />} />
          <Route path="/screenings/:id" element={<p>Session page</p>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('production: Start stays disabled until care consent is recorded; declining research still allows screening', async () => {
    useMeta.setState({ consentRequired: true });
    stub((url, init) => {
      if (url === `/api/patients/${PATIENT_ID}`) return json({ patient: patientRow, consents: { care: EMPTY, research: EMPTY } });
      if (url.endsWith('/consents/assisted')) return json({ consents: { care: state('granted'), research: state('declined') } }, 201);
      if (url === '/api/screenings' && init?.method === 'POST') return json({ screening: { id: 77 } }, 201);
      return undefined;
    });
    renderPage();
    expect(await screen.findByText(/Record the patient's consent to screening and care before starting/)).toBeInTheDocument();
    const startBtn = screen.getByRole('button', { name: /start session/i });
    expect(startBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Record consent' }));
    fireEvent.click(await screen.findByLabelText('Agrees to screening and care'));
    fireEvent.click(screen.getByLabelText('Declines research use'));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign here' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save consent' }));

    expect(await screen.findByText('Care consent recorded')).toBeInTheDocument();
    expect(screen.getByText('Declined · notice v3')).toBeInTheDocument();
    expect(startBtn).toBeEnabled();
    fireEvent.click(startBtn);
    expect(await screen.findByText('Session page')).toBeInTheDocument();
  });

  it('development: no consent is not enforced in the UI, and the server stays the gate', async () => {
    useMeta.setState({ consentRequired: false });
    stub((url, init) => {
      if (url === `/api/patients/${PATIENT_ID}`) return json({ patient: patientRow, consents: { care: EMPTY, research: EMPTY } });
      if (url === '/api/screenings' && init?.method === 'POST')
        return json({ error: { code: 'CONSENT_REQUIRED', message: "Record the patient's consent to screening and care before starting." } }, 409);
      return undefined;
    });
    renderPage();
    expect(await screen.findByText(/This unit does not enforce it/)).toBeInTheDocument();
    const startBtn = screen.getByRole('button', { name: /start session/i });
    expect(startBtn).toBeEnabled();
    fireEvent.click(startBtn);
    // If the server refuses anyway, the page switches to the blocking explanation.
    expect(await screen.findByText(/Declining research use does not prevent screening/)).toBeInTheDocument();
    expect(startBtn).toBeDisabled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Reports } from '../pages/Reports';
import { useAuth } from '../stores/auth';

// PDF.js does not run in jsdom: stand in for the preview and record its URL.
vi.mock('../components/patient/ReportPdfPreview', () => ({
  default: ({ url }: { url: string }) => <div data-testid="pdf-preview">{url}</div>,
}));

const PATIENT = {
  id: 'uuid-1',
  patient_code: 'PK01-P0001',
  user_id: null,
  full_name: 'Maria Santos',
  dob: '1970-05-29',
  gender: 'female',
  phone: '0917-000-0000',
  email: null,
  address: '12 Rizal St, Manila',
  status: 'active',
  verified_by: null,
  verified_at: null,
  created_at: '2026-08-01 00:00:00',
  updated_at: '2026-08-01 00:00:00',
};

function screening(id: number, status: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    screening_code: `S${id}`,
    patient_id: 'uuid-1',
    operator_id: 1,
    laterality: 'unspecified',
    status,
    classification: 'referral',
    confidence: 0.9,
    timings: '{}',
    started_at: '2026-08-02 02:30:00',
    completed_at: '2026-08-02 03:30:00',
    created_at: '2026-08-02 02:30:00',
    remarks: 'Cortical opacity, right eye.',
    ...extra,
  };
}

function report(screeningId: number) {
  return {
    id: screeningId * 10,
    screening_id: screeningId,
    report_type: 'provider_chart',
    reference: `REF-${screeningId}`,
    version: 1,
    pdf_path: `/data/reports/PK01-P0001_${screeningId}_ScreeningResult_v1.pdf`,
    generated_by: 1,
    generated_at: '2026-08-02 03:31:00',
  };
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

/** `blocked`: the server reports Release unavailable; `refuse`: POST /release answers 409. */
function stubApi(opts: { blocked?: boolean; refuse?: boolean } = {}) {
  const state = { released: false };
  const BLOCK = {
    eligible: false,
    code: 'RELEASE_NOT_ELIGIBLE',
    message: 'Release is unavailable: the Right Eye (OD) has not been analyzed.',
    eyes: [{ eye: 'od', resultId: null, issue: 'not_analyzed' }],
  };
  const eligibility = opts.blocked ? BLOCK : { eligible: true, code: null, message: null, eyes: [] };
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/screenings?')) {
      return json({
        screenings: [
          { id: 7, status: 'released', laterality: 'unspecified', createdAt: '2026-08-02 02:30:00', completedAt: '2026-08-02 03:30:00', startedAt: '2026-08-02 02:30:00', patientId: 'uuid-1', patientCode: 'PK01-P0001', patientName: 'Maria Santos', classification: 'referral' },
          { id: 8, status: 'pending_review', laterality: 'unspecified', createdAt: '2026-08-10 02:30:00', completedAt: null, startedAt: '2026-08-10 02:30:00', patientId: 'uuid-1', patientCode: 'PK01-P0001', patientName: 'Maria Santos', classification: null },
        ],
        total: 2,
        page: 1,
        pageSize: 8,
        counts: { all: 2, released: 1, pending: 1 },
      });
    }
    if (url === '/api/screenings/7') {
      return json({ screening: screening(7, 'released'), images: [], aiResults: [{ id: 1 }], reports: [report(7)], patient: PATIENT });
    }
    if (url === '/api/screenings/8/release' && init?.method === 'POST') {
      if (opts.blocked || opts.refuse) return json({ error: { code: 'RELEASE_NOT_ELIGIBLE', message: BLOCK.message } }, 409);
      state.released = true;
      return json({ screening: screening(8, 'released') });
    }
    if (url === '/api/screenings/8') {
      if (state.released) {
        return json({ screening: screening(8, 'released'), images: [], aiResults: [{ id: 2 }], reports: [report(8)], patient: PATIENT });
      }
      return json({ screening: screening(8, 'pending_review', { remarks: null }), images: [], aiResults: [{ id: 2 }], reports: [report(8)], patient: PATIENT, releaseEligibility: eligibility });
    }
    if (url === '/api/patients/uuid-1/screenings') {
      return json({ screenings: [screening(8, 'pending_review'), screening(7, 'released'), screening(9, 'cancelled')] });
    }
    if (url === '/api/patients/uuid-1' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      return json({ patient: { ...PATIENT, full_name: body.fullName, phone: body.phone ?? null, address: body.address ?? null } });
    }
    return json({ error: { code: 'NOT_FOUND' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderReports() {
  render(
    <MemoryRouter initialEntries={['/reports']}>
      {/* The operator shell scrolls inside <main>. */}
      <main>
        <Routes>
          <Route path="/reports" element={<Reports />} />
          <Route path="/screenings/:id" element={<p>Screening session page</p>} />
          <Route path="/patients/:id" element={<p>Patient record page</p>} />
        </Routes>
      </main>
    </MemoryRouter>,
  );
}

describe('Patient Reports → Open modal', () => {
  beforeEach(() =>
    useAuth.setState({
      user: { id: 1, email: 'hw@x.y', fullName: 'Health Worker', role: 'healthworker', status: 'active' } as never,
      status: 'signedIn',
    }),
  );
  afterEach(() => vi.unstubAllGlobals());

  it('opens the selected screening report with patient details, history and the PDF preview', async () => {
    stubApi();
    renderReports();
    fireEvent.click(await screen.findByRole('button', { name: /view patient report for Maria Santos/i }));

    const dialog = await screen.findByRole('dialog', { name: /Patient Examination & AI Screening Record/i });
    await within(dialog).findByText('12 Rizal St, Manila');
    expect(within(dialog).getByText('0917-000-0000')).toBeInTheDocument();
    expect(within(dialog).getByText(/May 29, 1970/)).toBeInTheDocument();
    expect(within(dialog).getByText('Screened')).toBeInTheDocument();
    expect(within(dialog).getByText('Referral Needed')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Remarks')).toHaveValue('Cortical opacity, right eye.');
    // Cancelled sessions are not listed.
    expect(await within(dialog).findByText('2 Sessions Recorded')).toBeInTheDocument();

    expect(await within(dialog).findByTestId('pdf-preview')).toHaveTextContent('/api/screenings/7/reports/provider_chart/pdf');
    expect(within(dialog).getByText('PK01-P0001_7_ScreeningResult_v1.pdf')).toBeInTheDocument();
    // Already released: shown as uploaded, nothing to click.
    expect(within(dialog).getByRole('button', { name: /result uploaded/i })).toBeDisabled();
    expect(within(dialog).getByRole('link', { name: /download/i })).toHaveAttribute('href', '/api/screenings/7/reports/provider_chart/pdf?download=1');
    expect(within(dialog).queryByRole('button', { name: /^upload result$/i })).toBeNull();
  });

  it('offers Upload Result for an unreleased session picked from the history', async () => {
    stubApi();
    renderReports();
    fireEvent.click(await screen.findByRole('button', { name: /view patient report for Maria Santos/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: /view details/i }));

    await waitFor(() =>
      expect(within(dialog).getByTestId('pdf-preview')).toHaveTextContent('/api/screenings/8/reports/provider_chart/pdf'),
    );
    expect(within(dialog).getByRole('button', { name: /^upload result$/i })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: /download/i })).toBeDisabled();
    expect(within(dialog).queryByRole('link', { name: /download/i })).toBeNull();
    expect(within(dialog).getAllByText('Pending Review').length).toBeGreaterThan(0);
    expect(within(dialog).getByRole('link', { name: 'Process Review' })).toHaveAttribute('href', '/screenings/8');
  });

  it('Upload Result releases the screening after confirmation and refreshes the list', async () => {
    const fetchMock = stubApi();
    renderReports();
    fireEvent.click(await screen.findByRole('button', { name: /process review for Maria Santos/i }));
    const dialog = await screen.findByRole('dialog', { name: /Patient Examination/i });
    await within(dialog).findByTestId('pdf-preview');
    const listCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/screenings?')).length;
    const before = listCalls();

    // Escape on the prompt cancels the prompt only.
    fireEvent.click(within(dialog).getByRole('button', { name: /^upload result$/i }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog', { name: /Patient Examination/i })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /^upload result$/i }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^upload result$/i }));

    expect(await within(dialog).findByRole('button', { name: /result uploaded/i })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledWith('/api/screenings/8/release', expect.objectContaining({ method: 'POST' }));
    expect(within(dialog).getByText('Screened')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /download/i })).toHaveAttribute('href', '/api/screenings/8/reports/provider_chart/pdf?download=1');
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });

  it('Upload Result is disabled with the server reason when no current AI result exists (CR2)', async () => {
    const fetchMock = stubApi({ blocked: true });
    renderReports();
    fireEvent.click(await screen.findByRole('button', { name: /process review for Maria Santos/i }));
    const dialog = await screen.findByRole('dialog', { name: /Patient Examination/i });
    const upload = await within(dialog).findByRole('button', { name: /^upload result$/i });
    await waitFor(() => expect(upload).toBeDisabled());
    expect(within(dialog).getByRole('note')).toHaveTextContent('Release is unavailable: the Right Eye (OD) has not been analyzed.');
    expect(fetchMock).not.toHaveBeenCalledWith('/api/screenings/8/release', expect.anything());
  });

  it('a release the server refuses shows its error and never the uploaded state (CR2)', async () => {
    stubApi({ refuse: true });
    renderReports();
    fireEvent.click(await screen.findByRole('button', { name: /process review for Maria Santos/i }));
    const dialog = await screen.findByRole('dialog', { name: /Patient Examination/i });
    await within(dialog).findByTestId('pdf-preview');
    fireEvent.click(within(dialog).getByRole('button', { name: /^upload result$/i }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^upload result$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Release is unavailable/);
    expect(within(dialog).queryByRole('button', { name: /result uploaded/i })).toBeNull();
  });

  it('closes with an exit transition (close button, Escape, backdrop) and locks page scrolling while open', async () => {
    stubApi();
    renderReports();
    const main = document.querySelector('main')!;
    const open = await screen.findByRole('button', { name: /view patient report for Maria Santos/i });

    open.focus(); // jsdom does not move focus on click
    fireEvent.click(open);
    const dialog = await screen.findByRole('dialog');
    expect(document.body.style.overflow).toBe('hidden');
    expect(main.style.overflow).toBe('hidden');
    // Rendered on <body>, outside the page's scroll container.
    expect(main.contains(dialog)).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Close modal' }));
    // Stays mounted for the exit transition, then unmounts and unlocks.
    expect(dialog).toHaveAttribute('data-state', 'closed');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.style.overflow).toBe('');
    expect(main.style.overflow).toBe('');
    expect(open).toHaveFocus();

    fireEvent.click(open);
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(open);
    const again = await screen.findByRole('dialog');
    fireEvent.mouseDown(again.querySelector('[aria-hidden]')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opens Pending Review rows in the modal, with Process Review leading to the review session', async () => {
    stubApi();
    renderReports();
    fireEvent.click(await screen.findByRole('button', { name: /process review for Maria Santos/i }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByTestId('pdf-preview')).toHaveTextContent('/api/screenings/8/reports/provider_chart/pdf');
    expect(within(dialog).getByRole('button', { name: /^upload result$/i })).toBeEnabled();

    fireEvent.click(within(dialog).getByRole('link', { name: /Process Review →/ }));
    expect(await screen.findByText('Screening session page')).toBeInTheDocument();
  });

  describe('Edit Info', () => {
    async function openEdit() {
      const fetchMock = stubApi();
      renderReports();
      fireEvent.click(await screen.findByRole('button', { name: /view patient report for Maria Santos/i }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit Info' }));
      return { fetchMock, dialog };
    }
    const patchCalls = (fetchMock: ReturnType<typeof stubApi>) =>
      fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');

    it('opens the patient edit form inside the same modal, without navigating', async () => {
      const { dialog } = await openEdit();
      // One overlay: the same dialog now shows the edit form.
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      expect(dialog).toHaveAccessibleName(/Edit Patient Information/);
      expect(within(dialog).getByLabelText(/Full Name/)).toHaveValue('Maria Santos');
      expect(within(dialog).getByLabelText(/Full Name/)).toHaveFocus();
      expect(within(dialog).getByRole('button', { name: /Save Changes/ })).toBeInTheDocument();
      expect(screen.queryByText('Patient record page')).toBeNull();
    });

    it('saves, returns to the report with the new details and refreshes the list', async () => {
      const { fetchMock, dialog } = await openEdit();
      const listCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/screenings?')).length;
      const before = listCalls();

      fireEvent.change(within(dialog).getByLabelText(/Full Name/), { target: { value: 'Maria C. Santos' } });
      fireEvent.change(within(dialog).getByLabelText(/^Address/), { target: { value: '45 Mabini St, Quezon City' } });
      fireEvent.click(within(dialog).getByRole('button', { name: /Save Changes/ }));

      expect(await within(dialog).findByText('Patient information updated.')).toBeInTheDocument();
      expect(patchCalls(fetchMock)).toHaveLength(1);
      expect(String(patchCalls(fetchMock)[0][0])).toBe('/api/patients/uuid-1');
      expect(dialog).toHaveAccessibleName(/Patient Examination/);
      expect(within(dialog).getByText('45 Mabini St, Quezon City')).toBeInTheDocument();
      expect(within(dialog).getAllByText('Maria C. Santos').length).toBeGreaterThan(0);
      expect(within(dialog).getByRole('button', { name: 'Edit Info' })).toHaveFocus();
      await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
    });

    it('keeps the form validation and does not save invalid input', async () => {
      const { fetchMock, dialog } = await openEdit();
      fireEvent.change(within(dialog).getByLabelText(/Full Name/), { target: { value: 'M' } });
      fireEvent.click(within(dialog).getByRole('button', { name: /Save Changes/ }));
      expect(await within(dialog).findByText('Enter the full name')).toBeInTheDocument();
      expect(patchCalls(fetchMock)).toHaveLength(0);
    });

    it('asks before discarding changes (Cancel, ✕, Escape, backdrop)', async () => {
      const { fetchMock, dialog } = await openEdit();
      fireEvent.change(within(dialog).getByLabelText(/Phone Number/), { target: { value: '0999' } });

      // Escape → prompt; Keep editing keeps the change.
      fireEvent.keyDown(document, { key: 'Escape' });
      const prompt = screen.getByRole('alertdialog', { name: 'Discard changes?' });
      fireEvent.click(within(prompt).getByRole('button', { name: 'Keep editing' }));
      expect(within(dialog).getByLabelText(/Phone Number/)).toHaveValue('0999');

      // Escape on the prompt closes only the prompt.
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close edit patient information' }));
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(dialog).toHaveAccessibleName(/Edit Patient Information/);

      // Backdrop → prompt too.
      fireEvent.mouseDown(dialog.querySelector('[aria-hidden]')!);
      expect(screen.getByRole('alertdialog', { name: 'Discard changes?' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

      // Cancel → Discard → back to the report, unchanged and unsaved.
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
      expect(dialog).toHaveAccessibleName(/Patient Examination/);
      expect(within(dialog).getByText('0917-000-0000')).toBeInTheDocument();
      expect(patchCalls(fetchMock)).toHaveLength(0);
    });

    it('closes without a prompt when nothing changed', async () => {
      const { dialog } = await openEdit();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(dialog).toHaveAccessibleName(/Patient Examination/);
      // A second Escape closes the whole modal.
      fireEvent.keyDown(document, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
  });
});

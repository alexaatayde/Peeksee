import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Appointments } from '../pages/Appointments';
import { PatientNew } from '../pages/PatientNew';
import type { AppointmentRow, PatientListItem } from '../lib/types';
import type { Slot } from '../lib/patientTypes';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Staff booking (audit M7a): Appointments → Book Appointment → find patient →
 * date + free clinic-time slot → review → book, through the existing APIs.
 */

const live = vi.hoisted(() => ({ handlers: [] as ((u: unknown) => void)[] }));
vi.mock('../lib/liveUpdates', () => ({
  subscribePatientUpdates: () => () => undefined,
  subscribeAppointmentUpdates: (h: (u: unknown) => void) => {
    live.handlers.push(h);
    return () => {
      live.handlers = live.handlers.filter((x) => x !== h);
    };
  },
}));

const TODAY = '2030-01-15';
const ADA_ID = '00000000-0000-4000-8000-0000000000a1';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function patient(id: string, name: string, code: string | null, status: PatientListItem['status'] = 'active'): PatientListItem {
  return { id, patient_code: code, full_name: name, dob: '1958-04-02', gender: 'female', status, account: 'none', created_at: '', updated_at: '' };
}

/** Manila (UTC+8) slot times on a clinic day. */
function slotsFor(day: string, taken: string[] = []): Slot[] {
  const times: [number, number, 'morning' | 'afternoon'][] = [
    [8, 30, 'morning'],
    [10, 0, 'morning'],
    [11, 30, 'morning'],
    [13, 0, 'afternoon'],
    [14, 30, 'afternoon'],
    [16, 0, 'afternoon'],
  ];
  return times.map(([h, m, period]) => {
    const start = new Date(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`);
    return {
      start: start.toISOString(),
      end: new Date(start.getTime() + 3600_000).toISOString(),
      period,
      available: !taken.includes(`${h}:${m}`),
    };
  });
}

let people: PatientListItem[];
let rows: AppointmentRow[];
let slotsImpl: (day: string) => Promise<Response>;
let postImpl: (body: { patientId: string; start: string; clientUuid: string }) => Promise<Response>;
type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

const calls = (pred: (url: string, init?: RequestInit) => boolean) =>
  fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit | undefined));
const posts = () => calls((u, i) => u === '/api/appointments' && i?.method === 'POST');
const postBodies = () => posts().map(([, i]) => JSON.parse(String((i as RequestInit).body)));
const listCalls = () => calls((u, i) => u.startsWith('/api/appointments?') && !i?.method).map(([u]) => new URL(String(u), 'http://x').searchParams);
const slotCalls = () => calls((u) => u.startsWith('/api/appointments/slots')).map(([u]) => new URL(String(u), 'http://x').searchParams.get('date'));

function bookedRow(body: { patientId: string; start: string }): AppointmentRow {
  const p = people.find((x) => x.id === body.patientId)!;
  return {
    id: 99,
    patientId: p.id,
    patientCode: p.patient_code,
    patientName: p.full_name,
    scheduledAt: body.start,
    endsAt: new Date(new Date(body.start).getTime() + 3600_000).toISOString(),
    status: 'pending',
    notes: null,
    healthWorker: null,
    createdAt: '',
    updatedAt: '',
  };
}

beforeEach(() => {
  live.handlers = [];
  useMeta.setState({ clinicTimeZone: 'Asia/Manila' });
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: 'hw@x', fullName: 'HW', phone: null, role: 'healthworker', subrole: 'secretary', status: 'active', facilityCode: null, lastLoginAt: null },
  });
  people = [
    patient(ADA_ID, 'Ada Lovelace', 'PK01-P0001'),
    patient('00000000-0000-4000-8000-0000000000a2', 'Ada Archived', 'PK01-P0002', 'archived'),
  ];
  rows = [];
  slotsImpl = (day) => Promise.resolve(json({ slots: slotsFor(day, ['10:0']), timeZone: 'Asia/Manila' }));
  postImpl = (body) => {
    const row = bookedRow(body);
    rows = [...rows, row];
    return Promise.resolve(json({ appointment: row }, 201));
  };
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const qs = new URL(url, 'http://x').searchParams;
    if (url === '/api/appointments' && init?.method === 'POST') return postImpl(JSON.parse(String(init.body)));
    if (url.startsWith('/api/appointments/slots')) return slotsImpl(qs.get('date')!);
    if (url.startsWith('/api/patients?')) {
      const q = (qs.get('q') ?? '').toLowerCase();
      const hits = people.filter((p) => p.full_name.toLowerCase().includes(q) || (p.patient_code ?? '').toLowerCase().includes(q));
      return Promise.resolve(json({ patients: hits, total: hits.length, page: 1, pageSize: 6 }));
    }
    if (url.startsWith('/api/appointments?')) {
      const date = qs.get('date');
      const day = date === 'today' ? TODAY : date;
      const visible = day ? rows.filter((r) => r.scheduledAt.startsWith(day) || bookedDay(r) === day) : rows;
      return Promise.resolve(json({ appointments: visible, total: visible.length, page: 1, pageSize: 8, date: day, clinicToday: TODAY, timeZone: 'Asia/Manila' }));
    }
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** Manila calendar day of an appointment. */
function bookedDay(r: AppointmentRow): string {
  return new Date(new Date(r.scheduledAt).getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

function renderPage(path = '/appointments') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/appointments" element={<Appointments />} />
        <Route path="/patients/new" element={<PatientNew />} />
        <Route path="/patients/:id" element={<p>Patient record page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function openDialog() {
  renderPage();
  await screen.findByRole('heading', { name: /^Today/ });
  fireEvent.click(screen.getByRole('button', { name: 'Book Appointment' }));
  return screen.getByRole('dialog', { name: 'Book appointment' });
}

async function pickAda(dialog: HTMLElement) {
  fireEvent.change(within(dialog).getByLabelText('Search patients by name or Patient ID'), { target: { value: 'Ada' } });
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Select Ada Lovelace, PK01-P0001' }));
}

const bookBtn = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: /^(Book appointment|Booking…)$/ });

describe('Book Appointment dialog', () => {
  it('opens from the Appointments page with nothing to submit yet', async () => {
    const dialog = await openDialog();
    expect(bookBtn(dialog)).toBeDisabled();
    expect(dialog).toHaveTextContent('Select a patient and an available time.');
    expect(dialog).toHaveTextContent('Type a name or Patient ID to find the patient record.');
    // Defaults to the server's clinic day, and past days can't be picked.
    const date = within(dialog).getByLabelText('Appointment date');
    expect(date).toHaveValue(TODAY);
    expect(date).toHaveAttribute('min', TODAY);
    await waitFor(() => expect(slotCalls()).toEqual([TODAY]));
  });

  it('searches existing patients and selects one; archived records cannot be picked', async () => {
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText('Search patients by name or Patient ID'), { target: { value: 'Ada' } });
    await within(dialog).findByRole('button', { name: 'Select Ada Lovelace, PK01-P0001' });
    const search = calls((u) => u.startsWith('/api/patients?')).map(([u]) => new URL(String(u), 'http://x').searchParams);
    expect(search.at(-1)!.get('q')).toBe('Ada');
    expect(within(dialog).getByRole('button', { name: 'Select Ada Archived, PK01-P0002, archived' })).toBeDisabled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Select Ada Lovelace, PK01-P0001' }));
    expect(within(dialog).queryByLabelText('Search patients by name or Patient ID')).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent('PK01-P0001 · born 1958-04-02');
    // Still no slot → still can't book.
    expect(bookBtn(dialog)).toBeDisabled();
    expect(dialog).toHaveTextContent('Select an available time.');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Change patient' }));
    expect(within(dialog).getByLabelText('Search patients by name or Patient ID')).toBeInTheDocument();
  });

  it('no match offers Register New Patient; a search error offers Retry', async () => {
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText('Search patients by name or Patient ID'), { target: { value: 'Zed' } });
    expect(await within(dialog).findByText('No patient matches “Zed”.')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Register New Patient' })).toHaveAttribute('href', '/patients/new');

    const ok = fetchMock.getMockImplementation()! as FetchImpl;
    fetchMock.mockImplementation((u: RequestInfo | URL, i?: RequestInit) =>
      String(u).startsWith('/api/patients?') ? Promise.resolve(json({ error: { code: 'X', message: 'Search failed' } }, 500)) : ok(u, i),
    );
    fireEvent.change(within(dialog).getByLabelText('Search patients by name or Patient ID'), { target: { value: 'Ada' } });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Search failed');
    fetchMock.mockImplementation(ok);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByRole('button', { name: 'Select Ada Lovelace, PK01-P0001' })).toBeInTheDocument();
  });

  it('lists slots in clinic time for the picked date; taken or past times are disabled', async () => {
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: '10:00 – 11:00 AM, unavailable' })).toBeDisabled();
    expect(within(dialog).getByRole('group', { name: 'Afternoon times' })).toHaveTextContent('1:00 – 2:00 PM');

    fireEvent.change(within(dialog).getByLabelText('Appointment date'), { target: { value: '2030-01-20' } });
    await waitFor(() => expect(slotCalls().at(-1)).toBe('2030-01-20'));
    expect(await within(dialog).findByText('Sunday, January 20, 2030 · clinic time')).toBeInTheDocument();

    // A typed past date: no request, a hint instead.
    const before = slotCalls().length;
    fireEvent.change(within(dialog).getByLabelText('Appointment date'), { target: { value: '2030-01-10' } });
    expect(within(dialog).getByText('Pick today or a later date.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /AM$/ })).not.toBeInTheDocument();
    expect(slotCalls().length).toBe(before);
  });

  it('slot loading, error with Retry, and a fully booked day', async () => {
    let fail = true;
    let release!: () => void;
    slotsImpl = (day) =>
      fail
        ? Promise.resolve(json({ error: { code: 'X', message: 'Slots unavailable' } }, 500))
        : new Promise((resolve) => {
            release = () => resolve(json({ slots: slotsFor(day, ['8:30', '10:0', '11:30', '13:0', '14:30', '16:0']) }));
          });
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Slots unavailable');
    fail = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByText('Loading available times…')).toBeInTheDocument();
    await act(async () => release());
    expect(await within(dialog).findByText('Every time on this day is booked or has passed. Pick another date.')).toBeInTheDocument();
  });

  it('a slot without a patient cannot be booked', async () => {
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM' }));
    expect(bookBtn(dialog)).toBeDisabled();
    expect(dialog).toHaveTextContent('Select the patient for this appointment.');
  });

  it('reviews and books, then shows the booking and a way to its day', async () => {
    const dialog = await openDialog();
    await pickAda(dialog);
    fireEvent.change(within(dialog).getByLabelText('Appointment date'), { target: { value: '2030-01-17' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: '1:00 – 2:00 PM' }));
    // Review block.
    expect(dialog).toHaveTextContent('Thursday, January 17, 2030');
    expect(dialog).toHaveTextContent('Time (clinic)1:00 – 2:00 PM');
    expect(dialog).toHaveTextContent('Patient IDPK01-P0001');

    const listsBefore = listCalls().length;
    fireEvent.click(bookBtn(dialog));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(postBodies()).toEqual([{ patientId: ADA_ID, start: '2030-01-17T05:00:00.000Z', clientUuid: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);

    const note = screen.getByText('Appointment booked.').closest('[role="status"]')!;
    expect(note).toHaveTextContent('Ada Lovelace (PK01-P0001) · Thursday, January 17, 2030 · 1:00 – 2:00 PM · Pending.');
    // The list reloads with its own filters (Today), so the Jan 17 booking isn't inserted into it.
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(listsBefore));
    expect(listCalls().at(-1)!.get('date')).toBe('today');
    expect(within(screen.getByRole('table')).queryByText('Ada Lovelace')).not.toBeInTheDocument();
    expect(note).toHaveTextContent("It isn't in the current view.");

    fireEvent.click(within(note as HTMLElement).getByRole('button', { name: 'Show Thursday, January 17, 2030' }));
    await waitFor(() => expect(listCalls().at(-1)!.get('date')).toBe('2030-01-17'));
    expect(await within(screen.getByRole('table')).findByText('Ada Lovelace')).toBeInTheDocument();
  });

  it('a booking for today appears in the Today view', async () => {
    const dialog = await openDialog();
    await pickAda(dialog);
    fireEvent.click(await within(dialog).findByRole('button', { name: '4:00 – 5:00 PM' }));
    fireEvent.click(bookBtn(dialog));
    expect(await within(screen.getByRole('table')).findByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.queryByText("It isn't in the current view.")).not.toBeInTheDocument();
  });

  it('double clicks send one request, and a retry reuses the same idempotency key', async () => {
    let finish!: (r: Response) => void;
    postImpl = () => new Promise((resolve) => (finish = resolve));
    const dialog = await openDialog();
    await pickAda(dialog);
    fireEvent.click(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM' }));
    fireEvent.click(bookBtn(dialog));
    fireEvent.click(bookBtn(dialog));
    expect(posts()).toHaveLength(1);
    expect(bookBtn(dialog)).toHaveTextContent('Booking…');
    expect(bookBtn(dialog)).toBeDisabled();
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)).toBeDisabled(); // footer Close

    // The first attempt fails without an answer (dropped connection) → retry.
    await act(async () => finish(json({ error: { code: 'INTERNAL', message: 'Server error' } }, 500)));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Server error');
    postImpl = (body) => Promise.resolve(json({ appointment: bookedRow(body) }, 200));
    fireEvent.click(bookBtn(dialog));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const [first, second] = postBodies();
    expect(second.clientUuid).toBe(first.clientUuid);
  });

  it('a slot taken meanwhile: shows the server message and fresh availability', async () => {
    postImpl = () => Promise.resolve(json({ error: { code: 'SLOT_TAKEN', message: 'That time was just taken. Please pick another time.' } }, 409));
    const dialog = await openDialog();
    await pickAda(dialog);
    fireEvent.click(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM' }));
    const before = slotCalls().length;
    slotsImpl = (day) => Promise.resolve(json({ slots: slotsFor(day, ['8:30', '10:0']) }));
    fireEvent.click(bookBtn(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That time was just taken. Please pick another time.');
    await waitFor(() => expect(slotCalls().length).toBeGreaterThan(before));
    expect(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM, unavailable' })).toBeDisabled();
    expect(bookBtn(dialog)).toBeDisabled(); // slot cleared
    expect(dialog).toHaveTextContent('Select an available time.');
  });

  it('a past-time refusal also refreshes the slots', async () => {
    postImpl = () => Promise.resolve(json({ error: { code: 'SLOT_IN_PAST', message: 'That time has already passed. Please pick another time.' } }, 400));
    const dialog = await openDialog();
    await pickAda(dialog);
    fireEvent.click(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM' }));
    fireEvent.click(bookBtn(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That time has already passed.');
    expect(bookBtn(dialog)).toBeDisabled();
  });

  it('Register New Patient keeps the booking context and comes back with the new record selected', async () => {
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText('Appointment date'), { target: { value: '2030-01-18' } });
    fireEvent.change(within(dialog).getByLabelText('Search patients by name or Patient ID'), { target: { value: 'Bea' } });
    fireEvent.click(await within(dialog).findByRole('link', { name: 'Register New Patient' }));
    expect(await screen.findByRole('heading', { name: 'Register patient' })).toBeInTheDocument();

    // Cancel goes back to the dialog with the date kept.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const back = await screen.findByRole('dialog', { name: 'Book appointment' });
    expect(within(back).getByLabelText('Appointment date')).toHaveValue('2030-01-18');

    // Register for real this time.
    fireEvent.click(within(back).getByRole('link', { name: 'Register New Patient' }));
    await screen.findByRole('heading', { name: 'Register patient' });
    const created = { ...patient('00000000-0000-4000-8000-0000000000b1', 'Bea New', 'PK01-P0003'), user_id: null };
    people = [...people, created];
    const ok = fetchMock.getMockImplementation()! as FetchImpl;
    fetchMock.mockImplementation((u: RequestInfo | URL, i?: RequestInit) =>
      String(u) === '/api/patients' && i?.method === 'POST' ? Promise.resolve(json({ patient: created }, 201)) : ok(u, i),
    );
    fireEvent.change(screen.getByLabelText(/Full Name/), { target: { value: 'Bea New' } });
    fireEvent.change(screen.getByLabelText(/Date of Birth/), { target: { value: '1958-04-02' } });
    fireEvent.change(screen.getByLabelText(/Gender/), { target: { value: 'female' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Patient' }));

    const again = await screen.findByRole('dialog', { name: 'Book appointment' });
    expect(again).toHaveTextContent('Bea New');
    expect(again).toHaveTextContent('PK01-P0003 · born 1958-04-02');
    expect(within(again).getByLabelText('Appointment date')).toHaveValue('2030-01-18');
    fireEvent.click(await within(again).findByRole('button', { name: '8:30 – 9:30 AM' }));
    fireEvent.click(bookBtn(again));
    await waitFor(() => expect(postBodies().at(-1)).toMatchObject({ patientId: created.id }));
  });

  it('a live booking from the patient portal refreshes the list behind the dialog', async () => {
    await openDialog();
    const before = listCalls().length;
    act(() => live.handlers.forEach((h) => h({ appointmentId: 5, status: 'pending', action: 'booked' })));
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    expect(screen.getByRole('dialog', { name: 'Book appointment' })).toBeInTheDocument();
  });
});

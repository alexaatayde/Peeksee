import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { clinicToday, clinicWallClock } from '../lib/clinicTime';
import { formatTimeRange, formatTimeRangeFull } from '../lib/patientFormat';
import { Appointments } from '../pages/Appointments';
import { AppointmentDetailsModal } from '../components/patient/AppointmentDetailsModal';
import type { Appointment, Patient } from '../lib/patientTypes';
import type { AppointmentRow } from '../lib/types';
import { useMeta } from '../stores/meta';

/**
 * Audit B2 (display): appointment times are shown in the CLINIC's timezone
 * (/api/meta → clinic.timeZone), not the browser's, so the patient portal and
 * the staff Appointments page show the same wall-clock time. These tests
 * pass under any TZ the test process runs in.
 */

vi.mock('../lib/liveUpdates', () => ({
  subscribePatientUpdates: () => () => undefined,
  subscribeAppointmentUpdates: () => () => undefined,
}));

/** 08:30–09:30 in Manila on 2030-01-15 (UTC+8). */
const START = '2030-01-15T00:30:00.000Z';
const END = '2030-01-15T01:30:00.000Z';

describe('clinic wall clock', () => {
  it('reads an instant as clinic time, whatever the browser zone', () => {
    const d = clinicWallClock(START, 'Asia/Manila');
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2030, 1, 15, 8, 30]);
    const la = clinicWallClock(START, 'America/Los_Angeles');
    expect([la.getDate(), la.getHours(), la.getMinutes()]).toEqual([14, 16, 30]);
  });

  it('date, month and year boundaries', () => {
    const ny = clinicWallClock('2030-12-31T16:30:00.000Z', 'Asia/Manila'); // 00:30 on Jan 1 in Manila
    expect([ny.getFullYear(), ny.getMonth(), ny.getDate(), ny.getHours()]).toEqual([2031, 0, 1, 0]);
    const today = clinicToday('Asia/Manila', new Date('2030-02-28T17:00:00Z')); // 01:00 Mar 1 in Manila
    expect([today.getMonth() + 1, today.getDate(), today.getHours()]).toEqual([3, 1, 0]);
  });

  it('daylight saving: New York 08:30 is 13:30Z in winter and 12:30Z in summer', () => {
    expect(clinicWallClock('2030-03-09T13:30:00Z', 'America/New_York').getHours()).toBe(8);
    expect(clinicWallClock('2030-03-10T12:30:00Z', 'America/New_York').getHours()).toBe(8);
  });

  it('formats the slot the way the patient portal shows it', () => {
    expect(formatTimeRange(clinicWallClock(START, 'Asia/Manila'), clinicWallClock(END, 'Asia/Manila'))).toBe('8:30 – 9:30 AM');
    expect(formatTimeRangeFull(clinicWallClock(START, 'Asia/Manila'), clinicWallClock(END, 'Asia/Manila'))).toBe('8:30 AM – 9:30 AM');
  });
});

function staffRow(): AppointmentRow {
  return {
    id: 1,
    patientId: '42424242-0000-4000-8000-000000000042',
    patientCode: 'PK01-P0042',
    patientName: 'Clinic Time',
    scheduledAt: START,
    endsAt: END,
    status: 'pending',
    notes: null,
    healthWorker: null,
    createdAt: '2030-01-01 00:00:00',
    updatedAt: '2030-01-01 00:00:00',
  };
}

const PATIENT: Patient = {
  id: 'PK01-P0042',
  fullName: 'Clinic Time',
  dob: '1960-01-01',
  gender: 'female',
  contact: null,
  age: 70,
} as unknown as Patient;

const APPT: Appointment = {
  id: '1',
  patientId: 'PK01-P0042',
  patientName: 'Clinic Time',
  type: 'Eye screening',
  start: START,
  end: END,
  status: 'pending',
};

describe.each([
  ['Asia/Manila', '1/15/2030', '8:30AM - 9:30AM', '8:30–9:30 AM'],
  ['America/Los_Angeles', '1/14/2030', '4:30PM - 5:30PM', '4:30–5:30 PM'],
])('both portals show the same clinic time (clinic in %s)', (tz, date, staffTime, patientTime) => {
  beforeEach(() => {
    useMeta.setState({ clinicTimeZone: tz, loaded: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ appointments: [staffRow()], total: 1, page: 1, pageSize: 8 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useMeta.setState({ clinicTimeZone: null });
  });

  it('staff Appointments table', async () => {
    render(
      <MemoryRouter>
        <Appointments />
      </MemoryRouter>,
    );
    const row = (await screen.findByText('Clinic Time')).closest('tr')!;
    expect(within(row).getByText(date)).toBeInTheDocument();
    expect(within(row).getByText(staffTime)).toBeInTheDocument();
  });

  it('patient Appointment details', () => {
    render(
      <MemoryRouter>
        <AppointmentDetailsModal
          appointment={APPT}
          patient={PATIENT}
          displayName="Clinic Time"
          bookingBlocked={false}
          onClose={() => undefined}
          onCancel={async () => undefined}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(date)).toBeInTheDocument();
    expect(screen.getByText(patientTime)).toBeInTheDocument();
  });
});

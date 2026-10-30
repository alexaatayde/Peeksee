/**
 * MOCK DATA for patient-portal endpoints that the backend does not have yet.
 * Only `lib/patientApi.ts` imports this file. Replace each function with the
 * real call once its endpoint exists:
 *
 *   GET   /api/appointments                 → mockListAppointments
 *   POST  /api/appointments                 → mockCreateAppointment
 *   POST  /api/appointments/:id/cancel      → mockCancelAppointment
 *   GET   /api/appointments/slots?date=     → mockListSlots
 *   GET/PATCH security preferences          → mockGetSecurityPrefs / mockUpdateSecurityPrefs
 *
 * State lives in memory, so it survives navigation but resets on reload.
 */
import { ApiError } from './api';
import type { Appointment, AppointmentStatus, Patient, SecurityPrefs, Slot, SlotPeriod } from './patientTypes';

const SCREENING_TYPE = 'Cataract Eye Fundus Screening';

/** Bookable times per day (HANDOFF §4.5). [hour, minute] start; every slot is 1 hour. */
const SLOT_TIMES: { period: SlotPeriod; h: number; m: number }[] = [
  { period: 'morning', h: 8, m: 30 },
  { period: 'morning', h: 10, m: 0 },
  { period: 'morning', h: 11, m: 30 },
  { period: 'afternoon', h: 13, m: 0 },
  { period: 'afternoon', h: 14, m: 30 },
  { period: 'afternoon', h: 16, m: 0 },
];

/** Times other patients have taken on every day (the design's struck-through slots). */
const TAKEN_BY_OTHERS = new Set(['8:30', '14:30']);

const SAMPLE_HEALTH_WORKER = { name: 'Jean Grey', role: 'Health worker' };

let appointments: Appointment[] | null = null;
let nextId = 100;

function at(daysFromToday: number, h: number, m: number): Date {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  d.setDate(d.getDate() + daysFromToday);
  return d;
}

function makeAppointment(patient: Patient, start: Date, status: AppointmentStatus, withWorker: boolean): Appointment {
  return {
    id: String(nextId++),
    patientId: patient.id,
    patientName: patient.fullName,
    type: SCREENING_TYPE,
    start: start.toISOString(),
    end: new Date(start.getTime() + 60 * 60 * 1000).toISOString(),
    status,
    healthWorker: withWorker ? SAMPLE_HEALTH_WORKER : undefined,
  };
}

function seed(patient: Patient): Appointment[] {
  // A patient whose ID is still being issued cannot have booked yet.
  if (!patient.id) return [];
  return [
    makeAppointment(patient, at(3, 10, 30), 'confirmed', true),
    makeAppointment(patient, at(6, 13, 0), 'pending', false),
    makeAppointment(patient, at(-2, 10, 30), 'cancelled', true),
    makeAppointment(patient, at(10, 10, 0), 'declined', false),
    makeAppointment(patient, at(-21, 10, 30), 'completed', true),
  ];
}

function store(patient: Patient): Appointment[] {
  if (!appointments) appointments = seed(patient);
  return appointments;
}

const delay = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 150));

/** Newest first. */
export function mockListAppointments(patient: Patient): Promise<Appointment[]> {
  const list = [...store(patient)].sort((a, b) => b.start.localeCompare(a.start));
  return delay(list.map((a) => ({ ...a })));
}

export function mockListSlots(patient: Patient, day: Date): Promise<Slot[]> {
  const now = new Date();
  const mine = store(patient).filter((a) => a.status !== 'cancelled' && a.status !== 'declined');
  const slots = SLOT_TIMES.map(({ period, h, m }) => {
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const taken =
      TAKEN_BY_OTHERS.has(`${h}:${String(m).padStart(2, '0')}`) ||
      mine.some((a) => new Date(a.start).getTime() === start.getTime());
    return { start: start.toISOString(), end: end.toISOString(), period, available: !taken && start > now };
  });
  return delay(slots);
}

export async function mockCreateAppointment(patient: Patient, slot: Slot): Promise<Appointment> {
  const slots = await mockListSlots(patient, new Date(slot.start));
  const match = slots.find((s) => s.start === slot.start);
  if (!match?.available) {
    throw new ApiError(409, 'SLOT_TAKEN', 'That time was just taken. Please pick another time.');
  }
  const created = makeAppointment(patient, new Date(slot.start), 'pending', false);
  store(patient).push(created);
  return { ...created };
}

/** Patients may cancel Pending and Confirmed appointments only (HANDOFF §8.2).
 *  The real endpoint must enforce the same rule. */
export async function mockCancelAppointment(patient: Patient, id: string): Promise<Appointment> {
  const appt = store(patient).find((a) => a.id === id);
  if (!appt) throw new ApiError(404, 'NOT_FOUND', 'Appointment not found');
  if (appt.status !== 'pending' && appt.status !== 'confirmed') {
    throw new ApiError(409, 'CONFLICT', 'This appointment can no longer be cancelled.');
  }
  appt.status = 'cancelled';
  return delay({ ...appt });
}

let securityPrefs: SecurityPrefs = { twoFactor: false, loginAlerts: true };

export function mockGetSecurityPrefs(): Promise<SecurityPrefs> {
  return delay({ ...securityPrefs });
}

export function mockUpdateSecurityPrefs(next: Partial<SecurityPrefs>): Promise<SecurityPrefs> {
  securityPrefs = { ...securityPrefs, ...next };
  return delay({ ...securityPrefs });
}

/** Test hook: forget mock state between tests. */
export function resetPatientMocks(): void {
  appointments = null;
  nextId = 100;
  securityPrefs = { twoFactor: false, loginAlerts: true };
}

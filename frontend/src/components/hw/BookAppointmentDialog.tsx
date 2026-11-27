import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { IcCalendar } from '../admin/icons';
import { Modal, Note } from '../admin/ui';
import { Avatar } from './ui';
import { SlotPicker, longDay, slotLabel, useClinicSlots } from './SlotPicker';
import { ApiError, get, post } from '../../lib/api';
import type { Slot } from '../../lib/patientTypes';
import type { AppointmentRow, PatientListItem, PatientListResponse } from '../../lib/types';

/** The patient fields the dialog needs (a GET /api/patients row, or the record just registered). */
export interface BookingPatient {
  id: string;
  full_name: string;
  patient_code: string | null;
  dob: string;
}

/** Carried through registration (router state) so the dialog reopens where staff left it. */
export interface BookingReturn {
  date?: string;
  patient?: BookingPatient;
}

const SEARCH_SIZE = 6;

// Shared with the reschedule dialog (M7b); re-exported for existing importers.
export { longDay, slotLabel };

/**
 * Staff booking (audit M7a): find an existing patient, pick a clinic day and
 * one of its free slots, review, book. Everything goes through the existing
 * APIs — GET /api/patients (search), GET /api/appointments/slots (CLINIC_TIMEZONE
 * slots with availability) and POST /api/appointments with `patientId` — so the
 * server keeps every rule: future slots only, one active booking per slot,
 * staff role + portal, and a per-request `clientUuid` so a double click or a
 * retry returns the first booking instead of making a second one.
 */
export function BookAppointmentDialog({
  tz,
  today,
  initial,
  onClose,
  onBooked,
}: {
  tz: string;
  /** The clinic's calendar day ("YYYY-MM-DD"), from the server. */
  today: string;
  initial?: BookingReturn;
  onClose: () => void;
  onBooked: (appointment: AppointmentRow) => void;
}) {
  const [patient, setPatient] = useState<BookingPatient | null>(initial?.patient ?? null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PatientListItem[] | null>(null);
  const [resultsTotal, setResultsTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [date, setDate] = useState(initial?.date && initial.date >= today ? initial.date : today);
  const { slots, error: slotsError, dateOk, reload: loadSlots } = useClinicSlots(date, today);
  const [slot, setSlot] = useState<Slot | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One idempotency key per patient + slot, kept across retries of that same booking.
  const requestKey = useRef<{ for: string; key: string } | null>(null);
  // Synchronous guard: a second click lands before React re-renders the disabled button.
  const inFlight = useRef(false);
  const searchSeq = useRef(0);

  /* ------------------------------------------------------ patient search --- */
  const search = useCallback(async (text: string) => {
    const id = ++searchSeq.current;
    setSearching(true);
    setSearchError(null);
    try {
      const qs = new URLSearchParams({ q: text, sort: 'name', page: '1', pageSize: String(SEARCH_SIZE) });
      const res = await get<PatientListResponse>(`/api/patients?${qs}`);
      if (id !== searchSeq.current) return;
      setResults(res.patients);
      setResultsTotal(res.total);
    } catch (err) {
      if (id === searchSeq.current) setSearchError(err instanceof ApiError ? err.message : 'Unable to search patients.');
    } finally {
      if (id === searchSeq.current) setSearching(false);
    }
  }, []);

  useEffect(() => {
    const text = query.trim();
    if (!text) {
      searchSeq.current++;
      setResults(null);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const timer = setTimeout(() => void search(text), 250);
    return () => clearTimeout(timer);
  }, [query, search]);

  /* ---------------------------------------------------------------- book --- */
  const book = async () => {
    if (!patient || !slot || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const target = `${patient.id}|${slot.start}`;
    if (requestKey.current?.for !== target) requestKey.current = { for: target, key: crypto.randomUUID() };
    try {
      const res = await post<{ appointment: AppointmentRow }>('/api/appointments', {
        patientId: patient.id,
        start: slot.start,
        clientUuid: requestKey.current.key,
      });
      requestKey.current = null;
      onBooked(res.appointment);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to book this appointment. Try again.');
      if (err instanceof ApiError) {
        const code = err.code;
        // The time is gone (taken meanwhile, or now in the past): show fresh availability.
        if (code === 'SLOT_TAKEN' || code === 'SLOT_IN_PAST' || code === 'INVALID_SLOT') {
          setSlot(null);
          void loadSlots();
        }
        // The record can no longer be booked: pick the patient again.
        if (code === 'NOT_FOUND' || code === 'PATIENT_ARCHIVED') setPatient(null);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const close = () => {
    if (!busy) onClose();
  };

  const registerState: { bookingReturn: BookingReturn } = { bookingReturn: { date } };

  return (
    <Modal title="Book appointment" icon={<IcCalendar />} onClose={close} wide>
      {/* Step 1: patient */}
      <fieldset className="book-step">
        <legend>1 · Patient</legend>
        {patient ? (
          <div className="pick on" aria-live="polite">
            <Avatar name={patient.full_name} />
            <span style={{ flex: 1, minWidth: 0 }}>
              <span className="t1" style={{ display: 'block', fontWeight: 600 }}>
                {patient.full_name}
              </span>
              <span className="t2 mono" style={{ fontSize: 13 }}>
                {patient.patient_code ?? 'Patient ID pending'} · born {patient.dob}
              </span>
            </span>
            <button type="button" className="btn2 sm" onClick={() => setPatient(null)} disabled={busy}>
              Change patient
            </button>
          </div>
        ) : (
          <>
            <label className="sr-only" htmlFor="book-patient-search">
              Search patients by name or Patient ID
            </label>
            <input
              id="book-patient-search"
              className="inp"
              type="search"
              autoComplete="off"
              placeholder="Search by patient name or Patient ID"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div aria-live="polite">
              {!query.trim() && <p className="t2" style={{ margin: 0 }}>Type a name or Patient ID to find the patient record.</p>}
              {searching && <p className="t2" style={{ margin: 0 }}>Searching…</p>}
              {searchError && (
                <Note role="alert">
                  {searchError}{' '}
                  <button type="button" className="btn2 sm" onClick={() => void search(query.trim())} style={{ marginLeft: 8 }}>
                    Retry
                  </button>
                </Note>
              )}
              {!searching && !searchError && results && results.length === 0 && (
                <p className="t2" style={{ margin: 0 }}>No patient matches “{query.trim()}”.</p>
              )}
            </div>
            {!searchError && results && results.length > 0 && (
              <ul className="pick-list" aria-label="Matching patients">
                {results.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className="pick"
                      // Archived records can't be booked (the server refuses them too).
                      disabled={p.status === 'archived'}
                      aria-label={`Select ${p.full_name}, ${p.patient_code ?? 'Patient ID pending'}${p.status === 'archived' ? ', archived' : ''}`}
                      onClick={() => {
                        setPatient({ id: p.id, full_name: p.full_name, patient_code: p.patient_code, dob: p.dob });
                        setError(null);
                      }}
                    >
                      <Avatar name={p.full_name} />
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: 'block', fontWeight: 500 }}>{p.full_name}</span>
                        <span className="t2 mono" style={{ fontSize: 13 }}>
                          {p.patient_code ?? 'Patient ID pending'} · born {p.dob}
                        </span>
                      </span>
                      {p.status === 'archived' && <span className="bd b-mute">Archived</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!searchError && results && resultsTotal > results.length && (
              <p className="t2" style={{ margin: 0 }}>
                Showing {results.length} of {resultsTotal}. Type more of the name or the Patient ID to narrow it down.
              </p>
            )}
            <p className="t2" style={{ margin: 0 }}>
              Not registered yet?{' '}
              <Link to="/patients/new" state={registerState} className="more" style={{ minHeight: 0 }}>
                Register New Patient
              </Link>
            </p>
          </>
        )}
      </fieldset>

      {/* Step 2: date and time */}
      <fieldset className="book-step">
        <legend>2 · Date and time</legend>
        <SlotPicker
          idPrefix="book"
          tz={tz}
          today={today}
          date={date}
          onDate={(next) => {
            setDate(next);
            setSlot(null); // availability is per date
            setError(null);
          }}
          slots={slots}
          slotsError={slotsError}
          dateOk={dateOk}
          onRetry={() => void loadSlots()}
          selected={slot}
          onSelect={(s) => {
            setSlot(s);
            setError(null);
          }}
          busy={busy}
        />
      </fieldset>

      {/* Step 3: review */}
      <section className="book-step" aria-labelledby="book-review-h">
        <span className="lbl" id="book-review-h">
          3 · Review
        </span>
        {patient && slot ? (
          <>
            <dl className="kvg">
              <div>
                <dt>Patient</dt>
                <dd>{patient.full_name}</dd>
              </div>
              <div>
                <dt>Patient ID</dt>
                <dd className="mono">{patient.patient_code ?? 'Pending'}</dd>
              </div>
              <div>
                <dt>Date</dt>
                <dd>{longDay(date)}</dd>
              </div>
              <div>
                <dt>Time (clinic)</dt>
                <dd>{slotLabel(slot.start, slot.end, tz)}</dd>
              </div>
            </dl>
            <p className="t2" style={{ margin: 0, fontSize: 13 }}>
              It is saved as Pending, the same as a patient booking. Confirm it from the list when the visit is agreed.
            </p>
          </>
        ) : (
          <p className="t2" style={{ margin: 0 }}>
            {!patient && !slot
              ? 'Select a patient and an available time.'
              : !patient
                ? 'Select the patient for this appointment.'
                : 'Select an available time.'}
          </p>
        )}
      </section>

      {error && <Note role="alert">{error}</Note>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
        <button className="btn2" type="button" onClick={close} disabled={busy}>
          Close
        </button>
        <button className="btn" type="button" onClick={() => void book()} disabled={!patient || !slot || busy}>
          {busy ? 'Booking…' : 'Book appointment'}
        </button>
      </div>
    </Modal>
  );
}

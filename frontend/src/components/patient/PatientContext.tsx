import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api';
import { getPatient } from '../../lib/patientApi';
import type { Patient } from '../../lib/patientTypes';

interface PatientState {
  patient: Patient | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

const Ctx = createContext<PatientState | null>(null);

/** Loads the signed-in patient's record once for all patient screens. */
export function PatientProvider({ children }: { children: ReactNode }) {
  const [patient, setPatient] = useState<Patient | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    getPatient()
      .then(setPatient)
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : 'Unable to load your record.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(reload, [reload]);

  return <Ctx.Provider value={{ patient, loading, error, reload }}>{children}</Ctx.Provider>;
}

export function usePatient(): PatientState {
  const value = useContext(Ctx);
  if (!value) throw new Error('usePatient must be used inside PatientProvider');
  return value;
}

/** Empty My Reports / Screening History. */
export const NO_REPORTS_MESSAGE =
  'No reports yet. Reports appear after your Patient ID is issued and your first screening is completed.';

/** The message shown while the Admin has not issued the Patient ID yet. */
export const PATIENT_ID_PENDING_MESSAGE =
  'Your Patient ID is being issued. You can book screenings and view reports once a health worker verifies your registration.';

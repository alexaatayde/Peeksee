import { ApiError, patch } from './api';
import { queueWrite } from './offline/store';
import { syncNow } from './offline/sync';
import type { Patient } from './types';
import type { PatientFormValues } from '../pages/PatientForm';

/** `saved`: the server has the change. `queued`: offline, stored on this
 *  device and synced later (refused if the record changed meanwhile). */
export type PatientEditResult = { status: 'saved'; patient: Patient } | { status: 'queued' };

/**
 * Saves an edit to a patient record. Shared by the Patient Record page and
 * the Edit Info modal so both validate, save and queue offline the same way.
 * Throws ApiError when the server refuses the change while online.
 */
export async function savePatientEdit(patient: Patient, values: PatientFormValues): Promise<PatientEditResult> {
  const payload = {
    fullName: values.fullName,
    dob: values.dob,
    gender: values.gender,
    phone: values.phone || undefined,
    email: values.email || undefined,
    address: values.address || undefined,
  };
  const queue = () =>
    queueWrite({
      clientUuid: crypto.randomUUID(),
      op: 'patient_update',
      data: { id: patient.id, ...payload },
      updatedAt: new Date().toISOString(),
      // The record version this edit is based on: the server applies it only
      // if nobody changed the record since (patients.version, audit M3.1).
      ...(typeof patient.version === 'number' ? { baseVersion: patient.version } : {}),
      createdAt: Date.now(),
    });

  if (!navigator.onLine) {
    await queue();
    return { status: 'queued' };
  }
  try {
    const res = await patch<{ patient: Patient }>(`/api/patients/${patient.id}`, payload);
    return { status: 'saved', patient: res.patient };
  } catch (err) {
    // The connection dropped mid-request: keep the edit for sync.
    if (err instanceof ApiError && !navigator.onLine) {
      await queue();
      void syncNow();
      return { status: 'queued' };
    }
    throw err;
  }
}

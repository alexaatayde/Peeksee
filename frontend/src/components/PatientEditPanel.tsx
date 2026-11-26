import { useEffect, useRef } from 'react';
import { savePatientEdit, type PatientEditResult } from '../lib/patientEdit';
import type { Patient } from '../lib/types';
import { PatientForm } from '../pages/PatientForm';

/**
 * Edit Info inside an existing modal: the Patient Record edit form
 * (PatientForm, same validation and save path as the Patient Record page)
 * in a panel the host places under its own backdrop, so there is never a
 * second overlay. The host owns Escape, backdrop clicks and the
 * unsaved-changes prompt; ✕ and Cancel both call `onCancel`.
 */
export function PatientEditPanel({
  patient,
  titleId,
  className,
  onSaved,
  onCancel,
  onDirtyChange,
}: {
  patient: Patient;
  titleId: string;
  className: string;
  onSaved: (result: PatientEditResult) => void;
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);

  // Focus the first field when the panel opens.
  useEffect(() => {
    bodyRef.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
  }, []);

  return (
    <div className={className}>
      <div className="flex items-center justify-between gap-3 px-5 sm:px-6 py-3.5 border-b border-slate-200 bg-white shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-full bg-pk-tint flex items-center justify-center text-pk-link shrink-0">
            <svg aria-hidden className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2.2" viewBox="0 0 24 24">
              <path
                d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <div className="min-w-0">
            <h2 id={titleId} className="text-sm font-bold text-slate-900 leading-tight flex items-center gap-2 flex-wrap">
              Edit Patient Information
              {patient.patient_code && (
                <span className="text-[10px] font-mono font-semibold px-2.5 py-0.5 rounded-full bg-[#E3ECF8] text-[#123A6B]">
                  {patient.patient_code}
                </span>
              )}
            </h2>
            <p className="text-[11px] text-slate-400 mt-1 leading-none truncate">{patient.full_name}</p>
          </div>
        </div>
        <button
          aria-label="Close edit patient information"
          className="w-11 h-11 rounded-full text-pk-ink hover:bg-pk-fill flex items-center justify-center transition shrink-0"
          onClick={onCancel}
          type="button"
        >
          <svg aria-hidden className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
          </svg>
        </button>
      </div>
      <div ref={bodyRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 sm:px-6 pt-6 pb-5">
        <PatientForm
          layout="plain"
          initial={patient}
          submitLabel="Save Changes"
          onCancel={onCancel}
          onDirtyChange={onDirtyChange}
          onSubmit={async (values) => onSaved(await savePatientEdit(patient, values))}
        />
      </div>
    </div>
  );
}

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ApiError, get, post } from '../lib/api';
import type { PatientEditResult } from '../lib/patientEdit';
import { formatTime, genderLabel, initialsOf, parseCalendarDate, parseDbDate } from '../lib/patientFormat';
import type { ReportInfo, Screening, ScreeningDetail } from '../lib/types';
import { useAuth } from '../stores/auth';
import { PatientEditPanel } from './PatientEditPanel';

// react-pdf/pdfjs load only when a report is opened.
const ReportPdfPreview = lazy(() => import('./patient/ReportPdfPreview'));

/** The Screening Report (stored as `provider_chart`). */
const REPORT_TYPE: ReportInfo['report_type'] = 'provider_chart';
/** Portal navy (pk-navy) for strong secondary actions. */
const BRAND = '#123A6B';
/** Shared surface for the report and Edit Info panels. */
const PANEL_SURFACE =
  'relative bg-white w-full max-h-[92vh] rounded-[28px] border border-pk-border shadow-pk-modal flex-col overflow-hidden transition-[opacity,transform] motion-reduce:transition-none motion-reduce:transform-none';
const PANEL_IN = 'opacity-100 translate-y-0 scale-100 duration-200 ease-out';
const PANEL_OUT = 'opacity-0 translate-y-2 scale-[0.985] duration-150 ease-in';
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Exit transition length; matches the `duration-150` exit classes below. */
const EXIT_MS = 150;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** False on the first paint, true on the next frame: drives enter transitions. */
function useEntered(): boolean {
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return entered;
}

/** Like useEntered, for a layer that opens and closes while mounted:
 *  false while `open` is false, true from the frame after it opens. */
function useEnteredWhen(open: boolean): boolean {
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (!open) {
      setEntered(false);
      return;
    }
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return entered;
}

/**
 * Locks page scrolling while the modal is open. The operator shell scrolls
 * inside <main>, not <body>, so both are locked; the main scrollbar's width
 * is kept as padding so the page does not shift sideways. Restored on close.
 */
function useScrollLock() {
  useEffect(() => {
    const body = document.body;
    const main = document.querySelector('main');
    const saved = {
      bodyOverflow: body.style.overflow,
      mainOverflow: main?.style.overflow ?? '',
      mainPadding: main?.style.paddingRight ?? '',
    };
    body.style.overflow = 'hidden';
    if (main) {
      const gutter = main.offsetWidth - main.clientWidth;
      if (gutter > 0) {
        const padding = parseFloat(getComputedStyle(main).paddingRight) || 0;
        main.style.paddingRight = `${padding + gutter}px`;
      }
      main.style.overflow = 'hidden';
    }
    return () => {
      body.style.overflow = saved.bodyOverflow;
      if (main) {
        main.style.overflow = saved.mainOverflow;
        main.style.paddingRight = saved.mainPadding;
      }
    };
  }, []);
}
const WRITE_ROLES = ['superadmin', 'admin', 'healthworker'];

type ScreeningWithRemarks = Screening & { remarks?: string | null };
type Detail = Omit<ScreeningDetail, 'screening'> & { screening: ScreeningWithRemarks };

function ageFrom(dob: string): number {
  const d = parseCalendarDate(dob);
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}

function dobLabel(dob: string): string {
  const d = parseCalendarDate(dob);
  const date = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  return `${date} (${ageFrom(dob)} yrs)`;
}

function sessionDate(s: Screening): string {
  return parseDbDate(s.started_at ?? s.created_at).toLocaleDateString('en-US');
}

function sessionWindow(s: Screening): string {
  const start = formatTime(parseDbDate(s.started_at ?? s.created_at));
  return s.completed_at ? `${start} - ${formatTime(parseDbDate(s.completed_at))}` : start;
}

function fileNameOf(report: ReportInfo): string {
  return report.pdf_path.split(/[\\/]/).pop() ?? report.reference;
}

function Field({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'col-span-2 pt-2 border-t border-slate-200/60' : undefined}>
      <span className="text-[10px] text-slate-400 uppercase font-semibold block leading-tight">{label}</span>
      <span className="font-medium text-slate-800 text-xs mt-0.5 block break-words">{children}</span>
    </div>
  );
}

function Tag({ tone, children }: { tone: 'emerald' | 'rose' | 'amber' | 'sky'; children: ReactNode }) {
  const tones = {
    emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    rose: 'bg-rose-50 text-rose-700 border-rose-200',
    amber: 'bg-amber-50 text-amber-700 border-amber-200',
    sky: 'bg-[#E3ECF8] text-[#123A6B] border-transparent',
  };
  return <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium border leading-none ${tones[tone]}`}>{children}</span>;
}

const UPLOAD_ICON = (
  <svg aria-hidden className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
  </svg>
);

const DOWNLOAD_ICON = (
  <svg aria-hidden className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
  </svg>
);

const CHECK_ICON = (
  <svg aria-hidden className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
  </svg>
);

/**
 * Patient Reports → Open (Stitch `peeksee_patient_reports_modal`): the
 * patient's details, session history and remarks beside the Screening
 * Report PDF. Upload Result releases a reviewed screening to the patient
 * (the existing release step; the server enforces its rules).
 */
export function PatientReportModal({
  screeningId,
  onClose,
  onChanged,
}: {
  screeningId: number;
  onClose: () => void;
  /** Called after a result is uploaded (released), so the list can refresh. */
  onChanged?: () => void;
}) {
  const role = useAuth((s) => s.user?.role);
  const canWrite = role !== undefined && WRITE_ROLES.includes(role);

  const [currentId, setCurrentId] = useState(screeningId);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [history, setHistory] = useState<Screening[] | null>(null);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [confirmUpload, setConfirmUpload] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const entered = useEntered();
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const exitTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(exitTimer.current), []);
  const shown = entered && !leaving;
  useScrollLock();

  /** Every close path: play the exit transition, then unmount. */
  const requestClose = useCallback(() => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    exitTimer.current = window.setTimeout(onClose, prefersReducedMotion() ? 0 : EXIT_MS);
  }, [onClose]);
  // Edit Info: swaps the report for the Patient Record edit form under the
  // same backdrop (no second overlay).
  const [editing, setEditing] = useState(false);
  const [editDirty, setEditDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const editEntered = useEnteredWhen(editing);
  const rootRef = useRef<HTMLDivElement>(null);
  const editInfoRef = useRef<HTMLButtonElement>(null);
  const returnFocusToEditInfo = useRef(false);

  const closeEdit = useCallback(() => {
    setConfirmDiscard(false);
    setEditDirty(false);
    setEditing(false);
    returnFocusToEditInfo.current = true;
  }, []);
  /** Cancel / ✕ / Escape / backdrop while editing: confirm before discarding. */
  const requestCancelEdit = useCallback(() => {
    if (editDirty) setConfirmDiscard(true);
    else closeEdit();
  }, [editDirty, closeEdit]);

  // Back on the report: focus returns to Edit Info.
  useEffect(() => {
    if (!editing && returnFocusToEditInfo.current) {
      returnFocusToEditInfo.current = false;
      editInfoRef.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  function onEditSaved(result: PatientEditResult) {
    if (result.status === 'saved') {
      setDetail((d) => (d ? { ...d, patient: result.patient } : d));
      setNotice('Patient information updated.');
      onChanged?.(); // the list behind shows the new name at once
    } else {
      setNotice('Saved on this device. The change syncs when the connection returns.');
    }
    closeEdit();
  }

  // Latest state for the document-level key handler.
  const keys = useRef({ confirmUpload, confirmDiscard, editing, requestCancelEdit });
  keys.current = { confirmUpload, confirmDiscard, editing, requestCancelEdit };

  useEffect(() => setCurrentId(screeningId), [screeningId]);

  const loadDetail = useCallback(async (id: number) => get<Detail>(`/api/screenings/${id}`), []);

  // Report + patient for the selected session.
  useEffect(() => {
    let cancelled = false;
    setError(null);
    setGenerateError(null);
    setUploadError(null);
    setConfirmUpload(false);
    loadDetail(currentId)
      .then((d) => !cancelled && setDetail(d))
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Unable to load the screening report');
      });
    return () => {
      cancelled = true;
    };
  }, [currentId, loadDetail]);

  // Session history for the patient (once per patient).
  const patientUuid = detail?.patient?.id;
  useEffect(() => {
    if (!patientUuid) return;
    let cancelled = false;
    get<{ screenings: Screening[] }>(`/api/patients/${patientUuid}/screenings`)
      .then((res) => !cancelled && setHistory(res.screenings.filter((s) => s.status !== 'cancelled')))
      .catch(() => !cancelled && setHistory([]));
    return () => {
      cancelled = true;
    };
  }, [patientUuid, historyVersion]);

  // Escape steps back one layer: prompt → edit form → modal. Tab stays
  // inside the top layer. Focus starts on Close and returns to the button
  // that opened the modal.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      const k = keys.current;
      if (e.key === 'Escape') {
        if (k.confirmDiscard) setConfirmDiscard(false);
        else if (k.confirmUpload) setConfirmUpload(false);
        else if (k.editing) k.requestCancelEdit();
        else requestClose();
        return;
      }
      if (e.key !== 'Tab' || !rootRef.current) return;
      const layer = rootRef.current.querySelector<HTMLElement>('[role="alertdialog"]') ?? rootRef.current;
      const items = Array.from(layer.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => !el.closest('[data-inactive]'),
      );
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !layer.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('keydown', onKey);
      opener?.focus({ preventScroll: true });
    };
  }, [requestClose]);

  async function generate() {
    setGenerating(true);
    setGenerateError(null);
    try {
      await post(`/api/screenings/${currentId}/reports/${REPORT_TYPE}/generate`);
      setDetail(await loadDetail(currentId));
    } catch (err) {
      setGenerateError(err instanceof ApiError ? err.message : 'Report generation failed');
    } finally {
      setGenerating(false);
    }
  }

  /** Upload Result = release to the patient portal (audited server-side). */
  async function uploadResult() {
    setUploading(true);
    setUploadError(null);
    try {
      await post(`/api/screenings/${currentId}/release`);
      setConfirmUpload(false);
      setDetail(await loadDetail(currentId));
      setHistoryVersion((n) => n + 1);
      onChanged?.();
    } catch (err) {
      setUploadError(err instanceof ApiError ? err.message : 'Upload failed');
      setConfirmUpload(false);
      // Show the current state (e.g. a retake landed meanwhile) — never a release the server refused.
      void loadDetail(currentId).then(setDetail).catch(() => undefined);
    } finally {
      setUploading(false);
    }
  }

  const screening = detail && detail.screening.id === currentId ? detail.screening : null;
  const patient = screening ? detail!.patient : null;
  const report = screening ? detail!.reports.find((r) => r.report_type === REPORT_TYPE) ?? null : null;
  const released = screening?.status === 'released';
  // Only a finished, reviewed-pending screening with its report can be uploaded.
  // Same rule as the Screening Session: a report showing an AI result is
  // downloadable only after release (the server enforces it too).
  const holdDownload = !!screening && !released && detail!.aiResults.length > 0;
  const uploadBlocker = !canWrite
    ? 'Your role cannot upload results'
    : screening?.status !== 'pending_review'
      ? 'Available once the screening session is finished'
      : detail?.releaseEligibility && !detail.releaseEligibility.eligible
        ? detail.releaseEligibility.message
        : !report
          ? 'Generate the Screening Report first'
          : null;
  const finished = screening?.status === 'pending_review' || released;
  const pdfUrl = `/api/screenings/${currentId}/reports/${REPORT_TYPE}/pdf`;
  const remarks = screening?.remarks?.trim() ?? '';
  const sessions = history ?? [];

  // Rendered on <body>: above the shell, and scroll never chains into <main>.
  return createPortal(
    <div
      ref={rootRef}
      aria-modal="true"
      aria-labelledby={editing ? 'patient-edit-title' : 'patient-report-title'}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 overscroll-contain"
      id="patientReportModal"
      role="dialog"
      data-state={shown ? 'open' : 'closed'}
    >
      {/* Backdrop: a light navy tint from the app palette with a soft blur,
          so the page stays recognizable behind the modal. */}
      <div
        aria-hidden
        onMouseDown={editing ? requestCancelEdit : requestClose}
        className={`absolute inset-0 bg-[rgba(15,35,64,0.3)] backdrop-blur-[6px] transition-opacity motion-reduce:transition-none ${
          shown ? 'opacity-100 duration-200 ease-out' : 'opacity-0 duration-150 ease-in'
        }`}
      />
      {/* Report panel: kept mounted while editing (the PDF stays rendered). */}
      <div
        data-inactive={editing ? '' : undefined}
        className={`${PANEL_SURFACE} max-w-6xl ${editing ? 'hidden' : 'flex'} ${shown ? PANEL_IN : PANEL_OUT}`}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-white shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-full bg-pk-tint flex items-center justify-center text-pk-link shrink-0">
              <svg aria-hidden className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2.2" viewBox="0 0 24 24">
                <path d="M12 2L2 12l10 10 10-12L12 2z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </div>
            <div className="min-w-0">
              <h2 id="patient-report-title" className="text-sm font-bold text-slate-900 leading-tight flex items-center gap-2 flex-wrap">
                Patient Examination &amp; AI Screening Record
                {patient?.patient_code && (
                  <span className="text-[10px] font-mono font-semibold px-2.5 py-0.5 rounded-full bg-[#E3ECF8] text-[#123A6B]">
                    {patient.patient_code}
                  </span>
                )}
              </h2>
              <p className="text-[11px] text-slate-400 mt-1 leading-none">Peeksee Eye AI Cataract Screening Diagnostics</p>
            </div>
          </div>
          <button
            ref={closeRef}
            aria-label="Close modal"
            className="w-11 h-11 rounded-full text-pk-ink hover:bg-pk-fill flex items-center justify-center transition shrink-0"
            onClick={requestClose}
            type="button"
          >
            <svg aria-hidden className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
            </svg>
          </button>
        </div>

        {error ? (
          <div role="alert" className="flex-1 flex flex-col items-center justify-center gap-3 p-10 text-center">
            <p className="text-sm font-semibold text-slate-700">{error}</p>
            <button type="button" onClick={requestClose} className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg transition">
              Close
            </button>
          </div>
        ) : !screening || !patient ? (
          <div aria-busy="true" className="flex-1 flex items-center justify-center p-16 text-xs text-slate-400">
            Loading screening report…
          </div>
        ) : (
          <div className="flex-1 grid grid-cols-12 overflow-y-auto overscroll-contain lg:overflow-hidden bg-slate-50/50 min-h-0">
            {/* Left: patient, sessions, remarks */}
            <div className="col-span-12 lg:col-span-5 border-b lg:border-b-0 lg:border-r border-slate-200 bg-white flex flex-col lg:overflow-y-auto lg:overscroll-contain p-4 sm:p-6 space-y-5">
              <div className="flex items-center justify-between gap-3 pb-3.5 border-b border-slate-100">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="relative shrink-0">
                    <div className="w-12 h-12 rounded-full bg-[#DCE7F6] border border-[#D3E0F2] flex items-center justify-center text-base font-semibold text-pk-ink">
                      {initialsOf(patient.full_name)}
                    </div>
                    {patient.status !== 'archived' && (
                      <span className="absolute bottom-0 right-0 w-3 h-3 bg-emerald-500 rounded-full ring-2 ring-white" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <h3 className="text-sm font-bold text-slate-900 leading-tight truncate">{patient.full_name}</h3>
                      {patient.gender && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full font-semibold bg-slate-100 text-slate-600 border border-slate-200 leading-none shrink-0">
                          {patient.gender.toLowerCase() === 'male' ? '♂ ' : patient.gender.toLowerCase() === 'female' ? '♀ ' : ''}
                          {genderLabel(patient.gender)}
                        </span>
                      )}
                    </div>
                    <p className="text-xs font-mono text-slate-500 mt-1 leading-none">
                      ID: {patient.patient_code ?? '—'} • {genderLabel(patient.status)} Patient
                    </p>
                  </div>
                </div>
                {released ? (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 leading-none shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    Screened
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 leading-none shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                    Pending Review
                  </span>
                )}
              </div>

              <div>
                {notice && (
                  <p role="status" className="mb-2.5 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                    {notice}
                  </p>
                )}
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Patient Information</h4>
                  {canWrite && (
                    <button
                      ref={editInfoRef}
                      type="button"
                      onClick={() => {
                        setNotice(null);
                        setEditDirty(false);
                        setEditing(true);
                      }}
                      className="text-xs text-pk-link font-medium hover:underline"
                    >
                      Edit Info
                    </button>
                  )}
                </div>
                <div className="bg-slate-50/80 rounded-xl p-3 border border-slate-200/80 grid grid-cols-2 gap-x-3 gap-y-2.5 text-xs">
                  <Field label="Full Name">{patient.full_name}</Field>
                  <Field label="Date of Birth">{patient.dob ? dobLabel(patient.dob) : '—'}</Field>
                  <Field label="Gender">{genderLabel(patient.gender) || '—'}</Field>
                  <Field label="Contact Number">{patient.phone || '—'}</Field>
                  <Field label="Address" wide>
                    {patient.address || '—'}
                  </Field>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-1.5">
                    <svg aria-hidden className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                    </svg>
                    <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-700">Session History</h4>
                  </div>
                  <span className="text-[11px] text-slate-400 font-medium">
                    {history ? `${sessions.length} Session${sessions.length === 1 ? '' : 's'} Recorded` : 'Loading…'}
                  </span>
                </div>
                <div className="space-y-2">
                  {sessions.map((s) => {
                    const current = s.id === currentId;
                    return (
                      <div
                        key={s.id}
                        aria-current={current ? 'true' : undefined}
                        className={`p-2.5 rounded-xl bg-white border shadow-xs flex items-center justify-between gap-2 hover:border-slate-300 transition duration-200 ${
                          current ? 'border-pk-link' : 'border-slate-200 opacity-[0.85]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] font-mono font-bold text-slate-700">{patient.patient_code ?? '—'}</span>
                            <span className="text-xs font-semibold text-slate-800 truncate">{patient.full_name}</span>
                          </div>
                          <div className="text-[10px] text-slate-400 mt-1 flex items-center gap-1.5">
                            <span>{sessionDate(s)}</span>
                            <span>•</span>
                            <span>{sessionWindow(s)}</span>
                          </div>
                        </div>
                        {current ? (
                          <span className="text-[10px] font-semibold px-1.5 py-0.5 leading-none shrink-0 text-slate-400">Viewing</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setCurrentId(s.id)}
                            className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md hover:bg-pk-fill transition leading-none shrink-0"
                            style={{ color: BRAND }}
                          >
                            View Details →
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-1.5">
                    <svg aria-hidden className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="1.8"
                      />
                    </svg>
                    <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-700">Remarks &amp; Clinical Notes</h4>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 mb-2 flex-wrap">
                  {released ? <Tag tone="emerald">Completed</Tag> : <Tag tone="amber">Pending Review</Tag>}
                  {screening.classification === 'referral' && <Tag tone="rose">Referral Needed</Tag>}
                  {screening.classification === 'inconclusive' && <Tag tone="amber">Inconclusive</Tag>}
                  {screening.classification === 'normal' && <Tag tone="sky">Normal</Tag>}
                </div>
                <div className="border border-slate-200 rounded-xl bg-white overflow-hidden shadow-inner">
                  <textarea
                    readOnly
                    aria-label="Remarks"
                    value={remarks}
                    className="w-full text-xs p-3 text-slate-800 placeholder-slate-400 border-none outline-none focus:ring-0 resize-none h-20 block"
                    placeholder="No remarks recorded for this screening."
                  />
                  <div className="px-3 py-2 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-2">
                    <span className="text-[10px] text-slate-400">Recorded during the screening review</span>
                    {!released && canWrite && (
                      <Link
                        to={`/screenings/${screening.id}`}
                        className="inline-flex items-center min-h-[36px] px-4 text-sm font-medium text-white rounded-full transition"
                        style={{ backgroundColor: BRAND }}
                      >
                        Process Review
                      </Link>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Right: Screening Report PDF */}
            <div className="col-span-12 lg:col-span-7 bg-pk-bg flex flex-col lg:overflow-hidden min-h-0">
              <div className="px-4 sm:px-5 py-3 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-x-3 gap-y-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <svg aria-hidden className="w-4 h-4 text-red-500 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                    <path
                      clipRule="evenodd"
                      d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h6a1 1 0 100-2H7z"
                      fillRule="evenodd"
                    />
                  </svg>
                  <span className="text-xs font-mono font-medium text-slate-700 truncate">
                    {report ? fileNameOf(report) : 'Screening Report'}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                  {!released && canWrite && (
                    <Link
                      to={`/screenings/${screening.id}`}
                      className="inline-flex items-center gap-1.5 min-h-[40px] px-4 text-sm font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-full hover:bg-amber-100 transition"
                    >
                      Process Review →
                    </Link>
                  )}
                  {report &&
                    (holdDownload ? (
                      <button
                        type="button"
                        disabled
                        title="Available after the result is uploaded to the patient"
                        className="inline-flex items-center gap-1.5 min-h-[40px] px-4 text-sm font-semibold text-slate-700 bg-white border border-slate-200 rounded-full opacity-50 cursor-not-allowed"
                      >
                        {DOWNLOAD_ICON}
                        <span>Download</span>
                      </button>
                    ) : (
                      <a
                        href={`${pdfUrl}?download=1`}
                        download
                        className="inline-flex items-center gap-1.5 min-h-[40px] px-4 text-sm font-semibold text-slate-700 bg-white border border-slate-200 rounded-full hover:bg-slate-50 hover:border-slate-300 transition"
                      >
                        {DOWNLOAD_ICON}
                        <span>Download</span>
                      </a>
                    ))}
                  {released ? (
                    <button
                      type="button"
                      disabled
                      title="This result has been released to the patient"
                      className="inline-flex items-center gap-1.5 min-h-[40px] px-4 text-sm font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full cursor-default"
                    >
                      {CHECK_ICON}
                      <span>Result Uploaded</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={uploadBlocker !== null || uploading}
                      title={uploadBlocker ?? 'Release this result to the patient portal'}
                      onClick={() => setConfirmUpload(true)}
                      className="inline-flex items-center gap-1.5 min-h-[40px] px-4 text-sm font-semibold text-pk-ink rounded-full bg-gradient-to-r from-pk-accent-from to-pk-accent shadow-pk-cta hover:brightness-[.97] transition disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none"
                    >
                      {UPLOAD_ICON}
                      <span>Upload Result</span>
                    </button>
                  )}
                </div>
              </div>
              {!released && screening?.status === 'pending_review' && detail?.releaseEligibility?.eligible === false && (
                <p role="note" className="mx-4 sm:mx-5 mt-3 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                  {detail.releaseEligibility.message}
                </p>
              )}
              {uploadError && (
                <p role="alert" className="mx-4 sm:mx-5 mt-3 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
                  {uploadError}
                </p>
              )}
              <div className="flex-1 lg:overflow-y-auto lg:overscroll-contain p-4 sm:p-5">
                <div className="max-w-2xl mx-auto">
                  {report ? (
                    <Suspense fallback={<p className="py-16 text-center text-xs text-slate-400">Loading report preview…</p>}>
                      <ReportPdfPreview key={`${report.id}:${report.version}`} url={pdfUrl} />
                    </Suspense>
                  ) : (
                    <div className="bg-white rounded-[20px] border border-pk-border p-8 text-center space-y-3">
                      <p className="text-sm font-semibold text-slate-700">The Screening Report has not been generated yet.</p>
                      <p className="text-xs text-slate-500">
                        {finished
                          ? 'Generate it to preview the report here.'
                          : 'It becomes available once the screening session is finished.'}
                      </p>
                      {generateError && (
                        <p role="alert" className="text-xs font-medium text-rose-700">
                          {generateError}
                        </p>
                      )}
                      {finished && canWrite && (
                        <button
                          type="button"
                          onClick={() => void generate()}
                          disabled={generating}
                          className="min-h-[44px] px-[18px] text-sm font-medium text-white rounded-full hover:opacity-95 transition disabled:opacity-50"
                          style={{ backgroundColor: BRAND }}
                        >
                          {generating ? 'Generating…' : 'Generate Report'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {editing && patient && (
        <PatientEditPanel
          patient={patient}
          titleId="patient-edit-title"
          className={`${PANEL_SURFACE} flex max-w-xl ${shown && editEntered ? PANEL_IN : PANEL_OUT}`}
          onSaved={onEditSaved}
          onCancel={requestCancelEdit}
          onDirtyChange={setEditDirty}
        />
      )}

      {confirmUpload && (
        <ConfirmDialog
          title="Upload this result?"
          cancelLabel="Keep in review"
          confirmLabel={uploading ? 'Uploading…' : 'Upload Result'}
          busy={uploading}
          onCancel={() => setConfirmUpload(false)}
          onConfirm={() => void uploadResult()}
        >
          Confirm you have reviewed the results. Once uploaded, {patient?.full_name ?? 'the patient'} can see the results
          and Screening Report in the Patient Portal, and downloading becomes available. This is recorded in the audit log.
        </ConfirmDialog>
      )}

      {confirmDiscard && (
        <ConfirmDialog
          title="Discard changes?"
          cancelLabel="Keep editing"
          confirmLabel="Discard"
          tone="danger"
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={closeEdit}
        >
          Your changes to {patient?.full_name ?? 'this patient'}&apos;s information have not been saved.
        </ConfirmDialog>
      )}
    </div>,
    document.body,
  );
}

/** A confirmation prompt layered over the modal (Upload Result, Discard changes). */
function ConfirmDialog({
  title,
  children,
  cancelLabel,
  confirmLabel,
  tone = 'brand',
  busy = false,
  onCancel,
  onConfirm,
}: {
  title: string;
  children: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  tone?: 'brand' | 'danger';
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const entered = useEntered();
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Focus the safe choice first; give focus back when the prompt closes.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-body"
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
    >
      <div
        aria-hidden
        onMouseDown={onCancel}
        className={`absolute inset-0 bg-[rgba(15,35,64,0.18)] transition-opacity duration-200 ease-out motion-reduce:transition-none ${
          entered ? 'opacity-100' : 'opacity-0'
        }`}
      />
      <div
        className={`relative max-w-sm w-full bg-white rounded-[28px] border border-pk-border shadow-pk-modal p-7 space-y-4 transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none ${
          entered ? 'opacity-100 scale-100' : 'opacity-0 scale-[0.97]'
        }`}
      >
        <h3 id="confirm-dialog-title" className="text-base font-bold text-slate-900">
          {title}
        </h3>
        <p id="confirm-dialog-body" className="text-xs text-slate-600 leading-relaxed">
          {children}
        </p>
        <div className="flex items-center gap-2.5">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="min-h-[44px] px-[18px] rounded-full border border-pk-border-active bg-white text-sm font-medium text-pk-ink hover:bg-pk-fill transition"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`flex-1 min-h-[44px] px-[18px] rounded-full text-sm font-medium text-white transition hover:opacity-95 disabled:opacity-60 ${
              tone === 'danger' ? 'bg-[#B42318] hover:bg-[#912018]' : ''
            }`}
            style={tone === 'brand' ? { backgroundColor: BRAND } : undefined}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

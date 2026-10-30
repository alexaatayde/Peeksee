import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { ApiError, get, post } from '../lib/api';
import type { PrintQueueResponse, ReportInfo, ScreeningDetail, TimingsInfo } from '../lib/types';
import { eyeName } from '../lib/eyes';
import { useMeta } from '../stores/meta';
import { EyeResultCard, fmtMs } from './ScreeningSession';

const REPORT_META: Record<ReportInfo['report_type'], { title: string; subtitle: string }> = {
  provider_chart: {
    title: 'Provider Medical Chart',
    subtitle: 'Preliminary Cataract Screening Report — full findings, images, and physician signature block.',
  },
  patient_sheet: {
    title: 'Patient Information Sheet',
    subtitle: 'Plain-language result summary with the live-follow-up pairing QR code.',
  },
};

const CLASS_ORDER = { normal: 0, inconclusive: 1, referral: 2 } as const;

/**
 * Results page (Increment 3): per-eye AI results, referral recommendation,
 * the screening-versus-diagnosis disclaimer, per-stage timings vs the 150 s
 * target, and the reports section (preview / download / regenerate / print
 * with queue status). Reached when the wizard finishes — and revisitable
 * from the patient profile.
 */
export function ScreeningResult({ detail }: { detail: ScreeningDetail }) {
  const { screening, patient } = detail;
  const modes = useMeta((s) => s.modes);
  const mockHardware = modes?.hardware === 'mock';

  const [timings, setTimings] = useState<TimingsInfo | null>(null);
  const [reports, setReports] = useState<ReportInfo[]>(detail.reports);
  const [queue, setQueue] = useState<PrintQueueResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const loadTimings = useCallback(async () => {
    try {
      setTimings(await get<TimingsInfo>(`/api/screenings/${screening.id}/timings`));
    } catch {
      setTimings(null);
    }
  }, [screening.id]);

  const loadReports = useCallback(async () => {
    try {
      const res = await get<{ reports: ReportInfo[] }>(`/api/screenings/${screening.id}/reports`);
      setReports(res.reports);
    } catch {
      /* keep the last known list */
    }
  }, [screening.id]);

  const loadQueue = useCallback(async () => {
    try {
      setQueue(await get<PrintQueueResponse>('/api/print/queue'));
    } catch {
      setQueue(null);
    }
  }, []);

  useEffect(() => {
    void loadTimings();
    void loadReports();
    void loadQueue();
  }, [loadTimings, loadReports, loadQueue]);

  async function generate(type: ReportInfo['report_type'], regenerate = false) {
    setBusy(`${type}:generate`);
    setActionError(null);
    try {
      await post(`/api/screenings/${screening.id}/reports/${type}/${regenerate ? 'regenerate' : 'generate'}`);
      await loadReports();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Report generation failed');
    } finally {
      setBusy(null);
    }
  }

  async function print(type: ReportInfo['report_type']) {
    setBusy(`${type}:print`);
    setActionError(null);
    try {
      const res = await post<{ printJob: { id: number; status: string; jobRef: string } }>(
        `/api/screenings/${screening.id}/reports/${type}/print`,
      );
      void res;
      await loadQueue();
      await loadReports();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Print failed');
      await loadQueue();
      await loadReports();
    } finally {
      setBusy(null);
    }
  }

  // Printing or downloading a report that shows the AI result waits for
  // release (the server enforces this too). Preview stays available for review.
  const holdDistribution = screening.status !== 'released' && detail.aiResults.length > 0;
  const holdTitle = 'Available after the results are released';

  const eyes = (['od', 'os'] as const).filter((eye) => detail.aiResults.some((r) => r.eye === eye));
  const worst = eyes.length
    ? eyes
        .map((eye) => detail.aiResults.filter((r) => r.eye === eye).sort((a, b) => b.id - a.id)[0])
        .reduce((acc, r) => (CLASS_ORDER[r.classification] > CLASS_ORDER[acc.classification] ? r : acc))
    : null;

  const totalMs = timings?.totalMs ?? (screening.completed_at && screening.started_at
    ? new Date(screening.completed_at + 'Z').getTime() - new Date(screening.started_at + 'Z').getTime()
    : null);
  // Live-timer measure: first capture → session end (the wizard timer).
  const captureMs =
    detail.firstCaptureAt && screening.completed_at
      ? Math.max(0, new Date(screening.completed_at + 'Z').getTime() - new Date(detail.firstCaptureAt).getTime())
      : null;
  const stageRows: [string, number | undefined][] = [
    ['Patient ID entry', (timings?.timings ?? {}).patient_id_entry],
    ['Capture OD', (timings?.timings ?? {}).capture_od],
    ['Capture OS', (timings?.timings ?? {}).capture_os],
    ['Preprocessing OD', (timings?.timings ?? {}).preprocessing_od],
    ['Preprocessing OS', (timings?.timings ?? {}).preprocessing_os],
    ['Inference OD', (timings?.timings ?? {}).inference_od],
    ['Inference OS', (timings?.timings ?? {}).inference_os],
  ];

  return (
    <div className="mx-auto space-y-4 w-full max-w-7xl">
      {/* Header */}
      <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-full border border-slate-200 bg-sky-50 flex items-center justify-center font-bold text-sky-800 text-sm ring-2 ring-white shadow-inner">
            {patient.full_name
              .split(/\s+/)
              .slice(0, 2)
              .map((s) => s[0]?.toUpperCase() ?? '')
              .join('')}
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900 leading-tight">Screening Result — {patient.full_name}</h2>
            <p className="text-xs font-medium text-slate-500 mt-0.5">
              <span className="font-mono font-semibold text-slate-700">{patient.patient_code}</span> ·{' '}
              <span className="font-mono text-slate-600">{screening.screening_code}</span> ·{' '}
              <span className="uppercase">{screening.laterality}</span> ·{' '}
              {screening.started_at && (
                <span className="tabular-nums">
                  {new Date(screening.started_at + 'Z').toLocaleString(undefined, {
                    month: 'numeric',
                    day: 'numeric',
                    year: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  })}
                </span>
              )}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <StatusBadge status={screening.status} />
          <Link
            to={`/patients/${patient.id}`}
            className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs touch-target inline-flex items-center"
          >
            Back to patient
          </Link>
        </div>
      </div>

      {actionError && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {actionError}
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Per-eye results */}
        <div className="lg:col-span-8 space-y-4">
          {eyes.length === 0 && (
            <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-8 text-center text-xs text-slate-500">
              No AI results recorded for this screening.
            </div>
          )}
          {eyes.map((eye) => (
            <div key={eye} className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6">
              <EyeResultCard detail={detail} eye={eye} />
            </div>
          ))}

          {/* Overall recommendation */}
          {worst && (
            <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Overall screening recommendation</h3>
              <p className="text-xs text-slate-700 leading-relaxed">
                {worst.classification === 'referral' &&
                  'At least one eye requires follow-up. Referral recommended: please schedule a comprehensive eye examination with an ophthalmologist within two weeks.'}
                {worst.classification === 'inconclusive' &&
                  'The screening could not produce a reliable automated assessment. A repeat screening is recommended.'}
                {worst.classification === 'normal' &&
                  'No abnormalities were detected by the automated screening. No referral recommended at this time; routine follow-up per the clinic schedule.'}
              </p>
              <p className="text-[11px] text-slate-500 italic leading-relaxed">
                PeekSee provides a preliminary AI-assisted screening result only — it is <strong>not a diagnosis</strong>.
                The result must be reviewed and confirmed by a qualified ophthalmologist before any clinical decision is made.
              </p>
            </div>
          )}
        </div>

        {/* Timings */}
        <div className="lg:col-span-4 space-y-4">
          <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-3">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-800 tracking-tight">Workflow timing</h3>
              <span
                title="Total workflow, from Patient ID entry, vs the 150 s target"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold border leading-none tabular-nums ${
                  totalMs != null && totalMs > 150_000
                    ? 'bg-amber-50 text-amber-800 border-amber-300'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                }`}
              >
                {totalMs != null ? fmtMs(totalMs) : '—'} / 02:30
              </span>
            </div>
            <div className="space-y-1.5 text-xs">
              {stageRows.map(([label, ms]) => (
                <div key={label} className="flex justify-between gap-4">
                  <span className="text-slate-500">{label}</span>
                  <span className="font-semibold text-slate-800 tabular-nums font-mono text-[11px]">
                    {ms != null ? `${Math.round(ms)} ms` : '—'}
                  </span>
                </div>
              ))}
              <div className="flex justify-between gap-4 pt-2 border-t border-slate-100">
                <span className="text-slate-600">
                  <span className="font-semibold block">Total workflow</span>
                  <span className="text-[10px] text-slate-500">From Patient ID entry</span>
                </span>
                <span className="font-bold text-slate-900 tabular-nums font-mono text-[11px]">
                  {totalMs != null ? fmtMs(totalMs) : '—'}
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-slate-600">
                  <span className="font-semibold block">Capture time</span>
                  <span className="text-[10px] text-slate-500">From first capture (live timer)</span>
                </span>
                <span className="font-bold text-slate-900 tabular-nums font-mono text-[11px]">
                  {captureMs != null ? fmtMs(captureMs) : '—'}
                </span>
              </div>
              {mockHardware && (
                <p className="text-[10px] text-slate-400 leading-relaxed pt-1">
                  Measured in mock mode — real-hardware numbers are unmeasured until the Pi is available.
                </p>
              )}
            </div>
          </div>

          {/* Printer queue */}
          <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-5 space-y-3">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-sm font-semibold text-slate-800 tracking-tight">Printer</h3>
              <span
                role="status"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border leading-none ${
                  queue?.printer.available
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-rose-50 text-rose-700 border-rose-200'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${queue?.printer.available ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                {queue ? (queue.printer.available ? `Ready · ${queue.printer.mode}` : 'Unavailable') : 'Checking…'}
              </span>
            </div>
            {queue?.printer.details && (
              <p className="text-[11px] text-slate-500 leading-relaxed">{queue.printer.details}</p>
            )}
            {queue && queue.jobs.length === 0 && (
              <p className="text-[11px] text-slate-400">No print jobs yet in this session.</p>
            )}
            <ul className="space-y-1.5">
              {queue?.jobs.map((job) => (
                <li key={job.id} className="flex items-center justify-between gap-3 text-[11px] py-1.5 border-b border-slate-100 last:border-0">
                  <span className="font-mono text-slate-700 truncate">{job.reference}</span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold leading-none border ${
                      job.status === 'printed'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : job.status === 'failed'
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : 'bg-amber-50 text-amber-800 border-amber-200'
                    }`}
                  >
                    {job.status}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {/* Reports */}
      <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6 space-y-5">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Reports</h3>
          <p className="text-xs text-slate-500 mt-1">
            Both documents carry the patient ID and report reference number. Preview opens the PDF in a new tab;
            regenerate re-renders from the latest data (new version).
          </p>
          {holdDistribution && (
            <p className="text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mt-2">
              Results are awaiting review. Printing and downloading are available after they are released; Preview
              stays available for the review.
            </p>
          )}
        </div>
        <div className="grid md:grid-cols-2 gap-4">
          {(['provider_chart', 'patient_sheet'] as const).map((type) => {
            const report = reports.find((r) => r.report_type === type);
            const meta = REPORT_META[type];
            const isBusy = busy?.startsWith(`${type}:`);
            return (
              <div key={type} data-testid={`report-card-${type}`} className="rounded-xl border border-slate-200/80 p-4 space-y-3 flex flex-col">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h4 className="text-xs font-bold text-slate-900">{meta.title}</h4>
                    <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">{meta.subtitle}</p>
                  </div>
                  <svg className="w-5 h-5 text-rose-500 shrink-0" fill="currentColor" viewBox="0 0 20 20" aria-hidden>
                    <path clipRule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h6a1 1 0 100-2H7z" fillRule="evenodd" />
                  </svg>
                </div>
                <div className="text-[11px] text-slate-500 space-y-0.5">
                  {report ? (
                    <>
                      <p>
                        <span className="font-mono font-semibold text-slate-700">{report.reference}</span> · Version{' '}
                        {report.version}
                      </p>
                      <p>Generated {new Date(report.generated_at + 'Z').toLocaleString()}</p>
                      {report.lastPrint && (
                        <p>
                          Last print:{' '}
                          <span className={`font-semibold ${report.lastPrint.status === 'failed' ? 'text-rose-600' : 'text-slate-700'}`}>
                            {report.lastPrint.status}
                          </span>
                          {report.lastPrint.status === 'failed' && ' — see printer status'}
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="italic">Not generated yet.</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-2 mt-auto border-t border-slate-100">
                  {report ? (
                    <>
                      <a
                        href={`/api/screenings/${screening.id}/reports/${type}/pdf`}
                        target="_blank"
                        rel="noreferrer"
                        className="px-3 py-1.5 rounded-full border border-slate-200 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 transition leading-none"
                      >
                        Preview
                      </a>
                      {holdDistribution ? (
                        <span
                          aria-disabled="true"
                          title={holdTitle}
                          className="px-3 py-1.5 rounded-full border border-slate-200 text-slate-400 text-[11px] font-semibold leading-none cursor-not-allowed"
                        >
                          Download
                        </span>
                      ) : (
                        <a
                          href={`/api/screenings/${screening.id}/reports/${type}/pdf?download=1`}
                          className="px-3 py-1.5 rounded-full border border-sky-300 text-sky-700 hover:bg-sky-50 text-[11px] font-semibold transition leading-none"
                        >
                          Download
                        </a>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void generate(type, true)}
                        className="px-3 py-1.5 rounded-full border border-slate-200 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 transition leading-none disabled:opacity-60"
                      >
                        {busy === `${type}:generate` ? 'Regenerating…' : 'Regenerate'}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || holdDistribution}
                        title={holdDistribution ? holdTitle : undefined}
                        onClick={() => void print(type)}
                        className="px-3 py-1.5 rounded-full text-[11px] font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition leading-none shadow-sm disabled:opacity-60"
                      >
                        {busy === `${type}:print` ? 'Printing…' : 'Print'}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void generate(type)}
                      className="px-4 py-1.5 rounded-full text-[11px] font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition leading-none shadow-sm disabled:opacity-60"
                    >
                      {busy === `${type}:generate` ? 'Generating…' : 'Generate PDF'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Stitch-style document preview of the medical chart */}
      {reports.some((r) => r.report_type === 'provider_chart') && (
        <div className="bg-white rounded-2xl shadow-soft-card border border-slate-200/80 p-6">
          <div className="flex flex-col items-center justify-center border-b border-slate-300 pb-3 text-center mb-4">
            <div className="inline-flex items-center gap-2 px-5 py-1.5 rounded-lg text-white font-bold tracking-wider text-sm shadow-sm bg-[#185699]">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24">
                <circle cx="12" cy="12" r="3" />
                <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" />
              </svg>
              <span className="tracking-widest text-sm font-extrabold">PEEKSEE</span>
            </div>
            <h2 className="text-xs font-semibold text-slate-600 mt-2 tracking-wide uppercase">
              AI-Assisted Preliminary Cataract Screening System
            </h2>
            <h1 className="text-sm font-bold text-slate-900 uppercase tracking-tight mt-0.5">
              Preliminary Cataract Screening Report
            </h1>
          </div>
          <div className="max-w-2xl mx-auto grid grid-cols-2 divide-x divide-slate-300 border border-slate-300 rounded-lg overflow-hidden text-[11px]">
            {(['od', 'os'] as const).map((eye) => {
              const result = detail.aiResults.filter((r) => r.eye === eye).sort((a, b) => b.id - a.id)[0];
              const badge =
                result?.classification === 'referral'
                  ? 'bg-rose-100 text-rose-700 border-rose-300'
                  : result?.classification === 'inconclusive'
                    ? 'bg-amber-50 text-amber-800 border-amber-300'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200';
              return (
                <div key={eye} className="flex flex-col">
                  <div className="bg-slate-100/80 border-b border-slate-300 py-1.5 px-3 font-bold text-slate-800 uppercase tracking-wider text-center">
                    {eyeName(eye)}
                  </div>
                  <div className="p-3 space-y-2">
                    {result ? (
                      <>
                        <div className="flex items-center justify-between">
                          <span className="text-slate-600 font-medium">AI Screening Classification:</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border leading-none ${badge}`}>
                            {result.classification === 'referral'
                              ? 'Referral Needed'
                              : result.classification === 'inconclusive'
                                ? 'Inconclusive'
                                : 'Normal'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between">
                          <span className="text-slate-600 font-medium">Confidence Score:</span>
                          <span className="font-bold text-slate-800">{Math.round(result.confidence * 100)}%</span>
                        </div>
                        <p className="text-slate-500 leading-relaxed">
                          {result.classification === 'referral' && 'Reduced fundus visibility suggestive of possible ocular media opacity.'}
                          {result.classification === 'inconclusive' && 'Image quality insufficient for a reliable automated assessment.'}
                          {result.classification === 'normal' && 'The fundus demonstrates no apparent abnormality.'}
                        </p>
                      </>
                    ) : (
                      <p className="text-slate-400 italic">Not screened in this session.</p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="max-w-2xl mx-auto text-[10px] text-slate-400 mt-3 italic leading-relaxed">
            In-document preview — the downloaded PDF is the official record and includes the physician signature block,
            findings sections I–V, and the screening-versus-diagnosis disclaimer.
          </p>
        </div>
      )}
    </div>
  );
}

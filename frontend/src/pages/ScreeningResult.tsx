import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { ApiError, get, post } from '../lib/api';
import type { ScreeningDetail, ReportInfo, TimingsInfo } from '../lib/types';
import { eyeName } from '../lib/eyes';
import { currentResultFor, mostSevereCurrent } from '../lib/aiResults';
import { useMeta } from '../stores/meta';
import { useAuth } from '../stores/auth';
import { IcCheckCircle, IcClock, IcDownload, IcEye, IcFile } from '../components/admin/icons';
import { Modal, Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState } from '../components/hw/ui';
import { appointmentsReturnPath, patientRecordReturn } from '../lib/appointmentScreening';
import { clinicWallClock, useClinicTimeZone } from '../lib/clinicTime';
import { EyeResultCard, fmtMs } from './ScreeningSession';

/** The one report shown in the Screening Session (stored as `provider_chart`). */
const REPORT_TYPE: ReportInfo['report_type'] = 'provider_chart';

/** Strips developer config tokens such as "(INFERENCE_MODE=mock)" from labels. */
function plainLabel(text: string): string {
  return text.replace(/\s*\([A-Z_]+=[^)]*\)/g, '');
}

/**
 * Results page: per-eye AI results, referral recommendation, the
 * screening-versus-diagnosis disclaimer, per-stage timings vs the 150 s
 * target, and the Screening Report (preview / download / regenerate).
 * Printing and the patient information sheet stay available server-side
 * but are not offered here. Reached when the wizard finishes — and
 * revisitable from the patient profile.
 */
export function ScreeningResult({ detail, onChanged }: { detail: ScreeningDetail; onChanged?: () => Promise<void> | void }) {
  const { screening, patient, appointment } = detail;
  const role = useAuth((s) => s.user?.role);
  const location = useLocation();
  const tz = useClinicTimeZone();
  const canRelease = role === 'superadmin' || role === 'admin' || role === 'healthworker';
  const [confirmRelease, setConfirmRelease] = useState(false);
  const modes = useMeta((s) => s.modes);
  const mockHardware = modes?.hardware === 'mock';
  // Workflow target from System Settings (150 or 180 s).
  const budgetSeconds = useMeta((s) => s.screening?.timerSeconds ?? 150);
  const budgetMs = budgetSeconds * 1000;

  const [timings, setTimings] = useState<TimingsInfo | null>(null);
  const [reports, setReports] = useState<ReportInfo[]>(detail.reports);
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

  useEffect(() => {
    void loadTimings();
    void loadReports();
  }, [loadTimings, loadReports]);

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

  /** Explicit staff release: only then can the patient see the results. */
  async function release() {
    setBusy('release');
    setActionError(null);
    try {
      await post(`/api/screenings/${screening.id}/release`);
      setConfirmRelease(false);
      await onChanged?.();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Release failed');
      setConfirmRelease(false);
      // Refresh so the page shows the server's current state and release reason.
      void onChanged?.();
    } finally {
      setBusy(null);
    }
  }

  // Downloading a report that shows the AI result waits for
  // release (the server enforces this too). Preview stays available for review.
  const holdDistribution = screening.status !== 'released' && detail.aiResults.length > 0;
  // The server's release check (no current AI result for a screened eye → no release).
  const releaseBlock =
    screening.status === 'pending_review' && detail.releaseEligibility && !detail.releaseEligibility.eligible
      ? detail.releaseEligibility.message
      : null;
  const holdTitle = 'Available after the results are released';

  // Current result per eye only (lib/aiResults.ts) — the same pick as the report and the patient portal.
  const eyes = (['od', 'os'] as const).filter((eye) => currentResultFor(detail.aiResults, eye) !== null);
  const worst = mostSevereCurrent(detail.aiResults);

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

  const report = reports.find((r) => r.report_type === REPORT_TYPE);
  const reportBusy = busy?.startsWith(`${REPORT_TYPE}:`);
  const budgetLabel = fmtMs(budgetMs);

  return (
    <div className="hw-page">
      {/* Header */}
      <div className="top">
        <div className="cell2" style={{ minWidth: 0, gap: 16 }}>
          <Avatar name={patient.full_name} size="md" />
          <div style={{ minWidth: 0 }}>
            <h1 className="h1" style={{ fontSize: 26 }}>
              Screening Result — {patient.full_name}
            </h1>
            <p className="sub" style={{ marginTop: 4 }}>
              <span className="mono" style={{ color: '#0B2545' }}>{patient.patient_code}</span> ·{' '}
              <span className="mono">{screening.screening_code}</span> ·{' '}
              <span style={{ textTransform: 'uppercase' }}>{screening.laterality}</span>
              {screening.started_at && (
                <>
                  {' · '}
                  <span className="tabular-nums">
                    {new Date(screening.started_at + 'Z').toLocaleString(undefined, {
                      month: 'numeric',
                      day: 'numeric',
                      year: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </span>
                </>
              )}
              {appointment && (
                <>
                  {' · '}
                  Appointment{' '}
                  <span className="tabular-nums">
                    {clinicWallClock(appointment.scheduledAt, tz).toLocaleString('en-US', {
                      month: 'numeric',
                      day: 'numeric',
                      year: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </span>
                </>
              )}
            </p>
          </div>
        </div>
        <div className="acts-row">
          <StatusBadge status={screening.status} />
          {appointment && (
            <Link to={appointmentsReturnPath(location.state, appointment.scheduledAt, tz)} className="btn2">
              Back to appointments
            </Link>
          )}
          <Link to={`/patients/${patient.id}`} state={patientRecordReturn(location.state, patient.id)?.state ?? undefined} className="btn2">
            Back to patient
          </Link>
        </div>
      </div>

      {actionError && <Note role="alert">{actionError}</Note>}

      {/* Release call-out: the one decision on this page while results wait for review */}
      {(holdDistribution || releaseBlock) && (
        <div className="note" style={{ alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between' }}>
          <span>
            {releaseBlock ??
              'Results are awaiting review. Downloading is available after they are released; Preview stays available for the review.'}
          </span>
          {canRelease && screening.status === 'pending_review' && (
            <button
              type="button"
              disabled={busy !== null || releaseBlock !== null}
              title={releaseBlock ?? undefined}
              onClick={() => setConfirmRelease(true)}
              className="btn"
            >
              Review complete — release results
            </button>
          )}
        </div>
      )}

      <div className="hw-grid">
        {/* Per-eye results */}
        <div className="stack">
          {eyes.length === 0 && (
            <Panel>
              <EmptyState title="No AI results recorded for this screening." />
            </Panel>
          )}
          {eyes.map((eye) => (
            <Panel key={eye}>
              <EyeResultCard detail={detail} eye={eye} />
            </Panel>
          ))}

          {/* Overall recommendation */}
          {worst && (
            <Panel labelledBy="overall-h">
              <PanelHeader id="overall-h" icon={<IcCheckCircle />} orange title="Overall screening recommendation" />
              {detail.aiResults.some((r) => r.current && r.provider === 'mock') && (
                <div role="note" className="note" style={{ marginBottom: 14 }}>
                  Based on simulated results — not a real screening outcome.
                </div>
              )}
              <p style={{ margin: 0, lineHeight: 1.55 }}>
                {worst.classification === 'referral' &&
                  'At least one eye requires follow-up. Referral recommended: please schedule a comprehensive eye examination with an ophthalmologist within two weeks.'}
                {worst.classification === 'inconclusive' &&
                  'The screening could not produce a reliable automated assessment. A repeat screening is recommended.'}
                {worst.classification === 'normal' &&
                  'No abnormalities were detected by the automated screening. No referral recommended at this time; routine follow-up per the clinic schedule.'}
              </p>
              <p className="t2" style={{ fontStyle: 'italic', margin: '12px 0 0' }}>
                PeekSee provides a preliminary AI-assisted screening result only — it is <strong>not a diagnosis</strong>.
                The result must be reviewed and confirmed by a qualified ophthalmologist before any clinical decision is made.
              </p>
            </Panel>
          )}
        </div>

        <div className="stack">
          {/* Screening Report */}
          <Panel labelledBy="report-h">
            <div data-testid={`report-card-${REPORT_TYPE}`}>
              <PanelHeader id="report-h" icon={<IcFile />} orange title="Screening Report" />
              <p className="ps">
                Preliminary Cataract Screening Report — full findings, images, and physician signature block. Preview opens the
                PDF in a new tab; Regenerate creates a new version from the latest data.
              </p>
              {(detail.nonClinical?.length ?? 0) > 0 && (
                <div role="note" className="note" style={{ marginBottom: 14 }}>
                  Not a clinical screening: {detail.nonClinical!.map(plainLabel).join('; ')}. The report carries the same label.
                </div>
              )}
              <div className="kv" style={{ paddingTop: 0 }}>
                <span>Reference</span>
                <span className="mono">{report ? report.reference : '—'}</span>
              </div>
              <div className="kv">
                <span>Version</span>
                <span>{report ? report.version : 'Not generated yet.'}</span>
              </div>
              {report && (
                <div className="kv">
                  <span>Generated</span>
                  <span className="tabular-nums" style={{ fontSize: 14 }}>
                    {new Date(report.generated_at + 'Z').toLocaleString()}
                  </span>
                </div>
              )}
              <div className="acts-row" style={{ marginTop: 16 }}>
                {report ? (
                  <>
                    <a href={`/api/screenings/${screening.id}/reports/${REPORT_TYPE}/pdf`} target="_blank" rel="noreferrer" className="btn2 sm">
                      <IcEye size={16} />
                      Preview
                    </a>
                    {holdDistribution ? (
                      <span aria-disabled="true" title={holdTitle} className="btn2 sm">
                        <IcDownload size={16} />
                        Download
                      </span>
                    ) : (
                      <a href={`/api/screenings/${screening.id}/reports/${REPORT_TYPE}/pdf?download=1`} className="btn3 sm">
                        <IcDownload size={16} />
                        Download
                      </a>
                    )}
                    <button type="button" disabled={reportBusy} onClick={() => void generate(REPORT_TYPE, true)} className="btn2 sm">
                      {busy === `${REPORT_TYPE}:generate` ? 'Regenerating…' : 'Regenerate'}
                    </button>
                  </>
                ) : (
                  <button type="button" disabled={reportBusy} onClick={() => void generate(REPORT_TYPE)} className="btn3 sm">
                    {busy === `${REPORT_TYPE}:generate` ? 'Generating…' : 'Generate PDF'}
                  </button>
                )}
              </div>
            </div>
          </Panel>

          {/* Timings */}
          <Panel labelledBy="timing-h">
            <PanelHeader id="timing-h" icon={<IcClock />} title="Workflow timing">
              <span
                title={`Total workflow, from Patient ID entry, vs the ${budgetSeconds} s target`}
                className={`bd ${totalMs != null && totalMs > budgetMs ? 'b-warn' : 'b-ok'}`}
              >
                {`${totalMs != null ? fmtMs(totalMs) : '—'} / ${budgetLabel}`}
              </span>
            </PanelHeader>
            {stageRows.map(([label, ms]) => (
              <div key={label} className="kv">
                <span>{label}</span>
                <span className="tabular-nums" style={{ fontSize: 14 }}>
                  {ms != null ? `${Math.round(ms)} ms` : '—'}
                </span>
              </div>
            ))}
            <div className="kv">
              <span>
                <span style={{ display: 'block', color: '#0B2545', fontWeight: 500 }}>Total workflow</span>
                <span style={{ fontSize: 13 }}>From Patient ID entry</span>
              </span>
              <span className="tabular-nums">{totalMs != null ? fmtMs(totalMs) : '—'}</span>
            </div>
            <div className="kv">
              <span>
                <span style={{ display: 'block', color: '#0B2545', fontWeight: 500 }}>Capture time</span>
                <span style={{ fontSize: 13 }}>From first capture (live timer)</span>
              </span>
              <span className="tabular-nums">{captureMs != null ? fmtMs(captureMs) : '—'}</span>
            </div>
            {mockHardware && (
              <p className="t2" style={{ margin: '10px 0 0' }}>
                Measured with simulated hardware — real-hardware numbers are unmeasured.
              </p>
            )}
          </Panel>
        </div>
      </div>

      {/* In-page summary of the Screening Report */}
      {reports.some((r) => r.report_type === 'provider_chart') && (
        <Panel labelledBy="summary-h">
          <PanelHeader id="summary-h" icon={<IcFile />} title="Report summary">
            <span className="t2">Preliminary Cataract Screening Report</span>
          </PanelHeader>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(['od', 'os'] as const).map((eye) => {
              const result = currentResultFor(detail.aiResults, eye);
              const tone = result?.classification === 'referral' ? 'b-alert' : result?.classification === 'inconclusive' ? 'b-warn' : 'b-ok';
              return (
                <div key={eye} className="lrow" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, padding: '14px 18px' }}>
                  <span className="t1">{eyeName(eye)}</span>
                  {result ? (
                    <>
                      <div className="kv" style={{ padding: 0, border: 0 }}>
                        <span>AI Screening Classification</span>
                        <span>
                          <span className={`bd ${tone}`}>
                            {result.classification === 'referral'
                              ? 'Referral Needed'
                              : result.classification === 'inconclusive'
                                ? 'Inconclusive'
                                : 'Normal'}
                          </span>
                        </span>
                      </div>
                      <div className="kv" style={{ padding: 0, border: 0 }}>
                        <span>Confidence Score</span>
                        <span>{Math.round(result.confidence * 100)}%</span>
                      </div>
                      <p className="t2" style={{ margin: 0 }}>
                        {result.classification === 'referral' && 'Reduced fundus visibility suggestive of possible ocular media opacity.'}
                        {result.classification === 'inconclusive' && 'Image quality insufficient for a reliable automated assessment.'}
                        {result.classification === 'normal' && 'The fundus demonstrates no apparent abnormality.'}
                      </p>
                    </>
                  ) : (
                    <p className="t2" style={{ margin: 0, fontStyle: 'italic' }}>
                      Not screened in this session.
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          <p className="t2" style={{ fontStyle: 'italic', margin: '12px 0 0' }}>
            Summary preview — the downloaded PDF is the official record and includes the physician signature block, full
            findings, and the screening-versus-diagnosis disclaimer.
          </p>
        </Panel>
      )}

      {confirmRelease && (
        <Modal title="Release these results?" icon={<IcCheckCircle />} onClose={() => setConfirmRelease(false)}>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            Confirm you have reviewed the results. Once released, the patient can see the results and report, and downloading
            becomes available. This is recorded in the audit log.
          </p>
          <div className="acts-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => setConfirmRelease(false)} className="btn2">
              Keep in review
            </button>
            <button type="button" disabled={busy !== null} onClick={() => void release()} className="btn">
              {busy === 'release' ? 'Releasing…' : 'Release results'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

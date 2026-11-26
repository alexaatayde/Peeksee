import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { IconDownload, IconFile, SexIcon } from '../../components/patient/icons';
import { PageHeading } from '../../components/patient/PageHeading';
import ReportPdfPreview from '../../components/patient/ReportPdfPreview';
import {
  Avatar,
  Divider,
  Field,
  LoadError,
  Panel,
  PatientIdValue,
  PrimaryCTA,
  Skeleton,
  StatusBadge,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { getReport, REPORT_PENDING } from '../../lib/patientApi';
import {
  formatLongDate,
  formatNumericDate,
  formatTimeRangeFull,
  genderLabel,
  parseCalendarDate,
} from '../../lib/patientFormat';
import type { Patient, Report } from '../../lib/patientTypes';
import { useAuth } from '../../stores/auth';

const SCREENING_TYPE = 'Cataract Eye Fundus Screening';

/** Remarks paragraph from the reference report screen. The facility name is
 *  not in the API yet, so the "[Referred Facility]" part is left out. */
function RemarksText({ report }: { report: Report }) {
  const referral = report.aiResult === 'referral_needed';
  // Same labels as the PDF; no current AI result → no result is shown.
  const label =
    report.aiResult === 'referral_needed'
      ? 'Referral Needed'
      : report.aiResult === 'inconclusive'
        ? 'Inconclusive'
        : report.aiResult === 'normal'
          ? 'Normal'
          : null;
  return (
    <p className="m-0 text-sm leading-[1.65] text-pk-text2">
      Screening completed following standard protocol. Fundus image(s) captured and processed by the AI-assisted
      screening system.
      <br />
      {label ? (
        <>
          AI Result: <strong className="text-pk-ink font-semibold">{label}</strong>
        </>
      ) : (
        'No AI result is available for this screening.'
      )}
      {referral && ' — further evaluation recommended.'}
      {report.aiResult === 'inconclusive' &&
        ' — the images were insufficient for a reliable assessment; a repeat screening is recommended.'}
      {referral && (
        <>
          <br />
          Per screening protocol, please consult a licensed ophthalmologist or eye care specialist for confirmatory
          examination.
        </>
      )}
      {report.remarksText && (
        <>
          <br />
          {report.remarksText}
        </>
      )}
      <br />
      This is a preliminary screening result generated with AI assistance, not a clinical diagnosis.
    </p>
  );
}

function PatientCard({ patient, displayName }: { patient: Patient; displayName: string }) {
  return (
    <Panel aria-labelledby="pn">
      <div className="flex items-center gap-4">
        <Avatar name={displayName} size={56} />
        <div>
          <h2 id="pn" className="m-0 text-[22px] font-semibold tracking-[-0.02em] flex items-center gap-2">
            {displayName} <SexIcon gender={patient.gender} color="#2F6FD0" />
          </h2>
          <div className="text-[13px] text-pk-muted mt-0.5 flex items-center gap-1.5">
            Patient ID: <PatientIdValue id={patient.id} />
          </div>
        </div>
      </div>
      <Divider />
      <div className="grid grid-cols-2 gap-x-5 gap-y-[18px]">
        <Field label="Full name" value={patient.fullName} />
        <Field label="Date of birth" value={patient.dob ? formatLongDate(parseCalendarDate(patient.dob)) : null} />
        <Field label="Gender" value={genderLabel(patient.gender)} />
        <Field label="Contact number" value={patient.contact} />
        <Field label="Age" value={patient.age ?? null} />
        <Field label="Address" value={patient.address} />
      </div>
    </Panel>
  );
}

export default function ReportViewer() {
  const { screeningId } = useParams();
  const user = useAuth((s) => s.user);
  const [data, setData] = useState<{ report: Report; patient: Patient } | null>(null);
  const [error, setError] = useState<{ pending: boolean; message: string } | null>(null);

  const load = useCallback(() => {
    setError(null);
    getReport(Number(screeningId))
      .then(setData)
      .catch((e: unknown) =>
        setError({
          pending: e instanceof ApiError && e.code === REPORT_PENDING,
          message: e instanceof ApiError ? e.message : 'Unable to load this report.',
        }),
      );
  }, [screeningId]);

  useEffect(load, [load]);

  const report = data?.report;
  const start = report ? new Date(report.start) : null;
  const subtitle =
    report && start
      ? `${SCREENING_TYPE} · ${formatNumericDate(start)} · ${formatTimeRangeFull(start, report.end ? new Date(report.end) : null)}`
      : undefined;

  return (
    <>
      <PageHeading
        back={{ to: '/patient/reports', label: 'My Reports' }}
        title="Screening Result"
        subtitle={subtitle}
        action={
          report && (
            <PrimaryCTA size="md" href={report.downloadUrl} icon={<IconDownload />}>
              Download Report
            </PrimaryCTA>
          )
        }
      />

      {error ? (
        <Panel>
          {error.pending ? (
            <p className="m-0 text-[15px] text-pk-text2">{error.message}</p>
          ) : (
            <LoadError message={error.message} onRetry={load} />
          )}
        </Panel>
      ) : !data || !report ? (
        <div className="flex flex-wrap gap-6 items-start" aria-label="Loading report">
          <Skeleton className="flex-[1_1_380px] h-[420px] rounded-pk-panel" />
          <Skeleton className="flex-[999_1_600px] h-[640px] rounded-pk-panel" />
        </div>
      ) : (
        <div className="flex flex-wrap gap-6 items-start">
          <div className="flex-[1_1_380px] max-w-full flex flex-col gap-5">
            <PatientCard patient={data.patient} displayName={user?.fullName ?? data.patient.fullName} />

            <Panel aria-labelledby="rm">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <h2 id="rm" className="m-0 text-[17px] font-medium tracking-[-0.01em]">
                  Remarks
                </h2>
                <div className="flex flex-wrap gap-2">
                  <StatusBadge variant="completed" />
                  {report.aiResult === 'referral_needed' && <StatusBadge variant="referral" />}
                </div>
              </div>
              <Divider />
              {report.healthWorker && (
                <div className="flex items-center gap-3 mb-3">
                  <Avatar name={report.healthWorker.name} size={36} tone="peach" />
                  <div className="text-sm">
                    <span className="font-medium">{report.healthWorker.name}</span>{' '}
                    <span className="text-[13px] text-pk-muted">· {report.healthWorker.role}</span>
                  </div>
                </div>
              )}
              <RemarksText report={report} />
            </Panel>
          </div>

          <Panel variant="filled" aria-label="Report file" className="flex-[999_1_600px] min-w-0 p-0 overflow-hidden">
            <div className="pt-[18px] px-6 pb-1.5 flex items-center gap-2.5 min-w-0">
              <IconFile className="flex-none text-pk-link" />
              <span className="text-sm font-medium text-pk-text2 break-all">{report.fileName}</span>
            </div>
            <div className="pt-2 px-6 pb-7 max-h-[calc(100vh-120px)] overflow-y-auto">
              <ReportPdfPreview url={report.pdfUrl} />
            </div>
          </Panel>
        </div>
      )}
    </>
  );
}

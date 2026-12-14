import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import type { AuditService } from './auditService.js';
import { ensureReleasedPatientSheet, releasedWithoutPatientSheet } from './reportService.js';

/**
 * Screenings released before the patient information sheet was generated at
 * release have no sheet, so their patient would see "Pending Results" now
 * that the provider chart is staff-only. This generates the missing sheets
 * once, at server start, in the background:
 *  - only for screenings whose status is already 'released' (re-checked per
 *    screening by ensureReleasedPatientSheet), so it never releases anything
 *    and never runs ahead of a clinician's release;
 *  - attributed to the clinician who released each screening (reviewed_by)
 *    and audit-logged with trigger 'release-backfill';
 *  - idempotent and serialized with every other generation of the same
 *    report, one screening at a time;
 *  - never through a patient's GET request.
 * A failure is counted and skipped; the next start tries again.
 */
export async function backfillPatientSheets(
  db: Database.Database,
  config: Pick<AppConfig, 'DATA_DIR' | 'DB_KEY' | 'NODE_ENV'>,
  audit: AuditService,
): Promise<{ generated: number; failed: number }> {
  let generated = 0;
  let failed = 0;
  for (const screeningId of releasedWithoutPatientSheet(db)) {
    try {
      const sheet = await ensureReleasedPatientSheet(db, config, screeningId);
      if (!sheet?.generated) continue;
      generated += 1;
      audit.log({
        actorId: sheet.actorId,
        action: 'report.generated',
        entityType: 'screening',
        entityId: screeningId,
        details: {
          reportId: sheet.report.id,
          reportType: 'patient_sheet',
          reference: sheet.report.reference,
          version: sheet.report.version,
          trigger: 'release-backfill',
        },
      });
    } catch {
      failed += 1;
    }
  }
  return { generated, failed };
}

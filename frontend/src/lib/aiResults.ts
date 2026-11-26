import type { AiResult, Classification } from './types';
import type { AiResult as PatientAiResult } from './patientTypes';

/**
 * Which AI result each screen shows. The server decides (backend
 * services/currentResults.ts) and flags the current run per eye with
 * `current`; superseded runs (replaced by a retake or a re-analysis) stay in
 * the list for the record but are never displayed as the result. Screens
 * must use these helpers instead of picking "the latest" themselves.
 */

/** The current result for one eye, or null when that eye has no valid result. */
export function currentResultFor(results: AiResult[], eye: 'od' | 'os'): AiResult | null {
  return results.find((r) => r.eye === eye && r.current) ?? null;
}

const SEVERITY: Record<Classification, number> = { normal: 0, inconclusive: 1, referral: 2 };

/** The current eye result that drives the screening (most severe; ties → newer), or null. */
export function mostSevereCurrent(results: AiResult[]): AiResult | null {
  let worst: AiResult | null = null;
  for (const r of results) {
    if (!r.current) continue;
    if (
      !worst ||
      SEVERITY[r.classification] > SEVERITY[worst.classification] ||
      (SEVERITY[r.classification] === SEVERITY[worst.classification] && r.id > worst.id)
    ) {
      worst = r;
    }
  }
  return worst;
}

/** Screening classification as the patient portal shows it; null = no result to show. */
export function patientResultOf(classification: Classification | null | undefined): PatientAiResult | null {
  if (classification === 'referral') return 'referral_needed';
  if (classification === 'inconclusive') return 'inconclusive';
  if (classification === 'normal') return 'normal';
  return null;
}

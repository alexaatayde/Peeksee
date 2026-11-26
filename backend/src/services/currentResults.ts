import type Database from 'better-sqlite3-multiple-ciphers';
import type { Classification } from './inferenceService.js';

/**
 * The ONE rule for "the current AI result" of a screening (audit CR1).
 * Every result display (staff screens, patient portal, PDF reports, lists)
 * goes through these helpers, so they always agree.
 *
 *  Per eye: the latest ai_results row that analyzed the eye's CURRENT
 *  capture group (the images a retake left in place). Results of replaced
 *  captures stay in ai_results for the audit trail but are never current.
 *  Rows from before migration 019 (no capture_group) count when they were
 *  recorded at or after the current capture. An eye with no grouped capture
 *  (legacy data) falls back to its latest result.
 *
 *  Screening: the most severe current eye result (referral > inconclusive >
 *  normal); its confidence comes from that same row. No current result for
 *  any eye → classification and confidence are null (nothing to show).
 */

export type Eye = 'od' | 'os';
export const EYES: readonly Eye[] = ['od', 'os'];

export const CLASS_SEVERITY: Record<Classification, number> = { normal: 0, inconclusive: 1, referral: 2 };

export interface AiResultRecord {
  id: number;
  screening_id: number;
  eye: Eye;
  classification: Classification;
  confidence: number;
  capture_group: string | null;
  created_at: string;
  [key: string]: unknown;
}

export interface ScreeningResultSummary {
  /** Current ai_results row per eye (null = no valid current result). */
  eyes: Record<Eye, AiResultRecord | null>;
  classification: Classification | null;
  confidence: number | null;
}

/** The eye's current capture group: the newest grouped capture still on record. */
function currentCapture(
  db: Database.Database,
  screeningId: number,
  eye: Eye,
): { group: string; capturedAt: string } | null {
  const row = db
    .prepare(
      `SELECT capture_group AS "group", captured_at AS capturedAt FROM screening_images
       WHERE screening_id = ? AND eye = ? AND capture_group IS NOT NULL
       ORDER BY captured_at DESC, id DESC LIMIT 1`,
    )
    .get(screeningId, eye) as { group: string; capturedAt: string } | undefined;
  return row ?? null;
}

/** Picks the current row per eye from a screening's full ai_results history. */
export function currentEyeResults(
  db: Database.Database,
  screeningId: number,
  history?: AiResultRecord[],
): Record<Eye, AiResultRecord | null> {
  const rows =
    history ??
    (db.prepare(`SELECT * FROM ai_results WHERE screening_id = ? ORDER BY id`).all(screeningId) as AiResultRecord[]);
  const out: Record<Eye, AiResultRecord | null> = { od: null, os: null };
  for (const eye of EYES) {
    const forEye = rows.filter((r) => r.eye === eye).sort((a, b) => a.id - b.id);
    const capture = currentCapture(db, screeningId, eye);
    const valid = capture
      ? forEye.filter((r) =>
          r.capture_group != null ? r.capture_group === capture.group : r.created_at >= capture.capturedAt,
        )
      : forEye;
    out[eye] = valid[valid.length - 1] ?? null;
  }
  return out;
}

/** Most severe current eye result; ties go to the newer row. */
export function aggregateResult(
  eyes: Record<Eye, AiResultRecord | null>,
): { classification: Classification | null; confidence: number | null } {
  let worst: AiResultRecord | null = null;
  for (const eye of EYES) {
    const r = eyes[eye];
    if (!r) continue;
    if (
      !worst ||
      CLASS_SEVERITY[r.classification] > CLASS_SEVERITY[worst.classification] ||
      (CLASS_SEVERITY[r.classification] === CLASS_SEVERITY[worst.classification] && r.id > worst.id)
    ) {
      worst = r;
    }
  }
  return { classification: worst?.classification ?? null, confidence: worst?.confidence ?? null };
}

export function screeningResultSummary(db: Database.Database, screeningId: number): ScreeningResultSummary {
  const eyes = currentEyeResults(db, screeningId);
  return { eyes, ...aggregateResult(eyes) };
}

/**
 * A screening row as it leaves the server: classification/confidence come
 * from the current results, not the stored aggregate (rows written before
 * this fix may carry a superseded value).
 */
export function withCurrentResult<T extends { id: number; classification?: string | null; confidence?: number | null }>(
  db: Database.Database,
  row: T,
): T {
  const { classification, confidence } = screeningResultSummary(db, row.id);
  return { ...row, classification, confidence };
}

/** Keeps the stored aggregate in step after an analysis or a retake. */
export function storeCurrentAggregate(db: Database.Database, screeningId: number): void {
  const { classification, confidence } = screeningResultSummary(db, screeningId);
  db.prepare(`UPDATE screenings SET classification = ?, confidence = ? WHERE id = ?`).run(
    classification,
    confidence,
    screeningId,
  );
}

/** Full ai_results history with each row flagged `current` (audit view + current pick). */
export function aiResultsWithCurrent(db: Database.Database, screeningId: number): (AiResultRecord & { current: boolean })[] {
  const rows = db
    .prepare(`SELECT * FROM ai_results WHERE screening_id = ? ORDER BY created_at, id`)
    .all(screeningId) as AiResultRecord[];
  const current = currentEyeResults(db, screeningId, rows);
  const ids = new Set(EYES.map((e) => current[e]?.id).filter((id): id is number => id != null));
  return rows.map((r) => ({ ...r, current: ids.has(r.id) }));
}

/* ------------------------------------------------------ release (CR2) --- */

/**
 * Why an eye blocks release:
 *  - not_captured: the eye chosen for the session (laterality) was never captured;
 *  - not_analyzed: the current capture has no AI result;
 *  - superseded:   the eye's only AI runs analyzed a capture a retake replaced.
 */
export type EyeReleaseIssue = 'not_captured' | 'not_analyzed' | 'superseded';

export interface ReleaseEligibility {
  eligible: boolean;
  /** 'RELEASE_NOT_ELIGIBLE' when blocked, else null. */
  code: 'RELEASE_NOT_ELIGIBLE' | null;
  /** Staff-facing reason (null when eligible). */
  message: string | null;
  /** Eyes the release depends on: the session's chosen eye plus every captured eye. */
  eyes: { eye: Eye; resultId: number | null; issue: EyeReleaseIssue | null }[];
}

const EYE_LABEL: Record<Eye, string> = { od: 'Right Eye (OD)', os: 'Left Eye (OS)' };
const ISSUE_TEXT: Record<EyeReleaseIssue, string> = {
  not_captured: 'was not captured',
  not_analyzed: 'has not been analyzed',
  superseded: 'was retaken and the new capture has not been analyzed',
};

/**
 * Release eligibility from the current database state (same rule as the
 * displays, see above). A screening may be released only when every eye it
 * covers has a CURRENT AI result:
 *  - covered eyes = the eye chosen when the session started (laterality
 *    'od'/'os') plus every eye with a capture on record;
 *  - at least one covered eye (an 'unspecified' session with no capture has
 *    nothing to release).
 * Normal, Referral and Inconclusive are all valid results.
 */
export function releaseEligibility(db: Database.Database, screeningId: number): ReleaseEligibility {
  const screening = db.prepare(`SELECT laterality FROM screenings WHERE id = ?`).get(screeningId) as
    | { laterality: string }
    | undefined;
  const current = currentEyeResults(db, screeningId);
  const eyes: ReleaseEligibility['eyes'] = [];
  for (const eye of EYES) {
    const captured = !!db.prepare(`SELECT 1 FROM screening_images WHERE screening_id = ? AND eye = ? LIMIT 1`).get(screeningId, eye);
    if (!captured && screening?.laterality !== eye) continue;
    const result = current[eye];
    let issue: EyeReleaseIssue | null = null;
    if (!result) {
      const anyRun = !!db.prepare(`SELECT 1 FROM ai_results WHERE screening_id = ? AND eye = ? LIMIT 1`).get(screeningId, eye);
      issue = !captured ? 'not_captured' : anyRun ? 'superseded' : 'not_analyzed';
    }
    eyes.push({ eye, resultId: result?.id ?? null, issue });
  }
  const blocked = eyes.filter((e) => e.issue);
  if (eyes.length === 0) {
    return {
      eligible: false,
      code: 'RELEASE_NOT_ELIGIBLE',
      message: 'Release is unavailable: no eye was captured and analyzed in this session.',
      eyes,
    };
  }
  if (blocked.length > 0) {
    const parts = blocked.map((e) => `the ${EYE_LABEL[e.eye]} ${ISSUE_TEXT[e.issue!]}`);
    return {
      eligible: false,
      code: 'RELEASE_NOT_ELIGIBLE',
      message: `Release is unavailable: ${parts.join(' and ')}. A screening can only be released with a current AI result for every screened eye.`,
      eyes,
    };
  }
  return { eligible: true, code: null, message: null, eyes };
}

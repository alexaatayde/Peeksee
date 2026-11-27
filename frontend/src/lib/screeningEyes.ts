import { currentResultFor } from './aiResults';
import type { EyeCode } from './eyes';
import type { ScreeningDetail } from './types';

/**
 * Both eyes are screened inside ONE screening session (audit B1). The backend
 * already keys captures and AI results by eye, picks the current result per
 * eye (CR1) and checks every captured eye before release (CR2); these helpers
 * only tell the wizard where each eye stands, from the server's data.
 */

export const EYES: readonly EyeCode[] = ['od', 'os'];

export const otherEye = (eye: EyeCode): EyeCode => (eye === 'od' ? 'os' : 'od');

/** not_started: no capture · captured: capture without a current result · analyzed: current result. */
export type EyeProgress = 'not_started' | 'captured' | 'analyzed';

type EyeData = Pick<ScreeningDetail, 'images' | 'aiResults'> & { screening: { laterality: string } };

export function eyeProgress(detail: EyeData, eye: EyeCode): EyeProgress {
  if (currentResultFor(detail.aiResults, eye)) return 'analyzed';
  if (detail.images.some((i) => i.eye === eye)) return 'captured';
  return 'not_started';
}

/** Captured eyes with no current result: release is refused while any remain. */
export function eyesAwaitingAnalysis(detail: EyeData): EyeCode[] {
  return EYES.filter((eye) => eyeProgress(detail, eye) === 'captured');
}

/**
 * The eye to show when the session is opened or reloaded: an eye that was
 * captured but not analyzed yet comes first (that's where the work stopped),
 * then the eye chosen at the start, then any eye with a capture.
 */
export function resumeEye(detail: EyeData): EyeCode {
  const lat = detail.screening.laterality;
  const chosen: EyeCode | null = lat === 'od' || lat === 'os' ? lat : null;
  const waiting = eyesAwaitingAnalysis(detail);
  if (waiting.length > 0) return chosen && waiting.includes(chosen) ? chosen : waiting[0];
  if (chosen) return chosen;
  return EYES.find((eye) => eyeProgress(detail, eye) !== 'not_started') ?? 'od';
}

/** The wizard step that fits an eye's progress. */
export function stepForEye(detail: EyeData, eye: EyeCode): 'result' | 'capture' | 'preparation' {
  const progress = eyeProgress(detail, eye);
  return progress === 'analyzed' ? 'result' : progress === 'captured' ? 'capture' : 'preparation';
}

/** Step on open/reload. A fresh session with no eye chosen starts by choosing one. */
export function resumeStep(detail: EyeData, eye: EyeCode): 'confirm' | 'result' | 'capture' | 'preparation' {
  if (detail.images.length === 0 && detail.screening.laterality === 'unspecified') return 'confirm';
  return stepForEye(detail, eye);
}

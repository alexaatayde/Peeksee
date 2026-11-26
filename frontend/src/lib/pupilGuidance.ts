/**
 * Pupil-centering guidance for the Alignment step (operator aid only: never a
 * clinical measurement, never a capture trigger).
 *
 * Per-frame detections (POST /api/camera/pupil → vision sidecar) are noisy, so
 * this module adds:
 *  - confidence gating: only detections with confidence ≥ minConfidence count;
 *  - hysteresis: `tracking` after lockFrames consecutive good detections,
 *    back to `searching` after loseFrames consecutive misses (a single bad
 *    frame neither shows nor hides the indicator);
 *  - outlier rejection: while tracking, a jump larger than maxJump is treated
 *    as a miss (a lash or shadow for one frame), so the marker does not leap;
 *  - temporal smoothing: exponential moving average of centre and size;
 *  - guidance: offset from the target in frame pixels → centered / direction.
 *
 * Coordinates: centre x/y are fractions of the frame (0..1, origin top-left,
 * as in the preview image). Directions are in PREVIEW-IMAGE space ("move the
 * pupil left on screen"); how that maps to moving the device or the patient
 * depends on the optics and is a calibration item.
 */

export interface PupilDetection {
  detected: boolean;
  confidence: number;
  center: { x: number; y: number } | null;
  ellipse: { cx: number; cy: number; major: number; minor: number; angle: number } | null;
  frame: { width: number; height: number };
  detectMs?: number;
  roundTripMs?: number;
}

export interface SmoothedPupil {
  /** Fractions of the frame. */
  x: number;
  y: number;
  /** Frame pixels. */
  major: number;
  minor: number;
  angle: number;
  confidence: number;
}

export type TrackStatus = 'searching' | 'tracking';

export interface PupilTrackState {
  status: TrackStatus;
  pupil: SmoothedPupil | null;
  frame: { width: number; height: number };
}

export interface TrackerOptions {
  minConfidence?: number;
  lockFrames?: number;
  loseFrames?: number;
  /** EMA weight of the newest detection (0..1; higher = snappier, noisier). */
  alpha?: number;
  /** Largest accepted jump while tracking, as a fraction of the frame height. */
  maxJump?: number;
}

export const TRACKER_DEFAULTS: Required<TrackerOptions> = {
  minConfidence: 0.5,
  lockFrames: 2,
  loseFrames: 3,
  alpha: 0.45,
  maxJump: 0.2,
};

export function createPupilTracker(options: TrackerOptions = {}) {
  const o = { ...TRACKER_DEFAULTS, ...options };
  let state: PupilTrackState = { status: 'searching', pupil: null, frame: { width: 640, height: 480 } };
  let good = 0;
  let misses = 0;
  /** Candidate position while searching (lock requires consistent detections). */
  let candidate: SmoothedPupil | null = null;

  const fromDetection = (d: PupilDetection): SmoothedPupil => ({
    x: d.center!.x,
    y: d.center!.y,
    major: d.ellipse?.major ?? 0,
    minor: d.ellipse?.minor ?? 0,
    angle: d.ellipse?.angle ?? 0,
    confidence: d.confidence,
  });

  const jump = (a: SmoothedPupil, b: SmoothedPupil, frame: { width: number; height: number }) =>
    Math.hypot((a.x - b.x) * frame.width, (a.y - b.y) * frame.height) / frame.height;

  const blend = (prev: SmoothedPupil, next: SmoothedPupil): SmoothedPupil => {
    const k = o.alpha;
    // Ellipse angle is periodic (180°): blend along the shorter way round.
    let da = next.angle - prev.angle;
    if (da > 90) da -= 180;
    if (da < -90) da += 180;
    return {
      x: prev.x + k * (next.x - prev.x),
      y: prev.y + k * (next.y - prev.y),
      major: prev.major + k * (next.major - prev.major),
      minor: prev.minor + k * (next.minor - prev.minor),
      angle: (prev.angle + k * da + 180) % 180,
      confidence: prev.confidence + k * (next.confidence - prev.confidence),
    };
  };

  function miss(): PupilTrackState {
    good = 0;
    candidate = null;
    misses++;
    if (state.status === 'tracking' && misses >= o.loseFrames) state = { ...state, status: 'searching', pupil: null };
    return state;
  }

  return {
    get state() {
      return state;
    },
    update(d: PupilDetection): PupilTrackState {
      const frame = d.frame?.width && d.frame?.height ? d.frame : state.frame;
      state = { ...state, frame };
      if (!d.detected || !d.center || d.confidence < o.minConfidence) return miss();
      const next = fromDetection(d);

      if (state.status === 'tracking' && state.pupil) {
        if (jump(state.pupil, next, frame) > o.maxJump) return miss();
        misses = 0;
        state = { ...state, pupil: blend(state.pupil, next) };
        return state;
      }
      // Searching: lock only on lockFrames consistent detections.
      if (candidate && jump(candidate, next, frame) <= o.maxJump) {
        good++;
        candidate = blend(candidate, next);
      } else {
        good = 1;
        candidate = next;
      }
      if (good >= o.lockFrames) {
        misses = 0;
        state = { status: 'tracking', pupil: candidate, frame };
      }
      return state;
    },
    reset() {
      good = 0;
      misses = 0;
      candidate = null;
      state = { status: 'searching', pupil: null, frame: state.frame };
    },
  };
}

export interface GuidanceOptions {
  /** Target as fractions of the frame (calibration: the optical axis). */
  target?: { x: number; y: number };
  /** "Centered" radius as a fraction of the frame height. */
  tolerance?: number;
}

export const GUIDANCE_DEFAULTS = { target: { x: 0.5, y: 0.5 }, tolerance: 0.05 };

export type Horizontal = 'left' | 'right' | null;
export type Vertical = 'up' | 'down' | null;

export interface Guidance {
  centered: boolean;
  /** Pupil offset from the target in frame pixels (+x right, +y down). */
  dx: number;
  dy: number;
  /** Which way the pupil must move ON SCREEN to reach the target. */
  moveX: Horizontal;
  moveY: Vertical;
  message: string;
}

export function computeGuidance(state: PupilTrackState, options: GuidanceOptions = {}): Guidance | null {
  if (state.status !== 'tracking' || !state.pupil) return null;
  const target = options.target ?? GUIDANCE_DEFAULTS.target;
  const tolerance = options.tolerance ?? GUIDANCE_DEFAULTS.tolerance;
  const { width, height } = state.frame;
  const dx = (state.pupil.x - target.x) * width;
  const dy = (state.pupil.y - target.y) * height;
  const tol = tolerance * height;
  const centered = Math.hypot(dx, dy) <= tol;
  // Only name an axis that is meaningfully off (keeps the message stable near the target).
  const moveX: Horizontal = centered || Math.abs(dx) < tol * 0.7 ? null : dx > 0 ? 'left' : 'right';
  const moveY: Vertical = centered || Math.abs(dy) < tol * 0.7 ? null : dy > 0 ? 'up' : 'down';
  const parts = [moveX, moveY].filter(Boolean);
  const message = centered
    ? 'Pupil centered on the target'
    : `Bring the pupil ${parts.join(' and ')} to the target`;
  return { centered, dx, dy, moveX, moveY, message };
}

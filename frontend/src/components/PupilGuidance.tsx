import { useEffect, useRef, useState } from 'react';
import type { CameraPreview } from '../lib/camera';
import {
  computeGuidance,
  createPupilTracker,
  GUIDANCE_DEFAULTS,
  type Guidance,
  type PupilTrackState,
} from '../lib/pupilGuidance';
import { createPupilSampler } from '../lib/pupilSampler';

export interface PupilGuidanceState {
  track: PupilTrackState;
  guidance: Guidance | null;
  unavailable: string | null;
  /** Measured detection rate (Hz) and latest timings (ms). */
  stats: { hz: number; detectMs: number | null; roundTripMs: number | null };
}

const INITIAL: PupilGuidanceState = {
  track: { status: 'searching', pupil: null, frame: { width: 640, height: 480 } },
  guidance: null,
  unavailable: null,
  stats: { hz: 0, detectMs: null, roundTripMs: null },
};

/**
 * Runs pupil guidance on the unit camera's live frames while `enabled`
 * (Alignment step, picture live). Stops — aborting any in-flight request —
 * when disabled or unmounted. Guidance only: it never captures.
 */
export function usePupilGuidance(preview: CameraPreview | null, enabled: boolean): PupilGuidanceState {
  const [state, setState] = useState<PupilGuidanceState>(INITIAL);
  const getFrame = preview?.type === 'stream' ? preview.latestFrame : undefined;
  const getFrameRef = useRef(getFrame);
  getFrameRef.current = getFrame;
  const active = enabled && Boolean(getFrame);

  useEffect(() => {
    if (!active) {
      setState(INITIAL);
      return;
    }
    const tracker = createPupilTracker();
    const stamps: number[] = [];
    const sampler = createPupilSampler({
      getFrame: () => getFrameRef.current?.() ?? null,
      onDetection: (d) => {
        const now = Date.now();
        stamps.push(now);
        while (stamps.length && now - stamps[0] > 2_000) stamps.shift();
        const track = tracker.update(d);
        setState({
          track,
          guidance: computeGuidance(track),
          unavailable: null,
          stats: { hz: stamps.length / 2, detectMs: d.detectMs ?? null, roundTripMs: d.roundTripMs ?? null },
        });
      },
      onUnavailable: (message) => {
        if (message === null) {
          setState((s) => ({ ...s, unavailable: null }));
          return;
        }
        // Guidance stopped: drop the last marker, so a stale "centered" pupil
        // is never shown while the vision service is failing.
        tracker.reset();
        setState((s) => ({ ...s, track: tracker.state, guidance: null, unavailable: message }));
      },
      onIdle: () => {
        // No live picture (capturing, reconnecting): never leave a stale marker.
        if (tracker.state.status !== 'searching' || tracker.state.pupil) {
          tracker.reset();
          setState((s) => ({ ...s, track: tracker.state, guidance: null }));
        }
      },
    });
    sampler.start();
    return () => sampler.stop();
  }, [active]);

  return state;
}

/**
 * SVG over the live preview: target crosshair (+ "centered" tolerance ring)
 * and, while tracking, the detected pupil ellipse/centre with an arrow to the
 * target. viewBox = frame pixels with `slice`, which matches the preview
 * <img>'s object-cover exactly, so markers sit on the picture's own pixels.
 */
export function PupilOverlay({ state }: { state: PupilGuidanceState }) {
  const { width, height } = state.track.frame;
  const target = { x: GUIDANCE_DEFAULTS.target.x * width, y: GUIDANCE_DEFAULTS.target.y * height };
  const tol = GUIDANCE_DEFAULTS.tolerance * height;
  const pupil = state.track.status === 'tracking' ? state.track.pupil : null;
  const centered = state.guidance?.centered ?? false;
  const color = centered ? '#22C55E' : '#F59E0B';
  const px = pupil ? pupil.x * width : 0;
  const py = pupil ? pupil.y * height : 0;
  return (
    <svg
      data-testid="pupil-overlay"
      data-status={pupil ? (centered ? 'centered' : 'off-target') : 'searching'}
      className="absolute inset-2 rounded-full pointer-events-none"
      style={{ width: 'calc(100% - 1rem)', height: 'calc(100% - 1rem)' }}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid slice"
      aria-hidden
    >
      <g stroke="rgba(255,255,255,0.75)" strokeWidth={2} fill="none">
        <line x1={target.x - 34} y1={target.y} x2={target.x - 10} y2={target.y} />
        <line x1={target.x + 10} y1={target.y} x2={target.x + 34} y2={target.y} />
        <line x1={target.x} y1={target.y - 34} x2={target.x} y2={target.y - 10} />
        <line x1={target.x} y1={target.y + 10} x2={target.x} y2={target.y + 34} />
        <circle cx={target.x} cy={target.y} r={tol} strokeDasharray="5 5" stroke={centered ? '#22C55E' : 'rgba(255,255,255,0.55)'} />
      </g>
      {pupil && (
        <g>
          {!centered && (
            <line x1={px} y1={py} x2={target.x} y2={target.y} stroke={color} strokeWidth={2} strokeDasharray="6 4" opacity={0.9} />
          )}
          {pupil.major > 0 && (
            <ellipse
              cx={px}
              cy={py}
              rx={pupil.major / 2}
              ry={pupil.minor / 2}
              transform={`rotate(${pupil.angle} ${px} ${py})`}
              fill="none"
              stroke={color}
              strokeWidth={3}
            />
          )}
          <circle cx={px} cy={py} r={4} fill={color} />
        </g>
      )}
    </svg>
  );
}

/** Operator-facing guidance line under the viewport (screen-reader announced). */
export function PupilGuidanceStatus({ state, showStats }: { state: PupilGuidanceState; showStats?: boolean }) {
  const text = state.unavailable
    ? state.unavailable
    : state.guidance
      ? state.guidance.message
      : 'Searching for the pupil…';
  const tone = state.unavailable ? 'b-warn' : state.guidance?.centered ? 'b-ok' : state.guidance ? 'b-warn' : '';
  return (
    <div className="stack" style={{ gap: 4 }}>
      <p role="status" aria-live="polite" data-testid="pupil-guidance" className="text-sm font-medium text-center">
        <span className={tone ? `bd ${tone}` : 't2'}>{text}</span>
      </p>
      <p className="text-xs text-center text-pk-muted">
        Alignment aid only — not a clinical measurement. You confirm alignment and start the capture.
        {showStats && state.stats.hz > 0 && (
          <span className="tabular-nums">
            {' '}· guidance {state.stats.hz.toFixed(1)} Hz
            {state.stats.detectMs != null && ` · detect ${Math.round(state.stats.detectMs)} ms`}
            {state.stats.roundTripMs != null && ` · server ${state.stats.roundTripMs} ms`}
          </span>
        )}
      </p>
    </div>
  );
}

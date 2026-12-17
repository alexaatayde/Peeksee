import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeGuidance, createPupilTracker, type PupilDetection } from '../lib/pupilGuidance';
import { createPupilSampler } from '../lib/pupilSampler';
import { ApiError } from '../lib/api';

const det = (x: number, y: number, confidence = 0.9): PupilDetection => ({
  detected: confidence >= 0.5,
  confidence,
  center: { x, y },
  ellipse: { cx: x * 640, cy: y * 480, major: 60, minor: 56, angle: 10 },
  frame: { width: 640, height: 480 },
});
const none: PupilDetection = { detected: false, confidence: 0.1, center: null, ellipse: null, frame: { width: 640, height: 480 } };

describe('pupil tracker (confidence gating, hysteresis, smoothing)', () => {
  it('locks only after consistent confident detections', () => {
    const t = createPupilTracker();
    expect(t.update(det(0.5, 0.5)).status).toBe('searching');
    expect(t.update(det(0.5, 0.5)).status).toBe('tracking');
  });

  it('ignores low-confidence detections entirely', () => {
    const t = createPupilTracker();
    for (let i = 0; i < 5; i++) expect(t.update(det(0.5, 0.5, 0.4)).status).toBe('searching');
  });

  it('does not lock on two inconsistent detections (lash in one frame, shadow in the next)', () => {
    const t = createPupilTracker();
    t.update(det(0.2, 0.2));
    expect(t.update(det(0.8, 0.8)).status).toBe('searching');
  });

  it('survives single misses and drops the marker after loseFrames misses', () => {
    const t = createPupilTracker({ loseFrames: 3 });
    t.update(det(0.5, 0.5));
    t.update(det(0.5, 0.5));
    expect(t.update(none).status).toBe('tracking');
    expect(t.update(none).status).toBe('tracking');
    const lost = t.update(none);
    expect(lost.status).toBe('searching');
    expect(lost.pupil).toBeNull();
  });

  it('rejects one-frame jumps while tracking and smooths small motion', () => {
    const t = createPupilTracker({ alpha: 0.5 });
    t.update(det(0.5, 0.5));
    t.update(det(0.5, 0.5));
    expect(t.update(det(0.95, 0.1)).pupil).toMatchObject({ x: 0.5, y: 0.5 });
    const moved = t.update(det(0.54, 0.5)).pupil!;
    expect(moved.x).toBeCloseTo(0.52, 5); // EMA, not the raw jump
  });

  it('blends ellipse angles the short way round (179° ↔ 1°)', () => {
    const t = createPupilTracker({ alpha: 0.5 });
    const a = { ...det(0.5, 0.5), ellipse: { cx: 320, cy: 240, major: 60, minor: 50, angle: 179 } };
    const b = { ...det(0.5, 0.5), ellipse: { cx: 320, cy: 240, major: 60, minor: 50, angle: 1 } };
    t.update(a);
    t.update(a);
    const angle = t.update(b).pupil!.angle;
    expect(Math.min(angle, 180 - angle)).toBeLessThan(1.01);
  });
});

describe('centering guidance', () => {
  const tracked = (x: number, y: number) => {
    const t = createPupilTracker();
    t.update(det(x, y));
    return t.update(det(x, y));
  };

  it('no guidance while searching', () => {
    expect(computeGuidance(createPupilTracker().update(none))).toBeNull();
  });

  it('centered within the tolerance ring', () => {
    const g = computeGuidance(tracked(0.51, 0.49))!;
    expect(g.centered).toBe(true);
    expect(g.message).toBe('Pupil centered on the target');
  });

  it('tells which way the pupil must move on screen', () => {
    // pupil up-left of target → move it right and down
    const g = computeGuidance(tracked(0.3, 0.3))!;
    expect(g).toMatchObject({ centered: false, moveX: 'right', moveY: 'down' });
    expect(g.message).toBe('Bring the pupil right and down to the target');
    // only horizontally off → one direction
    expect(computeGuidance(tracked(0.7, 0.5))).toMatchObject({ moveX: 'left', moveY: null });
  });
});

describe('pupil sampler', () => {
  afterEach(() => vi.useRealTimers());

  it('sends each live frame once, one request in flight, and stops cleanly', async () => {
    vi.useFakeTimers();
    let frame: Blob | null = new Blob(['a']);
    const sent: Blob[] = [];
    let release: (() => void) | null = null;
    const detect = vi.fn((b: Blob, signal: AbortSignal) => {
      sent.push(b);
      return new Promise<PupilDetection>((resolve, reject) => {
        release = () => resolve(det(0.5, 0.5));
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    const onDetection = vi.fn();
    const s = createPupilSampler({ getFrame: () => frame, detect, onDetection, minIntervalMs: 100 });
    s.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(detect).toHaveBeenCalledTimes(1); // still in flight: no second request
    release!();
    await vi.advanceTimersByTimeAsync(500);
    expect(onDetection).toHaveBeenCalledTimes(1);
    expect(detect).toHaveBeenCalledTimes(1); // same frame is never re-sent
    frame = new Blob(['b']);
    await vi.advanceTimersByTimeAsync(200);
    expect(detect).toHaveBeenCalledTimes(2);
    s.stop(); // aborts the in-flight request
    await vi.advanceTimersByTimeAsync(1000);
    expect(onDetection).toHaveBeenCalledTimes(1);
    expect(s.running).toBe(false);
  });

  it('reports idle without a picture and unavailability with a slower retry', async () => {
    vi.useFakeTimers();
    let frame: Blob | null = null;
    const onIdle = vi.fn();
    const onUnavailable = vi.fn();
    const detect = vi.fn(async () => {
      throw new ApiError(503, 'PUPIL_SIDECAR_UNREACHABLE', 'down');
    });
    const s = createPupilSampler({ getFrame: () => frame, detect, onDetection: vi.fn(), onIdle, onUnavailable, retryMs: 4000 });
    s.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(onIdle).toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
    frame = new Blob(['a']);
    await vi.advanceTimersByTimeAsync(100);
    expect(onUnavailable).toHaveBeenLastCalledWith(expect.stringMatching(/cannot connect to its vision service/));
    frame = new Blob(['b']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(detect).toHaveBeenCalledTimes(1); // backing off
    await vi.advanceTimersByTimeAsync(2500);
    expect(detect).toHaveBeenCalledTimes(2);
    s.stop();
  });
  it('backs off on timeout / unsupported, retries soon after a single-frame failure', async () => {
    vi.useFakeTimers();
    for (const [code, status, expectRetryBy] of [
      ['PUPIL_TIMEOUT', 504, 4000],
      ['PUPIL_UNSUPPORTED', 501, 4000],
      ['PUPIL_FAILED', 502, 1000],
    ] as const) {
      let n = 0;
      const frame = () => new Blob([String(n++)]); // a new frame every poll
      const onUnavailable = vi.fn();
      const detect = vi.fn(async () => {
        throw new ApiError(status, code, 'x');
      });
      const s = createPupilSampler({ getFrame: frame, detect, onDetection: vi.fn(), onUnavailable, retryMs: 4000, frameRetryMs: 1000 });
      s.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(detect).toHaveBeenCalledTimes(1);
      expect(onUnavailable).toHaveBeenLastCalledWith(expect.not.stringMatching(/not running/));
      await vi.advanceTimersByTimeAsync(expectRetryBy - 100);
      expect(detect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(detect).toHaveBeenCalledTimes(2);
      s.stop();
    }
  });
});

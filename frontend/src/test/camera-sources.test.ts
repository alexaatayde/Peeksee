import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CameraError,
  createDeviceSource,
  createTestImageSource,
  createWebcamSource,
  loadSourcePreference,
  saveSourcePreference,
  toCameraError,
} from '../lib/camera';
import { fakePreviewStream, type FakePreviewStream } from './fakeCameraStream';

function fakeStream() {
  const track = { stop: vi.fn(), onended: null as null | (() => void) };
  return {
    track,
    stream: { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream,
  };
}

const frame = { mime: 'image/jpeg' as const, data: 'AAAA' };

describe('camera sources', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ shots: 3, group: 'g', steps: [], captureMs: 1 }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    // jsdom has no media playback.
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('maps getUserMedia errors to operator-facing messages', () => {
    expect(toCameraError(Object.assign(new Error('x'), { name: 'NotAllowedError' })).code).toBe('PERMISSION_DENIED');
    expect(toCameraError(Object.assign(new Error('x'), { name: 'NotFoundError' })).code).toBe('NOT_FOUND');
    expect(toCameraError(Object.assign(new Error('x'), { name: 'NotReadableError' })).code).toBe('IN_USE');
    expect(toCameraError(new Error('boom')).code).toBe('LOAD_FAILED');
  });

  it('webcam: a denied permission rejects with PERMISSION_DENIED and holds no camera', async () => {
    const source = createWebcamSource({
      mediaDevices: { getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' })) },
    });
    await expect(source.start()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(source.preview()).toBeNull();
  });

  it('webcam: unsupported browser rejects clearly', async () => {
    const source = createWebcamSource({ mediaDevices: {} as never });
    await expect(source.start()).rejects.toBeInstanceOf(CameraError);
  });

  it('webcam: grabs one frame per shot, uploads them, and stop() releases the camera', async () => {
    const { stream, track } = fakeStream();
    const encode = vi.fn(() => frame);
    const source = createWebcamSource({ mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) }, encode });
    await source.start();
    expect(source.preview()?.type).toBe('video');

    await source.captureEye(7, 'od', 3);
    expect(encode).toHaveBeenCalledTimes(3);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/screenings/7/capture-upload');
    expect(JSON.parse(init.body as string)).toEqual({ eye: 'od', source: 'webcam', frames: [frame, frame, frame] });

    source.stop();
    expect(track.stop).toHaveBeenCalled();
    expect(source.preview()).toBeNull();
    await expect(source.captureEye(7, 'od', 3)).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });

  it('webcam: stopping while the permission prompt is open releases the stream once granted', async () => {
    const { stream, track } = fakeStream();
    let grant!: (s: MediaStream) => void;
    const source = createWebcamSource({ mediaDevices: { getUserMedia: () => new Promise((r) => (grant = r)) } });
    const starting = source.start();
    source.stop();
    grant(stream);
    await starting;
    expect(track.stop).toHaveBeenCalled();
    expect(source.preview()).toBeNull();
  });

  it('webcam: an unplugged camera reports onEnded and releases tracks', async () => {
    const { stream, track } = fakeStream();
    const onEnded = vi.fn();
    const source = createWebcamSource({ mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) }, onEnded, encode: () => frame });
    await source.start();
    track.onended?.();
    expect(onEnded).toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalled();
  });

  it('test image: uploads the same frame for each shot', async () => {
    const img = {} as HTMLImageElement;
    const source = createTestImageSource({ loadImage: async () => img, encode: () => frame });
    await source.start();
    expect(source.preview()?.type).toBe('image');
    await source.captureEye('9', 'os', 3);
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ eye: 'os', source: 'test-image' });
    expect(body.frames).toHaveLength(3);
  });

  it('test image: rejects a non-image file', async () => {
    const source = createTestImageSource({ file: new File(['x'], 'notes.txt', { type: 'text/plain' }) });
    await expect(source.start()).rejects.toMatchObject({ code: 'LOAD_FAILED' });
  });

  it('device: live view from the preview stream; captures through the unit camera route', async () => {
    const streams: FakePreviewStream[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/camera/preview')) {
        const s = fakePreviewStream(init?.signal);
        streams.push(s);
        setTimeout(() => s.frame(), 0);
        return s.response;
      }
      return new Response(JSON.stringify({ shots: 3, group: 'g', steps: [], captureMs: 1 }), { status: 201 });
    });
    const source = createDeviceSource({ createObjectURL: () => 'blob:f', revokeObjectURL: () => undefined });
    expect(source.preview()).toBeNull();
    await source.start();
    const first = source.preview();
    expect(first).toMatchObject({ type: 'stream' });
    expect(source.preview()).toBe(first);
    await source.captureEye(3, 'od', 3);
    const capture = fetchMock.mock.calls.find(([u]) => u === '/api/screenings/3/capture') as [string, RequestInit];
    expect(JSON.parse(capture[1].body as string)).toEqual({ eye: 'od' });
    source.stop();
  });

  it('remembers the dev source choice, defaulting to the unit camera', () => {
    localStorage.removeItem('peeksee.cameraSource');
    expect(loadSourcePreference()).toBe('device');
    saveSourcePreference('webcam');
    expect(loadSourcePreference()).toBe('webcam');
    localStorage.removeItem('peeksee.cameraSource');
  });
});

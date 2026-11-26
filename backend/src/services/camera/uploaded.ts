import { randomUUID } from 'node:crypto';
import { ApiError } from '../../lib/ApiError.js';
import type { CaptureResult, StillSource } from './index.js';

/**
 * Still source for frames captured in the operator's browser (development
 * only: Mac webcam via getUserMedia, or a test image). It implements the same
 * `captureStill()` contract as the mock and Raspberry Pi providers, so the
 * screening capture route runs the identical LED sequence, triple-shot
 * grouping, encrypted storage and sidecar analysis for every source.
 *
 * Every frame is validated up front (before any LED changes): real JPEG/PNG
 * bytes, dimensions read from the image header (never trusted from the
 * client), and all frames the same size (temporal averaging needs that).
 */

export type BrowserCameraSource = 'webcam' | 'test-image';

export interface UploadedFrame {
  mime: 'image/jpeg' | 'image/png';
  /** Base64 image bytes (no data: prefix). */
  data: string;
}

export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_DIMENSION = 4096;

function invalid(message: string): ApiError {
  return new ApiError(400, 'INVALID_FRAME', message);
}

function isPng(buf: Buffer): boolean {
  return buf.length > 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

function isJpeg(buf: Buffer): boolean {
  return buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/** Width/height from a PNG IHDR chunk. */
function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Width/height from the first JPEG start-of-frame marker. */
function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
      i += marker === 0xff ? 1 : 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    if (marker === 0xd9 || len < 2) return null;
    i += 2 + len;
  }
  return null;
}

interface DecodedFrame {
  data: Buffer;
  mime: UploadedFrame['mime'];
  width: number;
  height: number;
}

export function decodeUploadedFrames(frames: UploadedFrame[]): DecodedFrame[] {
  const decoded = frames.map((frame, i) => {
    const data = Buffer.from(frame.data, 'base64');
    if (data.length === 0) throw invalid(`Frame ${i + 1} is empty`);
    if (data.length > MAX_FRAME_BYTES) throw invalid(`Frame ${i + 1} is larger than ${MAX_FRAME_BYTES / 1024 / 1024} MB`);
    const ok = frame.mime === 'image/png' ? isPng(data) : isJpeg(data);
    if (!ok) throw invalid(`Frame ${i + 1} is not a valid ${frame.mime === 'image/png' ? 'PNG' : 'JPEG'} image`);
    const size = frame.mime === 'image/png' ? pngSize(data) : jpegSize(data);
    if (!size || size.width < 1 || size.height < 1 || size.width > MAX_DIMENSION || size.height > MAX_DIMENSION) {
      throw invalid(`Frame ${i + 1} has unreadable or unsupported dimensions`);
    }
    return { data, mime: frame.mime, ...size };
  });
  const [first] = decoded;
  if (decoded.some((f) => f.width !== first.width || f.height !== first.height)) {
    throw invalid('All frames in a capture must have the same dimensions');
  }
  return decoded;
}

/** A StillSource that hands out pre-captured browser frames in order. */
export function createUploadedFrameSource(frames: UploadedFrame[]): StillSource & { readonly count: number } {
  const decoded = decodeUploadedFrames(frames);
  let next = 0;
  return {
    count: decoded.length,
    async captureStill(): Promise<CaptureResult> {
      const frame = decoded[next++];
      if (!frame) throw new ApiError(400, 'INVALID_FRAME', 'Not enough frames for this capture');
      const id = randomUUID();
      return {
        id,
        path: `${id}.${frame.mime === 'image/png' ? 'png' : 'jpg'}`,
        data: frame.data,
        mime: frame.mime,
        width: frame.width,
        height: frame.height,
        provider: 'browser',
        capturedAt: new Date().toISOString(),
      };
    },
  };
}

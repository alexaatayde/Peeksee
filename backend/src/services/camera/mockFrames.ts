import { deflateSync } from 'node:zlib';

/**
 * Pure-Node PNG encoder + synthetic "fundus preview" frame generator.
 * No native or image dependencies: the mock camera produces deterministic,
 * animated test frames that are clearly NOT real patient data.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Encodes raw RGBA pixels as a PNG (filter 0 rows). */
export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export interface FrameSpec {
  width: number;
  height: number;
  frameIndex: number;
  /** Renders a synthetic near-IR fundus-like frame plus a moving glint. */
}

/** Generates one synthetic test frame (dark background, orange-red "retina"
 *  disc with radial falloff, optic-nerve highlight, crosshair, moving glint,
 *  and a frame-index ticker along the bottom). */
export function generateFrame(spec: FrameSpec): Buffer {
  const { width, height, frameIndex } = spec;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const radius = Math.min(width, height) * 0.36;
  const px = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy) / radius;

      // Base: near-black instrument background.
      let r = 16, g = 18, b = 24;
      if (d < 1) {
        // Retina disc: red-orange with radial falloff.
        const falloff = 1 - d * d;
        r = Math.round(60 + 130 * falloff);
        g = Math.round(24 + 40 * falloff);
        b = Math.round(16 + 20 * falloff);
        // Vessel-like radial lines (subtle darker streaks).
        const angle = Math.atan2(dy, dx);
        const streak = Math.abs(Math.sin(angle * 6 + d * 14));
        const vessel = 1 - Math.pow(streak, 12) * 0.55 * falloff;
        r = Math.round(r * vessel);
        g = Math.round(g * vessel);
        b = Math.round(b * vessel);
        // Optic disc highlight (bright spot offset toward the left).
        const odx = x - (cx - radius * 0.38);
        const ody = y - (cy + radius * 0.18);
        const od = Math.sqrt(odx * odx + ody * ody) / (radius * 0.28);
        if (od < 1) {
          const w = 1 - od;
          r = Math.round(r + (250 - r) * w * 0.8);
          g = Math.round(g + (230 - g) * w * 0.8);
          b = Math.round(b + (190 - b) * w * 0.8);
        }
      }
      // Moving glint (green dot orbiting the disc edge) marks the frame index.
      const glintAngle = (frameIndex * 0.35) % (Math.PI * 2);
      const gx = cx + Math.cos(glintAngle) * radius * 0.55;
      const gy = cy + Math.sin(glintAngle) * radius * 0.55;
      const gd = Math.hypot(x - gx, y - gy);
      if (gd < radius * 0.08) {
        r = 16; g = 220; b = 90;
      }

      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
      px[i + 3] = 255;
    }
  }

  // Crosshair overlay.
  const cross = (x: number, y: number, half: number) => {
    for (let k = -half; k <= half; k++) {
      const set = (pxX: number, pxY: number) => {
        if (pxX < 0 || pxY < 0 || pxX >= width || pxY >= height) return;
        const i = (pxY * width + pxX) * 4;
        px[i] = 200; px[i + 1] = 230; px[i + 2] = 255;
      };
      set(x + k, y);
      set(x, y + k);
    }
  };
  cross(Math.round(cx), Math.round(cy), 16);
  cross(Math.round(cx), Math.round(cy), 2);

  // Frame-index ticker: one dot per frame modulo 32 along the bottom edge.
  const ticks = frameIndex % 32;
  for (let t = 0; t < ticks; t++) {
    const tx = 8 + t * 6;
    for (let dy = 0; dy < 3; dy++) {
      const i = ((height - 10 + dy) * width + tx) * 4;
      px[i] = 180; px[i + 1] = 220; px[i + 2] = 255;
    }
  }

  return encodePng(width, height, px);
}

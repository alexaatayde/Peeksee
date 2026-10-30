import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { CameraHealth, CameraProvider, CaptureResult, PreviewHandle } from './index.js';

export interface RaspberryPiOptions {
  /** Injectable process runner for tests. Defaults to child_process.spawn. */
  spawnFn?: typeof spawn;
  previewWidth?: number;
  previewHeight?: number;
  previewFps?: number;
  captureWidth?: number;
  captureHeight?: number;
  /** Verifies libcamera is present; injectable for tests. */
  checkBinary?: () => Promise<{ ok: boolean; details?: string }>;
}

const DEFAULTS = {
  previewWidth: 640,
  previewHeight: 480,
  previewFps: 15,
  captureWidth: 3280,
  captureHeight: 2464,
};

async function defaultCheckBinary(): Promise<{ ok: boolean; details?: string }> {
  return new Promise((resolve) => {
    const child = spawn('libcamera-vid', ['--version']);
    let err = '';
    child.on('error', (e) => {
      err = e.message;
      resolve({ ok: false, details: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'libcamera-vid not found' : e.message });
    });
    child.on('exit', (code) => resolve(code === 0 ? { ok: true } : { ok: false, details: err || `exit ${code}` }));
  });
}

/** Parses MJPEG frames (FFD8 … FFD9) out of libcamera-vid stdout. */
function createMjpegParser(onFrame: (buf: Buffer) => void) {
  let buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const start = buffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (start === -1) return;
      const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start);
      if (end === -1) {
        if (buffer.length > 8 * 1024 * 1024) buffer = buffer.subarray(start); // never grow unbounded
        return;
      }
      onFrame(buffer.subarray(start, end + 2));
      buffer = buffer.subarray(end + 2);
    }
  };
}

/**
 * Raspberry Pi camera provider (libcamera).
 *  - preview: `libcamera-vid` MJPEG on stdout, parsed into frames.
 *  - capture: `libcamera-still` full-res still (3280x2464 default).
 * Statuses: ready / unavailable (binary missing) / disconnected (preview
 * process died) / error (unexpected failure).
 */
export function createRaspberryPiCameraProvider(options: RaspberryPiOptions = {}): CameraProvider {
  const spawnFn = options.spawnFn ?? spawn;
  const checkBinary = options.checkBinary ?? defaultCheckBinary;
  const previewWidth = options.previewWidth ?? DEFAULTS.previewWidth;
  const previewHeight = options.previewHeight ?? DEFAULTS.previewHeight;
  const previewFps = options.previewFps ?? DEFAULTS.previewFps;
  const captureWidth = options.captureWidth ?? DEFAULTS.captureWidth;
  const captureHeight = options.captureHeight ?? DEFAULTS.captureHeight;

  let lastHealth: CameraHealth = { status: 'unavailable', mode: 'raspberrypi' };

  return {
    mode: 'raspberrypi',

    async health(): Promise<CameraHealth> {
      // Fault states from the live process take priority over a binary check.
      if (lastHealth.status === 'disconnected' || lastHealth.status === 'error') return lastHealth;
      const check = await checkBinary();
      lastHealth = check.ok
        ? { status: 'ready', mode: 'raspberrypi' }
        : { status: 'unavailable', mode: 'raspberrypi', details: check.details };
      return lastHealth;
    },

    async startPreview(): Promise<PreviewHandle> {
      const args = [
        '-t', '0',
        '--width', String(previewWidth),
        '--height', String(previewHeight),
        '--framerate', String(previewFps),
        '--codec', 'mjpeg',
        '--output', '-',
        '--nopreview',
      ];
      const child = spawnFn('libcamera-vid', args) as ChildProcessWithoutNullStreams;
      lastHealth = { status: 'ready', mode: 'raspberrypi' };
      let handlers: ((frame: Buffer) => void)[] = [];
      const push = parse((frame) => handlers.forEach((h) => h(frame)));

      child.stdout.on('data', push);
      child.stderr.on('data', () => {
        /* libcamera logs status lines on stderr; deliberately ignored. */
      });
      child.on('error', (e) => {
        lastHealth = { status: 'error', mode: 'raspberrypi', details: e.message };
      });
      child.on('exit', () => {
        lastHealth = { status: 'disconnected', mode: 'raspberrypi', details: 'preview process exited' };
      });

      return {
        mime: 'image/jpeg',
        onFrame(handler) {
          handlers.push(handler);
        },
        async stop() {
          handlers = [];
          child.kill('SIGTERM');
        },
      };
    },

    async captureStill(): Promise<CaptureResult> {
      const id = randomUUID();
      const capturedAt = new Date().toISOString();
      const path = `${id}.jpg`; // file NAME only: the image comes back in memory (stdout)
      // `-o -` writes the JPEG to stdout, so no plaintext copy ever touches the
      // disk; the caller encrypts it straight into DATA_DIR/captures.
      const args = [
        '-o', '-',
        '--width', String(captureWidth),
        '--height', String(captureHeight),
        '--nopreview',
        '-t', '1',
        '--quality', '95',
      ];
      const data = await new Promise<Buffer>((resolve, reject) => {
        const child = spawnFn('libcamera-still', args);
        const chunks: Buffer[] = [];
        child.stdout?.on('data', (c: Buffer) => chunks.push(c));
        child.on('error', (e) => {
          lastHealth = { status: 'error', mode: 'raspberrypi', details: e.message };
          reject(new Error(`libcamera-still failed to start: ${e.message}`));
        });
        // close (not exit): stdout is fully read before we use the image.
        child.on('close', (code) => {
          if (code === 0 && chunks.length > 0) resolve(Buffer.concat(chunks));
          else if (code === 0) reject(new Error('libcamera-still returned no image data'));
          else {
            lastHealth = { status: 'error', mode: 'raspberrypi', details: `libcamera-still exited ${code}` };
            reject(new Error(`libcamera-still exited with code ${code}`));
          }
        });
      });
      return { id, path, data, mime: 'image/jpeg', width: captureWidth, height: captureHeight, provider: 'raspberrypi', capturedAt };
    },
  };
}

const parse = createMjpegParser;

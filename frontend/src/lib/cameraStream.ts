/**
 * Reads the unit camera's live preview (GET /api/camera/preview?transport=fetch,
 * Content-Length-framed JPEG parts) with fetch instead of a bare <img>, so the
 * wizard knows exactly when each frame arrives and when the stream ends.
 * A browser <img> keeps showing the last frame of a dead or frozen MJPEG
 * stream as if it were live; this reader lets the device source drop a
 * stale picture and reconnect.
 */

const CRLFCRLF = [13, 10, 13, 10];

function indexOfSeq(buf: Uint8Array, seq: number[], from = 0): number {
  outer: for (let i = from; i <= buf.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) if (buf[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export interface MultipartFrame {
  mime: string;
  bytes: Uint8Array;
}

/**
 * Incremental parser for the backend's part format:
 *   --boundary\r\nContent-Type: image/jpeg\r\nContent-Length: N\r\n\r\n<N bytes>\r\n
 * Content-Length framing (set by routes/camera.ts) — no scanning inside images.
 */
export function createMultipartParser(onFrame: (frame: MultipartFrame) => void) {
  let buffer: Uint8Array = new Uint8Array(0);
  const decoder = new TextDecoder();
  return (chunk: Uint8Array) => {
    buffer = buffer.length ? concat(buffer, chunk) : chunk;
    for (;;) {
      const headerEnd = indexOfSeq(buffer, CRLFCRLF);
      if (headerEnd === -1) {
        if (buffer.length > 16 * 1024) throw new Error('Malformed camera stream (no part header)');
        return;
      }
      const header = decoder.decode(buffer.subarray(0, headerEnd));
      const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isFinite(length)) throw new Error('Malformed camera stream (no Content-Length)');
      const start = headerEnd + 4;
      if (buffer.length < start + length) return; // wait for the rest of the frame
      const mime = /content-type:\s*([^\r\n;]+)/i.exec(header)?.[1].trim() ?? 'image/jpeg';
      onFrame({ mime, bytes: buffer.slice(start, start + length) });
      let next = start + length;
      while (buffer[next] === 13 || buffer[next] === 10) next++;
      buffer = buffer.subarray(next);
    }
  };
}

/**
 * Streams frames until the response ends, the signal aborts, or a read
 * fails. Resolves 'ended' when the server closed the stream; rejects on a
 * non-2xx answer or a network error (AbortError when aborted).
 */
export async function readMultipartStream(
  url: string,
  onFrame: (frame: MultipartFrame) => void,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<'ended'> {
  const res = await fetchFn(url, { signal, credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) {
    let message = `Camera preview unavailable (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body?.error?.message) message = body.error.message;
    } catch {
      /* not JSON */
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  if (!res.body) throw new Error('This browser cannot read the live camera stream.');
  const reader = res.body.getReader();
  const parse = createMultipartParser(onFrame);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return 'ended';
      if (value) parse(value);
    }
  } finally {
    reader.releaseLock?.();
  }
}

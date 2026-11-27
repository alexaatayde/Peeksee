/**
 * Test double for GET /api/camera/preview: a multipart/x-mixed-replace
 * response whose frames the test pushes by hand (same part format as
 * backend routes/camera.ts). Aborting the request errors the stream like a
 * real fetch does.
 */
export interface FakePreviewStream {
  response: Response;
  frame(bytes?: number[], mime?: string): void;
  /** Push a frame split across two network chunks. */
  splitFrame(bytes?: number[]): void;
  end(): void;
  aborted: boolean;
}

const enc = new TextEncoder();
const JPEG = [0xff, 0xd8, 1, 2, 3, 0xff, 0xd9];

function part(bytes: number[], mime: string): Uint8Array {
  const head = enc.encode(`--peeksee-frame\r\nContent-Type: ${mime}\r\nContent-Length: ${bytes.length}\r\n\r\n`);
  const out = new Uint8Array(head.length + bytes.length + 2);
  out.set(head, 0);
  out.set(bytes, head.length);
  out.set([13, 10], head.length + bytes.length);
  return out;
}

export function fakePreviewStream(signal?: AbortSignal | null): FakePreviewStream {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
  });
  const stream: FakePreviewStream = {
    response: new Response(body, { status: 200, headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=peeksee-frame' } }),
    aborted: false,
    frame(bytes = JPEG, mime = 'image/jpeg') {
      if (!closed) ctrl.enqueue(part(bytes, mime));
    },
    splitFrame(bytes = JPEG) {
      if (closed) return;
      const p = part(bytes, 'image/jpeg');
      const cut = Math.floor(p.length / 2) + 3;
      ctrl.enqueue(p.slice(0, cut));
      ctrl.enqueue(p.slice(cut));
    },
    end() {
      if (closed) return;
      closed = true;
      ctrl.close();
    },
  };
  signal?.addEventListener('abort', () => {
    stream.aborted = true;
    if (closed) return;
    closed = true;
    try {
      ctrl.error(new DOMException('The operation was aborted.', 'AbortError'));
    } catch {
      /* already closed */
    }
  });
  return stream;
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

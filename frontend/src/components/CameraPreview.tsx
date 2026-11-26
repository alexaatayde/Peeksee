import { useEffect, useRef, useState } from 'react';
import type { CameraPreview as Preview } from '../lib/camera';

/**
 * Renders a camera source's live view inside the wizard's round viewport:
 * the unit camera's latest live frame, the webcam's own <video> element (the
 * one frames are captured from), or a test image. A unit-camera stream with
 * no current frame (starting, frozen, dropped, capturing) renders nothing —
 * a stale picture is never shown as live video.
 */
export function CameraPreview({ preview, className }: { preview: Preview | null; className: string }) {
  const holder = useRef<HTMLDivElement | null>(null);
  const video = preview?.type === 'video' ? preview.element : null;

  useEffect(() => {
    if (!video || !holder.current) return;
    video.className = className;
    video.setAttribute('aria-label', 'Live webcam preview');
    holder.current.appendChild(video);
    void video.play().catch(() => undefined);
    return () => {
      video.remove();
    };
  }, [video, className]);

  if (!preview) return null;
  if (preview.type === 'video') return <div ref={holder} className="w-full h-full" />;
  if (preview.type === 'image') return <img alt="Test image (development camera source)" className={className} src={preview.url} />;
  // Stream health (frozen / dropped / reconnecting) is tracked by the device
  // source itself; one undecodable frame is simply replaced by the next.
  return <StreamFrame subscribe={preview.subscribe} className={className} />;
}

function StreamFrame({
  subscribe,
  className,
}: {
  subscribe: (listener: (frameUrl: string | null) => void) => () => void;
  className: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => subscribe(setSrc), [subscribe]);
  if (!src) return null;
  return <img alt="Live fundus camera preview" className={className} src={src} />;
}

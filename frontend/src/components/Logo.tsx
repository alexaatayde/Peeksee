/**
 * Shared PeekSee logo — renders the official wordmark SVG
 * (docs/assets/peeksee_logo (2).svg, served from /public as
 * logo_peeksee_wordmark.svg) directly. The SVG file itself is never recreated
 * or converted; sizing is controlled per call site via `className` (set the
 * height, keep `w-auto`) so the ~4.7:1 aspect ratio is preserved everywhere.
 * `src` lets a caller opt into a different official variant.
 */
export function Logo({
  className = 'h-10 w-auto',
  alt = 'Peeksee Logo',
  src = '/logo_peeksee_wordmark.svg',
}: {
  className?: string;
  alt?: string;
  src?: string;
}) {
  return <img alt={alt} className={`object-contain ${className}`} src={src} />;
}

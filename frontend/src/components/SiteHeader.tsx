import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Logo } from './Logo';

/** Shared horizontal container so every band (header, hero, portals, footer) aligns to the same edges. */
export const SITE_CONTAINER = 'w-full max-w-screen-2xl mx-auto px-4 sm:px-6 lg:px-8';

/**
 * Public site header shared by the landing page and the portal (auth) pages:
 * sticky translucent bar, wordmark on the left, actions on the right. The
 * row is a fixed 69px (70px with the border) so the bar is the same height on
 * every page. `brandExtra` renders after the logo (e.g. the portal crumb).
 */
export function SiteHeader({ brandExtra, children }: { brandExtra?: ReactNode; children: ReactNode }) {
  return (
    <header className="w-full bg-white/80 backdrop-blur-md border-b border-slate-200/80 sticky top-0 z-50">
      <div className={`${SITE_CONTAINER} h-[69px] flex items-center justify-between gap-3`}>
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <Link to="/" className="flex items-center shrink-0" aria-label="Peeksee home">
            {/* Wide wordmark (~4.7:1): sized by height so it fits beside the actions down to 360px wide */}
            <Logo className="h-[23.4px] sm:h-[36.4px] w-auto" />
          </Link>
          {brandExtra}
        </div>
        <div className="flex items-center gap-4 shrink-0 min-h-[44px]">{children}</div>
      </div>
    </header>
  );
}

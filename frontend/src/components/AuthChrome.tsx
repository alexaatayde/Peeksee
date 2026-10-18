import { Link } from 'react-router-dom';
import type { ReactNode } from 'react';
import { SITE_CONTAINER, SiteHeader } from './SiteHeader';

/** Text that turns bold on parent `group` hover without changing width: an
 *  invisible bold copy in the same grid cell reserves the bold width up front. */
function HoverBoldText({ text, className = 'inline-grid' }: { text: string; className?: string }) {
  return (
    <span className={className}>
      <span className="col-start-1 row-start-1 group-hover:font-bold">{text}</span>
      <span className="col-start-1 row-start-1 font-bold invisible" aria-hidden>
        {text}
      </span>
    </span>
  );
}

/** Stitch auth-page chrome: header with portal breadcrumb + centered card + footer. */
export function AuthChrome({ portal, children }: { portal: string; children: ReactNode }) {
  return (
    <div className="min-h-screen bg-[#f8f9ff] text-[#0b1c30] antialiased flex flex-col justify-between">
      {/* Top Navigation Header — same layout and text size (15.6px, all breakpoints) as the landing page header. */}
      <SiteHeader
        brandExtra={
          <>
            <span className="text-[15.6px] text-slate-400 font-light" aria-hidden>
              /
            </span>
            <span className="text-[15.6px] text-slate-600 font-medium truncate">{portal} Portal</span>
          </>
        }
      >
        <Link
          to="/"
          aria-label="Back to Portal Selection"
          className="group inline-flex items-center gap-1.5 min-h-[44px] text-[15.6px] text-slate-600 hover:text-[#185699] transition-colors font-medium whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[18px] shrink-0" aria-hidden>
            arrow_back
          </span>
          {/* Short label on phones; full label from sm up */}
          <HoverBoldText className="inline-grid sm:hidden" text="Back" />
          <HoverBoldText className="hidden sm:inline-grid" text="Back to Portal Selection" />
        </Link>
      </SiteHeader>

      {/* Main Canvas */}
      <main className="w-full flex-1 flex items-center justify-center px-4 py-8">{children}</main>

      {/* Compliance Footer */}
      <footer className="bg-[#f8f9ff] border-t border-slate-200/40 w-full py-4 mt-auto">
        <div className={`${SITE_CONTAINER} flex items-center text-xs text-slate-500 justify-center`}>
          <p className="text-center">© 2026 Peeksee. All rights reserved.</p>
        </div>
      </footer>
    </div>
  );
}

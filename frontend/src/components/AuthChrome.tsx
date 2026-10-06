import { Link } from 'react-router-dom';
import type { ReactNode } from 'react';
import { mockLabels, useMeta } from '../stores/meta';

/** Stitch auth-page chrome: header with portal breadcrumb + centered card + footer. */
export function AuthChrome({ portal, children }: { portal: string; children: ReactNode }) {
  const modes = useMeta((s) => s.modes);
  const labels = mockLabels(modes);

  return (
    <div className="min-h-screen bg-[#f8f9ff] text-[#0b1c30] antialiased flex flex-col justify-between">
      {/* Top Navigation Header */}
      <header className="bg-white/80 backdrop-blur-md border-b border-slate-200/50 w-full sticky top-0 z-50">
        <div className="flex justify-between items-center w-full px-6 py-3.5 max-w-6xl mx-auto">
          <div className="flex items-center gap-3">
            <Link to="/" className="flex items-center gap-2.5" aria-label="Peeksee home">
              <img alt="Peeksee Logo" className="w-auto object-contain h-12" src="/logo_peeksee.svg" />
            </Link>
            <span className="text-slate-400 font-light">/</span>
            <span className="text-xs text-slate-600 font-medium">{portal} Portal</span>
          </div>
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-xs text-slate-600 hover:text-[#185699] transition-colors font-medium"
          >
            <span className="material-symbols-outlined text-[16px]">arrow_back</span>
            <span className="">Back to Portal Selection</span>
          </Link>
        </div>
      </header>

      {/* Main Canvas */}
      <main className="w-full flex-1 flex items-center justify-center px-4 py-8">{children}</main>

      {/* Compliance Footer */}
      <footer className="bg-[#f8f9ff] border-t border-slate-200/40 w-full py-4 mt-auto">
        <div className="flex flex-col sm:flex-row items-center w-full px-6 max-w-6xl mx-auto gap-2.5 text-xs text-slate-500 justify-center">
          <p className="text-center">© 2026 Peeksee. All rights reserved.</p>
          {labels.length > 0 && (
            <p className="text-center text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-3 py-1">
              {labels.join(' · ')}
            </p>
          )}
        </div>
      </footer>
    </div>
  );
}

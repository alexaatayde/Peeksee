/** Honest empty state in the Stitch visual language for sections that are not
 *  built yet. Real routes, real navigation — no fake content. */
export function Placeholder({ title, phase, description }: { title: string; phase: string; description: string }) {
  return (
    <div className="mx-auto w-full max-w-7xl">
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6">
        <div className="pb-3 border-b border-slate-100 flex items-center justify-between">
          <h2 className="text-base font-bold tracking-tight text-slate-900">{title}</h2>
          <span className="px-2.5 py-1 text-[11px] font-bold rounded-full bg-sky-100 text-sky-800">{phase}</span>
        </div>
        <div className="mt-6 py-10 flex flex-col items-center justify-center text-center gap-2">
          <span className="material-symbols-outlined text-slate-300" style={{ fontSize: 56 }}>
            hourglass_top
          </span>
          <p className="text-sm font-semibold text-slate-700">Nothing here yet</p>
          <p className="text-xs text-slate-500 max-w-md leading-relaxed">{description}</p>
        </div>
      </div>
    </div>
  );
}

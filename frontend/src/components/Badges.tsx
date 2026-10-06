/** Status badges in the Stitch visual language (dot + pill). */

const STYLES: Record<string, { wrap: string; dot: string }> = {
  // patients
  pending: { wrap: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500 animate-pulse' },
  active: { wrap: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  verified: { wrap: 'bg-sky-50 text-sky-700 border-sky-200', dot: 'bg-sky-600' },
  archived: { wrap: 'bg-slate-100 text-slate-600 border-slate-200', dot: 'bg-slate-400' },
  // screenings
  in_progress: { wrap: 'bg-sky-50 text-sky-700 border-sky-200', dot: 'bg-sky-600 animate-pulse' },
  captured: { wrap: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500' },
  completed: { wrap: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  cancelled: { wrap: 'bg-slate-100 text-slate-600 border-slate-200', dot: 'bg-slate-400' },
  // users
  disabled: { wrap: 'bg-slate-100 text-slate-600 border-slate-200', dot: 'bg-slate-400' },
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const style = STYLES[status] ?? STYLES.pending;
  return (
    <span className={`inline-flex items-center justify-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-medium border leading-none ${style.wrap}`}>
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${style.dot}`} />
      {label ?? status.replace('_', ' ')}
    </span>
  );
}

export function CountPill({ children }: { children: React.ReactNode }) {
  return (
    <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-semibold text-slate-500 bg-slate-100">{children}</span>
  );
}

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
  pending_review: { wrap: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500' },
  released: { wrap: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  // legacy: screenings were 'completed' before the release workflow (migration 009)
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

const SYNC_STYLES: Record<string, string> = {
  synced: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  pending: 'bg-amber-50 text-amber-800 border-amber-200',
  local: 'bg-sky-50 text-sky-700 border-sky-200',
};

/** Offline-policy sync label: Local (only on this device) / Synced /
 *  Pending (queued write awaiting sync). */
export function SyncBadge({ state, title }: { state: 'local' | 'synced' | 'pending'; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-semibold border leading-none ${SYNC_STYLES[state]}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${state === 'pending' ? 'bg-amber-500 animate-pulse' : state === 'local' ? 'bg-sky-500' : 'bg-emerald-500'}`} />
      {state === 'local' ? 'Local' : state === 'synced' ? 'Synced' : 'Pending'}
    </span>
  );
}

/** Last-write-wins conflict flag (policy): a newer server edit blocked the
 *  offline write — surfaced for review, never silently dropped. */
export function ConflictChip({ note }: { note?: string }) {
  return (
    <span
      title={note ?? 'This record changed on the server after your offline edit. Review before saving again.'}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-semibold border leading-none bg-rose-50 text-rose-700 border-rose-200"
    >
      <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
      Conflict
    </span>
  );
}

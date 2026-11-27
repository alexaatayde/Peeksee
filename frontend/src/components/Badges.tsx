/** Status badges in the portal style (rounded pill, dot + label). Tailwind
 *  classes, so they also render inside modals portaled outside `.app`.
 *  Colours keep their meaning: green done, amber needs attention, blue in
 *  progress, grey closed, red alert. */

const TONE = {
  ok: 'bg-[#E2EDD6] text-[#3B5E1C]',
  warn: 'bg-[#FFF0C7] text-[#6B4A00]',
  info: 'bg-[#E3ECF8] text-[#123A6B]',
  mute: 'bg-[#EEF2F7] text-[#4A6488]',
  alert: 'bg-[#FDE4E1] text-[#9B1C1C]',
} as const;

const STYLES: Record<string, { tone: keyof typeof TONE; pulse?: boolean }> = {
  // patients
  pending: { tone: 'warn', pulse: true },
  active: { tone: 'ok' },
  verified: { tone: 'info' },
  archived: { tone: 'mute' },
  // screenings
  in_progress: { tone: 'info', pulse: true },
  captured: { tone: 'warn' },
  analyzed: { tone: 'warn' },
  pending_review: { tone: 'warn' },
  released: { tone: 'ok' },
  // legacy: screenings were 'completed' before the release workflow (migration 009)
  completed: { tone: 'ok' },
  cancelled: { tone: 'mute' },
  // users
  disabled: { tone: 'mute' },
};

const PILL = 'inline-flex items-center gap-1.5 min-h-[26px] px-2.5 rounded-full text-xs font-medium leading-none whitespace-nowrap';

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const style = STYLES[status] ?? STYLES.pending;
  return (
    <span className={`${PILL} ${TONE[style.tone]} ${label ? '' : 'capitalize'}`}>
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 bg-current ${style.pulse ? 'animate-pulse motion-reduce:animate-none' : ''}`} />
      {label ?? status.replace('_', ' ')}
    </span>
  );
}

export function CountPill({ children }: { children: React.ReactNode }) {
  return <span className="ml-1 px-2 py-0.5 rounded-full text-xs font-medium text-[#123A6B] bg-[#E3ECF8]">{children}</span>;
}

const SYNC_TONE: Record<string, keyof typeof TONE> = { synced: 'ok', pending: 'warn', local: 'info' };

/** Offline-policy sync label: Local (only on this device) / Synced /
 *  Pending (queued write awaiting sync). */
export function SyncBadge({ state, title }: { state: 'local' | 'synced' | 'pending'; title?: string }) {
  return (
    <span title={title} className={`${PILL} ${TONE[SYNC_TONE[state]]}`}>
      <span className={`w-1.5 h-1.5 rounded-full bg-current ${state === 'pending' ? 'animate-pulse motion-reduce:animate-none' : ''}`} />
      {state === 'local' ? 'Local' : state === 'synced' ? 'Synced' : 'Pending'}
    </span>
  );
}

/** Conflict flag (policy): a newer server edit blocked the
 *  offline write — surfaced for review, never silently dropped. */
export function ConflictChip({ note }: { note?: string }) {
  return (
    <span
      title={note ?? 'This record changed on the server after your offline edit. Review before saving again.'}
      className={`${PILL} ${TONE.alert}`}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-current" />
      Conflict
    </span>
  );
}

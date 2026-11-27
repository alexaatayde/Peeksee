import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { IcInfo, IcWarn } from './icons';

/** Reusable SuperAdmin portal building blocks (classes from styles/admin.css). */

export function PageTop({ crumb, title, sub, action }: { crumb: string; title: string; sub?: ReactNode; action?: ReactNode }) {
  return (
    <div className="top">
      <div>
        <p className="crumb">{crumb}</p>
        <h1 className="h1">{title}</h1>
        {sub && <p className="sub">{sub}</p>}
      </div>
      {action}
    </div>
  );
}

export function Panel({ labelledBy, className = 'panel', style, children }: {
  labelledBy?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <section className={className} aria-labelledby={labelledBy} style={style}>
      {children}
    </section>
  );
}

export function PanelHeader({ id, icon, orange, title, children }: {
  id?: string;
  icon?: ReactNode;
  orange?: boolean;
  title: string;
  /** Right side: a .more link, filter chips… */
  children?: ReactNode;
}) {
  return (
    <div className="ph">
      {icon && <span className={orange ? 'ph-i or' : 'ph-i'}>{icon}</span>}
      <h2 className="pt" id={id}>
        {title}
      </h2>
      {children}
    </div>
  );
}

export function Kpi({ label, value, sub }: { label: string; value: ReactNode; sub: ReactNode }) {
  return (
    <div className="kpi">
      <span className="kpi-l">{label}</span>
      <span className="kpi-v">{value}</span>
      <span className="kpi-s">{sub}</span>
    </div>
  );
}

export type BadgeTone = 'on' | 'off' | 'warn' | 'neu';

export function Badge({ tone, children }: { tone: BadgeTone; children: ReactNode }) {
  return <span className={`bd b-${tone}`}>{children}</span>;
}

/** `.tbl` row-card table. `columns` is the CSS grid template shared by the
 *  header and every row; wrap rows in <TableRow>. */
export function DataTable({ columns, headers, minWidth, children }: {
  columns: string;
  headers: ReactNode[];
  minWidth: number;
  children: ReactNode;
}) {
  return (
    <div className="tw">
      <div className="tbl" style={{ minWidth }}>
        <div className="tr h" style={{ gridTemplateColumns: columns }} role="presentation">
          {headers.map((h, i) => (
            <span key={i}>{h}</span>
          ))}
        </div>
        {children}
      </div>
    </div>
  );
}

export function TableRow({ columns, style, children }: { columns: string; style?: CSSProperties; children: ReactNode }) {
  return (
    <div className="tr r" style={{ gridTemplateColumns: columns, ...style }}>
      {children}
    </div>
  );
}

export function FilterChips<T extends string>({ label, options, value, onChange }: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="chips" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          className={o.value === value ? 'fchip on' : 'fchip'}
          type="button"
          onClick={() => onChange(o.value)}
          aria-pressed={o.value === value}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      className={on ? 'tg on' : 'tg'}
      type="button"
      onClick={() => onChange(!on)}
      aria-pressed={on}
      aria-label={label}
      disabled={disabled}
    />
  );
}

/** A `.sw` row: title + hint on the left, a toggle on the right. */
export function SwitchRow({ title, hint, on, onChange }: { title: string; hint: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="sw">
      <span>
        <span className="t1" style={{ display: 'block' }}>
          {title}
        </span>
        <span className="t2">{hint}</span>
      </span>
      <Toggle on={on} onChange={onChange} label={title} />
    </div>
  );
}

export function Field({ label, hint, error, full, children, htmlFor }: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  full?: boolean;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className={full ? 'fld full' : 'fld'}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {error ? (
        <span className="hint" role="alert" style={{ color: '#9E3A0C' }}>
          {error}
        </span>
      ) : (
        hint && <span className="hint">{hint}</span>
      )}
    </div>
  );
}

export function Note({ tone = 'orange', icon, children, role }: {
  tone?: 'orange' | 'blue';
  icon?: ReactNode;
  role?: 'alert' | 'status';
  children: ReactNode;
}) {
  return (
    <div className={tone === 'blue' ? 'note blue' : 'note'} role={role}>
      <span style={{ flex: 'none', marginTop: 1, display: 'inline-flex' }}>{icon ?? (tone === 'blue' ? <IcInfo /> : <IcWarn />)}</span>
      <span>{children}</span>
    </div>
  );
}

export function ProgressBar({ percent, label }: { percent: number; label: string }) {
  const clamped = Math.max(0, Math.min(100, percent));
  // Anything above zero stays visible as a sliver.
  const width = clamped > 0 && clamped < 1 ? 1 : clamped;
  return (
    <div className="bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)}>
      <span style={{ width: `${width}%` }} />
    </div>
  );
}

/**
 * `.ov` + `.modal` dialog. Escape closes; focus moves into the dialog on open
 * and back to the opener on close. `title` renders the standard header
 * (icon, title, close button); omit it and pass `labelledBy` to build your own.
 */
export function Modal({ title, icon, onClose, children, labelledBy, wide }: {
  title?: string;
  icon?: ReactNode;
  onClose: () => void;
  labelledBy?: string;
  /** Wider (640px) and scrolls inside the viewport (hw.css `.modal.wide`). */
  wide?: boolean;
  children: ReactNode;
}) {
  const autoId = useId();
  const headingId = labelledBy ?? `${autoId}-h`;
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('button:not([disabled]), input, select, textarea, a[href]');
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      opener?.focus?.();
    };
  }, []);

  return (
    <div className="ov" role="dialog" aria-modal="true" aria-labelledby={headingId}>
      <div className={wide ? 'modal wide' : 'modal'} ref={ref}>
        {title && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            {icon && <span className="ph-i or">{icon}</span>}
            <h2 className="pt" id={headingId} style={{ fontSize: 20, fontWeight: 600 }}>
              {title}
            </h2>
            <button className="kb" type="button" aria-label="Close" onClick={onClose}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

/** `.drop` file picker: click to browse or drop a file on it. */
export function DropZone({ accept, icon, title, hint, onFile, disabled }: {
  accept: string;
  icon?: ReactNode;
  title: ReactNode;
  hint: ReactNode;
  onFile: (file: File) => void;
  disabled?: boolean;
}) {
  return (
    <label
      className="drop"
      style={disabled ? { opacity: 0.6, cursor: 'not-allowed' } : { cursor: 'pointer' }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer.files?.[0];
        if (file && !disabled) onFile(file);
      }}
    >
      {icon}
      <span className="t1" style={{ color: '#0B2545' }}>
        {title}
      </span>
      <span className="t2">{hint}</span>
      <input
        type="file"
        accept={accept}
        style={{ display: 'none' }}
        disabled={disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}
      />
    </label>
  );
}

/* --------------------------------------------------------------- format --- */

export const ROLE_LABELS: Record<string, string> = {
  superadmin: 'SuperAdmin',
  admin: 'Admin',
  healthworker: 'Health Worker',
  patient: 'Patient',
};

export function roleLabel(role: string | null | undefined): string {
  return role ? (ROLE_LABELS[role] ?? role) : '';
}

export function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

/** SQLite `datetime('now')` values are UTC without a zone ("2026-10-31 10:00:00"). */
export function parseServerTime(value: string): Date {
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(value)) return new Date(value);
  return new Date(`${value.replace(' ', 'T')}Z`);
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const fullDayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** "12:41 PM" today, otherwise "Oct 31, 4:10 PM" (activity rows). */
export function formatActivityTime(value: string, now = new Date()): string {
  const d = parseServerTime(value);
  return sameDay(d, now) ? timeFmt.format(d) : `${dayFmt.format(d)}, ${timeFmt.format(d)}`;
}

/** "Today, 1:02 PM" or "Oct 31, 4:10 PM" (last login). */
export function formatLastLogin(value: string | null, now = new Date()): string {
  if (!value) return 'Never';
  const d = parseServerTime(value);
  return sameDay(d, now) ? `Today, ${timeFmt.format(d)}` : `${dayFmt.format(d)}, ${timeFmt.format(d)}`;
}

/** "Oct 31, 2026" (account created). */
export function formatDate(value: string): string {
  return fullDayFmt.format(parseServerTime(value));
}

/** Debounced copy of a value (search boxes). */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** "Oct 31, 2026 · 6:00 PM" (last backup). */
export function formatDateTime(value: string): string {
  const d = parseServerTime(value);
  return `${fullDayFmt.format(d)} · ${timeFmt.format(d)}`;
}

/** "Nov 2 · 1:02 PM" (Activity Logs). */
export function formatLogTime(value: string): string {
  const d = parseServerTime(value);
  return `${dayFmt.format(d)} · ${timeFmt.format(d)}`;
}

/** "1:02 PM" today, "Yesterday", otherwise "Oct 31" (Sessions → Signed in). */
export function formatSince(value: string, now = new Date()): string {
  const d = parseServerTime(value);
  if (sameDay(d, now)) return timeFmt.format(d);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return sameDay(d, yesterday) ? 'Yesterday' : dayFmt.format(d);
}

/** "Now", "2 min ago", "3 hr ago", then "Oct 31" (Sessions → Last seen). */
export function formatAgo(value: string | null, now = new Date()): string {
  if (!value) return '—';
  const minutes = Math.floor((now.getTime() - parseServerTime(value).getTime()) / 60_000);
  if (minutes < 1) return 'Now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  return dayFmt.format(parseServerTime(value));
}

export const PORTAL_LABELS: Record<string, string> = { admin: 'Admin', healthworker: 'Health Worker', patient: 'Patient' };

/** Field errors from a 400 VALIDATION response (zod flatten()). */
export function fieldErrorsOf(details: unknown): Record<string, string> {
  const fields = (details as { fieldErrors?: Record<string, string[]> } | undefined)?.fieldErrors ?? {};
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v[0] ?? 'Invalid value']));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const rounded = value >= 10 || unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

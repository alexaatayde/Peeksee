/** Patient portal building blocks (HANDOFF §3). Values match the reference
 *  screens; colours come from the --pk-* tokens. */
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { AppointmentStatus } from '../../lib/patientTypes';
import { initialsOf } from '../../lib/patientFormat';
import { IconChevronLeft, IconChevronRight } from './icons';

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

/* ------------------------------------------------------------ PrimaryCTA --- */

type CtaSize = 'lg' | 'md';

const CTA_SIZE: Record<CtaSize, { box: string; circle: string }> = {
  // 56px pill, 46px circle (Dashboard, Appointments, Book, Settings)
  lg: { box: 'min-h-[56px] gap-4 py-[5px] pr-[5px] pl-6', circle: 'w-[46px] h-[46px]' },
  // 52px pill, 44px circle (Report Viewer)
  md: { box: 'min-h-[52px] gap-3.5 py-1 pr-1 pl-[22px]', circle: 'w-11 h-11' },
};

const CTA_ON =
  'bg-[linear-gradient(90deg,var(--pk-accent-from),var(--pk-accent))] text-pk-ink shadow-pk-cta hover:brightness-[.97] cursor-pointer';
const CTA_OFF = 'bg-pk-border-panel text-pk-muted cursor-not-allowed';

interface CtaProps {
  children: ReactNode;
  icon: ReactNode;
  size?: CtaSize;
  /** Grey and inert (e.g. no slot picked, or Patient ID still pending). */
  disabled?: boolean;
  /** Router link target. */
  to?: string;
  /** Plain link (file download). */
  href?: string;
  type?: 'button' | 'submit';
  onClick?: () => void;
  busy?: boolean;
  className?: string;
  circleClassName?: string;
  'aria-describedby'?: string;
}

/** The one orange action per screen. Ink text, never white. */
export function PrimaryCTA({
  children,
  icon,
  size = 'lg',
  disabled,
  to,
  href,
  type = 'button',
  onClick,
  busy,
  className,
  circleClassName,
  ...aria
}: CtaProps) {
  const s = CTA_SIZE[size];
  const cls = cx(
    'inline-flex items-center rounded-full border-0 font-semibold text-[15px] no-underline whitespace-nowrap',
    s.box,
    disabled ? CTA_OFF : CTA_ON,
    className,
  );
  const inner = (
    <>
      {children}
      <span className={cx('rounded-full bg-white flex items-center justify-center text-pk-ink flex-none', s.circle, circleClassName)}>
        {icon}
      </span>
    </>
  );
  if (!disabled && to) {
    return (
      <Link to={to} className={cls} {...aria}>
        {inner}
      </Link>
    );
  }
  if (!disabled && href) {
    return (
      <a href={href} className={cls} {...aria}>
        {inner}
      </a>
    );
  }
  return (
    <button type={type} className={cls} disabled={disabled || busy} aria-busy={busy || undefined} onClick={onClick} {...aria}>
      {inner}
    </button>
  );
}

/* --------------------------------------------------------------- Buttons --- */

/** Navy "dark" button (destructive / secondary strong). */
export function DarkButton({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        'min-h-[52px] px-[26px] rounded-full border-0 bg-pk-navy text-white font-semibold text-[15px] cursor-pointer hover:bg-pk-ink disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
    />
  );
}

/** White "light" button. */
export function LightButton({ className, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        'min-h-[52px] px-[26px] rounded-full border border-pk-border-active bg-white text-pk-ink font-semibold text-[15px] cursor-pointer hover:bg-pk-fill disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
    />
  );
}

/** 44px (sm) / 48px round white icon button. */
export function RoundButton({
  label,
  size = 'sm',
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; size?: 'sm' | 'md' }) {
  return (
    <button
      type="button"
      aria-label={label}
      {...props}
      className={cx(
        'rounded-full border border-pk-border-ctrl bg-white text-pk-ink inline-flex items-center justify-center cursor-pointer relative flex-none hover:bg-pk-fill',
        size === 'sm' ? 'w-11 h-11' : 'w-12 h-12',
        className,
      )}
    >
      {children}
    </button>
  );
}

/** ‹ Month YYYY › header used by both calendars. */
export function MonthNav({
  label,
  onPrev,
  onNext,
  className,
}: {
  label: string;
  onPrev: () => void;
  onNext: () => void;
  className?: string;
}) {
  return (
    <div className={cx('flex items-center justify-between', className)}>
      <RoundButton label="Previous month" onClick={onPrev}>
        <IconChevronLeft />
      </RoundButton>
      <span className="text-[17px] font-medium tracking-[-0.01em]" aria-live="polite">
        {label}
      </span>
      <RoundButton label="Next month" onClick={onNext}>
        <IconChevronRight width={2.2} />
      </RoundButton>
    </div>
  );
}

/* ---------------------------------------------------------------- Panels --- */

/** Outlined (surface + 1.5px border) or filled (--pk-fill) panel, radius 28. */
export function Panel({
  variant = 'outlined',
  as: Tag = 'section',
  className,
  children,
  ...rest
}: {
  variant?: 'outlined' | 'filled';
  as?: 'section' | 'main' | 'aside' | 'div' | 'form';
  className?: string;
  children: ReactNode;
} & Record<string, unknown>) {
  return (
    <Tag
      {...rest}
      className={cx(
        'rounded-pk-panel',
        variant === 'outlined' ? 'bg-pk-surface border-[1.5px] border-pk-border-panel' : 'bg-pk-fill',
        className ?? 'p-6',
      )}
    >
      {children}
    </Tag>
  );
}

/** Round tinted icon (panel headers). */
export function IconCircle({
  children,
  size = 44,
  tone = 'accent',
  bg = 'tint',
}: {
  children: ReactNode;
  size?: 36 | 40 | 44;
  tone?: 'accent' | 'link';
  bg?: 'tint' | 'white';
}) {
  return (
    <span
      className={cx(
        'rounded-full flex items-center justify-center flex-none',
        size === 36 ? 'w-9 h-9' : size === 40 ? 'w-10 h-10' : 'w-11 h-11',
        tone === 'accent' ? 'text-pk-accent-icon' : 'text-pk-link',
        bg === 'tint' ? 'bg-pk-tint' : 'bg-white',
      )}
    >
      {children}
    </span>
  );
}

/** Icon · title · (subtitle) · right-aligned extra. */
export function PanelHeader({
  icon,
  title,
  titleId,
  subtitle,
  right,
  className = 'mb-5',
}: {
  icon: ReactNode;
  title: string;
  titleId: string;
  subtitle?: string;
  right?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('flex flex-wrap items-center gap-3', className)}>
      {icon}
      {subtitle ? (
        <div className="flex-1 min-w-[200px]">
          <h2 id={titleId} className="m-0 text-[17px] font-medium tracking-[-0.01em]">
            {title}
          </h2>
          <p className="mt-0.5 mb-0 text-sm text-pk-muted">{subtitle}</p>
        </div>
      ) : (
        <h2 id={titleId} className="m-0 text-[17px] font-medium tracking-[-0.01em] flex-1">
          {title}
        </h2>
      )}
      {right}
    </div>
  );
}

/** "View all ›" style link (44px hit area). */
export function MoreLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className="inline-flex items-center gap-1 min-h-[44px] text-sm font-medium text-pk-link no-underline hover:text-pk-navy"
    >
      {children}
      <IconChevronRight />
    </Link>
  );
}

/** White inner card (rows, form groups). */
export function InnerCard({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cx('bg-white border border-pk-border rounded-pk-card', className)}>{children}</div>;
}

export function Divider() {
  return <div className="h-px bg-pk-tint my-5" />;
}

/* ------------------------------------------------------------ Chips/tags --- */

export function Chip({ children, tone = 'hover' }: { children: ReactNode; tone?: 'hover' | 'white' }) {
  return (
    <span
      className={cx(
        'inline-flex items-center min-h-[32px] px-3.5 rounded-full text-[13px] font-medium text-pk-ink whitespace-nowrap',
        tone === 'hover' ? 'bg-pk-hover' : 'bg-white',
      )}
    >
      {children}
    </span>
  );
}

/** "Step 1" chip on the booking panels. */
export function StepChip({ children, tone = 'hover' }: { children: ReactNode; tone?: 'hover' | 'white' }) {
  return (
    <span
      className={cx(
        'inline-flex items-center min-h-[32px] px-3 rounded-full text-[13px] font-medium',
        tone === 'hover' ? 'bg-pk-hover' : 'bg-white',
      )}
    >
      {children}
    </span>
  );
}

const CHIP_ACTION =
  'group inline-flex items-center min-h-[44px] justify-self-start border-0 bg-transparent p-0 cursor-pointer no-underline';
const CHIP_ACTION_INNER =
  'inline-flex items-center min-h-[32px] px-3.5 rounded-full bg-pk-hover text-[13px] font-medium text-pk-ink whitespace-nowrap group-hover:bg-[#D3E0F2]';

/** "View details" chip as a link (44px hit area). */
export function ChipLink({ to, label, children }: { to: string; label: string; children: ReactNode }) {
  return (
    <Link to={to} aria-label={label} className={CHIP_ACTION}>
      <span className={CHIP_ACTION_INNER}>{children}</span>
    </Link>
  );
}

/** "View details" chip as a button (opens a modal). */
export function ChipButton({ onClick, label, children }: { onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} className={CHIP_ACTION}>
      <span className={CHIP_ACTION_INNER}>{children}</span>
    </button>
  );
}

/* ----------------------------------------------------------- StatusBadge --- */

export type BadgeVariant = AppointmentStatus | 'referral' | 'pending_results' | 'pending_id';

export const BADGE_STYLES: Record<BadgeVariant, { label: string; bg: string; fg: string }> = {
  confirmed: { label: 'Confirmed', bg: 'var(--pk-st-confirmed-bg)', fg: 'var(--pk-st-confirmed-fg)' },
  pending: { label: 'Pending', bg: 'var(--pk-st-pending-bg)', fg: 'var(--pk-st-pending-fg)' },
  cancelled: { label: 'Cancelled', bg: 'var(--pk-st-cancelled-bg)', fg: 'var(--pk-st-cancelled-fg)' },
  // Backend `declined` = "Not Available" in the patient portal.
  declined: { label: 'Not Available', bg: 'var(--pk-st-na-bg)', fg: 'var(--pk-st-na-fg)' },
  completed: { label: 'Completed', bg: 'var(--pk-st-completed-bg)', fg: 'var(--pk-st-completed-fg)' },
  // P7: the clinic recorded that the patient did not attend a confirmed visit.
  no_show: { label: 'No-Show', bg: 'var(--pk-st-cancelled-bg)', fg: 'var(--pk-st-cancelled-fg)' },
  referral: { label: 'Referral Needed', bg: 'var(--pk-st-referral-bg)', fg: 'var(--pk-st-referral-fg)' },
  pending_results: { label: 'Pending Results', bg: 'var(--pk-st-pending-bg)', fg: 'var(--pk-st-pending-fg)' },
  pending_id: { label: 'Pending', bg: 'var(--pk-st-pending-bg)', fg: 'var(--pk-st-pending-fg)' },
};

/** Pill with a leading dot, so status never relies on colour alone. */
export function StatusBadge({ variant, size = 28 }: { variant: BadgeVariant; size?: 26 | 28 }) {
  const s = BADGE_STYLES[variant];
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full text-xs font-medium whitespace-nowrap',
        "before:content-[''] before:w-1.5 before:h-1.5 before:rounded-full before:bg-current",
        size === 26 ? 'min-h-[26px] px-2.5' : 'min-h-[28px] px-[11px]',
      )}
      style={{ background: s.bg, color: s.fg }}
    >
      {s.label}
    </span>
  );
}

/** Patient ID value, or a Pending badge while it is being issued. */
export function PatientIdValue({ id }: { id: string | null }) {
  return id ? <>{id}</> : <StatusBadge variant="pending_id" />;
}

/* --------------------------------------------------------------- Avatar --- */

export function Avatar({
  name,
  size = 44,
  tone = 'blue',
  className,
}: {
  name: string;
  size?: 36 | 44 | 56 | 60;
  tone?: 'blue' | 'peach' | 'white';
  className?: string;
}) {
  const dims = { 36: 'w-9 h-9 text-xs', 44: 'w-11 h-11 text-sm', 56: 'w-14 h-14 text-[17px]', 60: 'w-[60px] h-[60px] text-lg' }[size];
  const colors = {
    blue: 'bg-[#DCE7F6] border-[#D3E0F2]',
    peach: 'bg-pk-peach border-pk-peach-border',
    white: 'bg-white border-[#D3E0F2]',
  }[tone];
  return (
    <span
      aria-hidden="true"
      className={cx('rounded-full border flex items-center justify-center font-semibold text-pk-ink flex-none', dims, colors, className)}
    >
      {initialsOf(name)}
    </span>
  );
}

/* -------------------------------------------------------------- DateTile --- */

export function DateTile({ month, day }: { month: string; day: number }) {
  return (
    <div className="w-14 h-[60px] rounded-pk-row bg-pk-fill flex flex-col items-center justify-center flex-none leading-[1.1]">
      <span className="text-[11px] font-semibold tracking-[.06em] uppercase text-pk-muted">{month}</span>
      <span className="text-[22px] font-semibold tracking-[-0.02em]">{day}</span>
    </div>
  );
}

/* ---------------------------------------------------------------- Switch --- */

export function Switch({
  checked,
  onChange,
  labelledBy,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  labelledBy: string;
  disabled?: boolean;
}) {
  return (
    // 52×30 visual; the 44px hit area comes from the padded wrapper.
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="flex-none min-h-[44px] flex items-center border-0 bg-transparent p-0 cursor-pointer disabled:cursor-not-allowed"
    >
      <span className={cx('relative block w-[52px] h-[30px] rounded-[15px]', checked ? 'bg-pk-navy' : 'bg-[#C6D5EA]')}>
        <span
          className={cx(
            'absolute top-1 w-[22px] h-[22px] rounded-full bg-white shadow-[0_1px_3px_rgba(11,37,69,.2)] transition-[left] duration-150',
            checked ? 'left-[26px]' : 'left-1',
          )}
        />
      </span>
    </button>
  );
}

/* ------------------------------------------------------------- TextInput --- */

export const INPUT_CLASS =
  'w-full max-w-[380px] min-h-[48px] px-4 border border-pk-border-input rounded-pk-input text-[15px] text-pk-ink bg-pk-bg focus:outline-none focus:border-pk-ink focus:bg-white focus:shadow-[0_0_0_4px_#E3ECF8]';

/* --------------------------------------------------------------- Banners --- */

/** Green confirmation (role=status). */
export function SuccessBanner({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div role="status" className={cx('bg-pk-success-bg text-pk-success-fg font-medium text-sm', className ?? 'px-4 py-3 rounded-pk-row')}>
      {children}
    </div>
  );
}

/** Error message in the existing cancelled-status colours (role=alert). */
export function ErrorBanner({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="alert"
      className={cx('font-medium text-sm', className ?? 'px-4 py-3 rounded-pk-row')}
      style={{ background: 'var(--pk-st-cancelled-bg)', color: 'var(--pk-st-cancelled-fg)' }}
    >
      {children}
    </div>
  );
}

/** Label/value pair (patient info grids). */
export function Field({ label, value, valueSize = 15 }: { label: string; value: ReactNode; valueSize?: 14 | 15 }) {
  return (
    <div>
      <div className="text-[13px] text-pk-muted">{label}</div>
      <div className={cx('font-medium mt-[3px] break-words', valueSize === 14 ? 'text-sm' : 'text-[15px]')}>{value || '—'}</div>
    </div>
  );
}

/** Pulse placeholder block. */
export function Skeleton({ className }: { className: string }) {
  return <div aria-hidden="true" className={cx('animate-pulse bg-pk-fill', className)} />;
}

/** Load-failure message with Retry. */
export function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-pk-muted">
      <span>{message}</span>
      <LightButton onClick={onRetry} className="min-h-[44px] px-5 text-sm">
        Retry
      </LightButton>
    </div>
  );
}

/** Quiet empty-state line. */
export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="m-0 py-6 text-center text-sm text-pk-muted">{children}</p>;
}

/** Filled info panel (e.g. Patient ID still being issued). */
export function InfoPanel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div role="status" className={cx('bg-pk-fill text-pk-text2 text-[15px] leading-[1.5]', className ?? 'rounded-pk-panel p-6')}>
      {children}
    </div>
  );
}

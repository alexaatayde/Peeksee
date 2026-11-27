/** Patient portal icons: the Lucide-style paths from the reference screens
 *  (docs/peeksee-ui-handoff/reference), inline so no icon package is needed. */
import type { ReactNode } from 'react';

type IconProps = { size?: number; className?: string };

function Stroke({ size = 20, width = 2, children, className }: IconProps & { width?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

function Filled({ size = 18, children, className }: IconProps & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      {children}
    </svg>
  );
}

/* --- Pill nav (active item) --- */
export const IconHomeFilled = (p: IconProps) => (
  <Filled {...p}>
    <path d="M12 3 3 10v10a1 1 0 0 0 1 1h5v-6h6v6h5a1 1 0 0 0 1-1V10z" />
  </Filled>
);
export const IconReportFilled = (p: IconProps) => (
  <Filled {...p}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z" />
  </Filled>
);
export const IconCalendarFilled = (p: IconProps) => (
  <Filled {...p}>
    <path d="M8 2a1 1 0 0 1 1 1v1h6V3a1 1 0 1 1 2 0v1h1a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h1V3a1 1 0 0 1 1-1zm-3 8v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9H5z" />
  </Filled>
);
export const IconCalendarPlusFilled = (p: IconProps) => (
  <Filled {...p}>
    <path d="M8 2a1 1 0 0 1 1 1v1h6V3a1 1 0 1 1 2 0v1h1a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h1V3a1 1 0 0 1 1-1zm4 9a1 1 0 0 0-1 1v2H9a1 1 0 1 0 0 2h2v2a1 1 0 1 0 2 0v-2h2a1 1 0 1 0 0-2h-2v-2a1 1 0 0 0-1-1z" />
  </Filled>
);
export const IconSliders = (p: IconProps) => (
  <Stroke size={18} width={2.2} {...p}>
    <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
    <circle cx="16" cy="7" r="2.2" />
    <circle cx="10" cy="17" r="2.2" />
  </Stroke>
);

/* --- Header tools --- */
export const IconBell = (p: IconProps) => (
  <Stroke width={1.8} {...p}>
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </Stroke>
);
export const IconHelpCircle = ({ width = 1.8, ...p }: IconProps & { width?: number }) => (
  <Stroke width={width} {...p}>
    <circle cx="12" cy="12" r="10" />
    <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
    <path d="M12 17h.01" />
  </Stroke>
);
export const IconChevronDown = (p: IconProps) => (
  <Stroke size={18} {...p}>
    <path d="m6 9 6 6 6-6" />
  </Stroke>
);

/* --- Arrows / actions --- */
export const IconChevronRight = ({ width = 2, ...p }: IconProps & { width?: number }) => (
  <Stroke size={16} width={width} {...p}>
    <path d="m9 18 6-6-6-6" />
  </Stroke>
);
export const IconChevronLeft = ({ width = 2.2, ...p }: IconProps & { width?: number }) => (
  <Stroke size={16} width={width} {...p}>
    <path d="m15 18-6-6 6-6" />
  </Stroke>
);
export const IconArrowRight = ({ width = 2, ...p }: IconProps & { width?: number }) => (
  <Stroke width={width} {...p}>
    <path d="M5 12h14M13 6l6 6-6 6" />
  </Stroke>
);
export const IconArrowLeft = (p: IconProps) => (
  <Stroke size={16} width={2.2} {...p}>
    <path d="M19 12H5M11 18l-6-6 6-6" />
  </Stroke>
);
export const IconPlus = (p: IconProps) => (
  <Stroke width={2.2} {...p}>
    <path d="M12 5v14M5 12h14" />
  </Stroke>
);
export const IconDownload = (p: IconProps) => (
  <Stroke size={18} width={2.2} {...p}>
    <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />
  </Stroke>
);
export const IconCheck = (p: IconProps) => (
  <Stroke size={18} width={2.4} {...p}>
    <path d="m5 12 5 5L20 7" />
  </Stroke>
);
export const IconClose = (p: IconProps) => (
  <Stroke size={18} width={2.2} {...p}>
    <path d="M18 6 6 18M6 6l12 12" />
  </Stroke>
);

/* --- Panel headers --- */
export const IconCalendar = (p: IconProps) => (
  <Stroke {...p}>
    <rect x="3" y="4" width="18" height="18" rx="3" />
    <path d="M16 2v4M8 2v4M3 10h18" />
  </Stroke>
);
export const IconCalendarCheck = (p: IconProps) => (
  <Stroke {...p}>
    <rect x="3" y="4" width="18" height="18" rx="3" />
    <path d="M16 2v4M8 2v4M3 10h18" />
    <path d="m9 16 2 2 4-4" />
  </Stroke>
);
export const IconBars = (p: IconProps) => (
  <Filled size={20} {...p}>
    <rect x="4" y="11" width="3.2" height="9" rx="1.2" />
    <rect x="10.4" y="5" width="3.2" height="15" rx="1.2" />
    <rect x="16.8" y="8" width="3.2" height="12" rx="1.2" />
  </Filled>
);
export const IconUser = ({ width = 2, ...p }: IconProps & { width?: number }) => (
  <Stroke width={width} {...p}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0 1 16 0" />
  </Stroke>
);
export const IconHistory = (p: IconProps) => (
  <Stroke size={16} width={2.2} {...p}>
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5M12 7v5l3 2" />
  </Stroke>
);
export const IconMessage = (p: IconProps) => (
  <Stroke size={16} width={2.2} {...p}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </Stroke>
);
export const IconShield = (p: IconProps) => (
  <Stroke {...p}>
    <path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z" />
  </Stroke>
);
export const IconDevices = ({ width = 2, ...p }: IconProps & { width?: number }) => (
  <Stroke width={width} {...p}>
    <rect x="2" y="4" width="14" height="10" rx="1.5" />
    <path d="M6 18h6M9 14v4" />
    <rect x="16" y="9" width="6" height="11" rx="1.5" />
  </Stroke>
);
export const IconPhones = (p: IconProps) => (
  <Stroke size={18} {...p}>
    <rect x="9" y="3" width="11" height="18" rx="2" />
    <path d="M5 6v12M2 8v8" />
  </Stroke>
);
export const IconClock = (p: IconProps) => (
  <Stroke {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </Stroke>
);
export const IconSun = (p: IconProps) => (
  <Stroke size={18} {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </Stroke>
);
export const IconCloudSun = (p: IconProps) => (
  <Stroke size={18} {...p}>
    <path d="M12 2v2M4.9 4.9l1.4 1.4M20 12h2M19.1 4.9l-1.4 1.4" />
    <path d="M15.9 13A4 4 0 0 0 8.2 10.6" />
    <path d="M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z" />
  </Stroke>
);
export const IconFile = (p: IconProps) => (
  <Stroke size={18} {...p}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <path d="M14 2v6h6" />
  </Stroke>
);

/** Sex symbol after a patient's name (male / female; nothing otherwise). */
export function SexIcon({ gender, color, width = 2.2 }: { gender: string; color: string; width?: number }) {
  const g = gender.toLowerCase();
  if (g !== 'male' && g !== 'female') return null;
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label={g === 'male' ? 'Male' : 'Female'}
    >
      {g === 'male' ? (
        <>
          <circle cx="10" cy="14" r="6" />
          <path d="M14.5 9.5 20 4M15 4h5v5" />
        </>
      ) : (
        <>
          <circle cx="12" cy="9" r="6" />
          <path d="M12 15v7M9 19h6" />
        </>
      )}
    </svg>
  );
}

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { IconClose } from './icons';

/**
 * Open/close state for a header utility popover (notifications, help). Closes on
 * outside pointer, on Escape (returning focus to the trigger) and on navigation.
 * The root element must stay static so the panel positions against the shell's
 * header controls — see AppShell.
 */
export function useHeaderPopover(pathname?: string) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent | TouchEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('touchstart', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('touchstart', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, close]);

  return { open, setOpen, close, rootRef, buttonRef };
}

/** Round icon trigger shared by the header utility controls. */
export function headerIconButtonClass(open: boolean) {
  return `relative w-9 h-9 md:w-11 md:h-11 rounded-full border flex items-center justify-center transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#123A6B]/50 ${
    open
      ? 'text-[#123A6B] bg-pk-fill border-[#123A6B]/30'
      : 'text-slate-500 border-slate-200/60 hover:text-slate-800 hover:bg-slate-100'
  }`;
}

/**
 * Panel chrome for a header popover. Phones: spans the (relative) header with a
 * 1rem inset. sm+: anchored to the (relative) utility-controls row, right edge
 * flush with the last control. z-30 sits inside the header's z-40 stacking
 * context, so it overlaps the right rail and page content.
 */
export function HeaderPanel({
  id,
  title,
  closeLabel,
  onClose,
  focusClose = false,
  busy,
  footer,
  children,
}: {
  id: string;
  title: string;
  closeLabel: string;
  onClose: () => void;
  /** Focus the close button on open instead of the panel itself. */
  focusClose?: boolean;
  busy?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const target: RefObject<HTMLElement> = focusClose ? closeRef : panelRef;
    target.current?.focus();
  }, [focusClose]);

  return (
    <div
      ref={panelRef}
      id={id}
      role="dialog"
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      className="absolute left-4 right-4 top-full mt-2 sm:left-auto sm:right-0 sm:w-[22rem] max-h-[min(70vh,28rem)] flex flex-col bg-white border border-slate-200/80 rounded-2xl shadow-soft-popover z-30 focus:outline-none"
    >
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200/80 shrink-0">
        <h2 id={`${id}-title`} className="text-sm font-semibold text-slate-800">
          {title}
        </h2>
        <button
          ref={closeRef}
          type="button"
          aria-label={closeLabel}
          onClick={onClose}
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#123A6B]/50"
        >
          <IconClose />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto" aria-busy={busy}>
        {children}
      </div>

      {footer && <div className="px-4 py-3 border-t border-slate-200/80 flex justify-end shrink-0">{footer}</div>}
    </div>
  );
}

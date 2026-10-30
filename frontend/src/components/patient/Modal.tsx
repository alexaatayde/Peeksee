import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])';

/**
 * Scrim + centred card (radius 32, max-width 480). Moves focus inside on open,
 * keeps Tab inside, closes on Escape and returns focus to the opener.
 * Stacked dialogs (cancel confirmation) render as a second Modal; only the
 * top one handles Escape.
 */
export function Modal({
  label,
  role = 'dialog',
  onClose,
  scrim = 'var(--pk-scrim)',
  className = 'max-w-[480px]',
  children,
}: {
  label: string;
  role?: 'dialog' | 'alertdialog';
  onClose: () => void;
  scrim?: string;
  className?: string;
  children: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const card = cardRef.current;
    (card?.querySelector<HTMLElement>(FOCUSABLE) ?? card)?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKey = (e: KeyboardEvent) => {
      if (!card) return;
      // Only the top-most dialog reacts.
      const dialogs = document.querySelectorAll('[data-pk-modal]');
      if (dialogs[dialogs.length - 1] !== card) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      opener?.focus?.();
    };
  }, []);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-6 font-pk text-pk-ink text-[15px] leading-[1.45] antialiased"
      style={{ background: scrim }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        ref={cardRef}
        data-pk-modal=""
        role={role}
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={`relative w-full max-h-[calc(100vh-48px)] overflow-auto bg-pk-surface rounded-pk-modal shadow-pk-modal focus:outline-none ${className}`}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

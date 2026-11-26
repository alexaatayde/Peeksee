import { useEffect, useRef, useState, type ReactNode } from 'react';

export interface SortOption<K extends string> {
  key: K;
  label: string;
  hint: string;
  icon: string;
}

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Search field + sort menu above a list (Patient Reports, Appointments),
 *  in the portal's toolbar style. ⌘K / Ctrl+K focuses the search field. */
export function SearchSortBar<K extends string>({
  id,
  value,
  onChange,
  sort,
  onSort,
  options,
  placeholder = 'Search by patient name, ID or date',
  children,
}: {
  id: string;
  placeholder?: string;
  /** Extra controls placed right after the search field (filter chips). */
  children?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  sort: K;
  onSort: (key: K) => void;
  options: SortOption<K>[];
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const sortRef = useRef<HTMLDivElement>(null);
  const [sortOpen, setSortOpen] = useState(false);

  // ⌘K / Ctrl+K focuses the search field (the shortcut hinted in the input).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Sort popover: close on outside click / Escape.
  useEffect(() => {
    if (!sortOpen) return;
    const onClick = (e: MouseEvent) => {
      if (!sortRef.current?.contains(e.target as Node)) setSortOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setSortOpen(false);
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [sortOpen]);

  return (
    <div className="hw-bar">
      <label className="hw-search" htmlFor={id}>
        <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
        </svg>
        <span className="sr-only">Search patients by name, ID, or date</span>
        <input
          ref={searchRef}
          id={id}
          placeholder={placeholder}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <kbd className="hidden sm:inline" aria-hidden="true">
          {IS_MAC ? '⌘K' : 'Ctrl K'}
        </kbd>
      </label>
      {children}
      <span className="sp" />
      <div ref={sortRef} style={{ position: 'relative' }}>
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={sortOpen}
          onClick={() => setSortOpen((o) => !o)}
          className="btn2"
        >
          <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 6h18M6 12h12M10 18h4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
          </svg>
          <span>Sort: {options.find((o) => o.key === sort)?.label ?? 'Sort'}</span>
          <svg width="14" height="14" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
          </svg>
        </button>
        {sortOpen && (
          <div
            role="menu"
            className="absolute right-0 top-full mt-2 w-52 bg-white rounded-[18px] shadow-pk-menu border border-pk-border p-1.5 z-30"
          >
            <div className="px-3 pt-1.5 pb-1 text-xs font-semibold tracking-[0.06em] text-pk-muted uppercase">Sort by</div>
            {options.map((opt) => (
              <button
                key={opt.key}
                role="menuitemradio"
                aria-checked={sort === opt.key}
                type="button"
                onClick={() => {
                  onSort(opt.key);
                  setSortOpen(false);
                }}
                className={`w-full min-h-[44px] text-left px-3 rounded-full text-sm flex items-center justify-between transition ${
                  sort === opt.key ? 'bg-pk-fill text-pk-ink font-medium' : 'text-pk-nav hover:bg-pk-hover hover:text-pk-ink'
                }`}
              >
                <span>{opt.label}</span>
                <span className="text-pk-muted text-xs">{opt.hint}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

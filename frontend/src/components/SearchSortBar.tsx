import { useEffect, useRef, useState } from 'react';

export interface SortOption<K extends string> {
  key: K;
  label: string;
  hint: string;
  icon: string;
}

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Search well + Sort Filter popover from the Stitch list pages (Patient
 *  Reports, Appointments). Sits at the top of the page card, divided from the
 *  content below it. ⌘K / Ctrl+K focuses the search field. */
export function SearchSortBar<K extends string>({
  id,
  value,
  onChange,
  sort,
  onSort,
  options,
}: {
  id: string;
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
    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-100">
      <div className="relative flex-1 lg:max-w-xl">
        <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400" aria-hidden>
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
          </svg>
        </div>
        <label className="sr-only" htmlFor={id}>
          Search patients by name, ID, or date
        </label>
        <input
          ref={searchRef}
          id={id}
          className="w-full pl-10 pr-10 sm:pr-16 py-2.5 bg-slate-50 text-xs font-normal text-slate-900 placeholder-slate-400 border border-slate-200/80 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500 transition shadow-[inset_0_1px_2px_rgba(0,0,0,0.03)]"
          placeholder="Search Patients by Name, ID or Date..."
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <div className="absolute inset-y-0 right-0 pr-3 hidden sm:flex items-center pointer-events-none" aria-hidden>
          <span className="text-[10px] font-semibold text-slate-400 bg-slate-200/60 px-1.5 py-0.5 rounded">
            {IS_MAC ? '⌘K' : 'Ctrl K'}
          </span>
        </div>
      </div>
      <div ref={sortRef} className="relative flex items-center gap-3 self-end lg:self-auto">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={sortOpen}
          onClick={() => setSortOpen((o) => !o)}
          className="inline-flex items-center justify-center gap-2 px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-xl border border-slate-200/80 transition active:scale-[0.98] shadow-xs touch-target"
        >
          <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.8"
            />
          </svg>
          <span>Sort Filter</span>
          <svg className="w-3 h-3 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
          </svg>
        </button>
        {sortOpen && (
          <div
            role="menu"
            className="absolute right-0 top-full mt-1.5 w-44 bg-white rounded-2xl shadow-soft-hover border border-slate-200/90 py-2 z-30"
          >
            <div className="px-3 py-1 text-[10px] font-bold tracking-wider text-slate-400 uppercase">Sort By</div>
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
                className={`w-full text-left px-3.5 py-1.5 text-xs hover:bg-sky-50 hover:text-sky-700 flex items-center justify-between group transition ${
                  sort === opt.key ? 'bg-sky-50 text-sky-700' : 'text-slate-700'
                }`}
              >
                <span className="flex items-center gap-2">
                  <span className="font-medium">{opt.label}</span>
                  <span className="text-slate-400 text-[10px]">{opt.hint}</span>
                </span>
                <svg
                  className={`w-3.5 h-3.5 group-hover:text-sky-600 ${sort === opt.key ? 'text-sky-600' : 'text-slate-400'}`}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path d={opt.icon} strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                </svg>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

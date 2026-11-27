import type { ReactNode } from 'react';
import { initialsOf } from '../admin/ui';
import { pageItems } from '../../lib/pagination';

/**
 * Health Worker portal building blocks. They use the SuperAdmin portal
 * classes (styles/admin.css) plus styles/hw.css, so both portals share one
 * look. The breadcrumb comes from AppShell, so pages only pass a title.
 */

export function PageHead({ title, sub, action }: { title: ReactNode; sub?: ReactNode; action?: ReactNode }) {
  return (
    <div className="top">
      <div style={{ minWidth: 0 }}>
        <h1 className="h1">{title}</h1>
        {sub && <p className="sub">{sub}</p>}
      </div>
      {action && <div className="acts-row">{action}</div>}
    </div>
  );
}

/** Initials avatar in the portal's soft-blue circle. */
export function Avatar({ name, size = 'sm' }: { name: string; size?: 'sm' | 'md' }) {
  return (
    <span className={size === 'sm' ? 'av sm' : 'av'} aria-hidden="true">
      {initialsOf(name)}
    </span>
  );
}

/** "Showing 1-8 of 20 patients" + Previous / page numbers / Next. */
export function Pagination({
  page,
  totalPages,
  total,
  pageSize,
  noun,
  onPage,
}: {
  page: number;
  totalPages: number;
  total: number;
  pageSize: number;
  noun: string;
  onPage: (page: number) => void;
}) {
  const from = total > 0 ? (page - 1) * pageSize + 1 : 0;
  const to = Math.min(page * pageSize, total);
  return (
    <div className="pg">
      <span>
        Showing{' '}
        <strong style={{ color: '#0B2545', fontWeight: 500 }}>
          {from}-{to}
        </strong>{' '}
        of <strong style={{ color: '#0B2545', fontWeight: 500 }}>{total}</strong> {noun}
      </span>
      <nav aria-label="Pagination">
        <button className="pgb edge" type="button" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </button>
        {pageItems(page, totalPages).map((n, i) =>
          n === 'gap' ? (
            <span key={`gap-${i}`} className="pgb" aria-hidden="true" style={{ cursor: 'default' }}>
              …
            </span>
          ) : (
            <button
              key={n}
              type="button"
              className={n === page ? 'pgb on' : 'pgb'}
              aria-current={n === page ? 'page' : undefined}
              onClick={() => onPage(n)}
            >
              {n}
            </button>
          ),
        )}
        <button className="pgb edge" type="button" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </nav>
    </div>
  );
}

/** Centered loading / empty line inside a panel. */
export function EmptyState({ title, hint, role }: { title: ReactNode; hint?: ReactNode; role?: 'status' | 'alert' }) {
  return (
    <div className="hw-empty" role={role}>
      <span className="t1">{title}</span>
      {hint && <span className="t2">{hint}</span>}
    </div>
  );
}

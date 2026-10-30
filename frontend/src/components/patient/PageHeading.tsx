import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { IconArrowLeft } from './icons';

/** Breadcrumb or back link → H1 → subtitle, with the screen's CTA (or tabs) on the right. */
export function PageHeading({
  crumb,
  back,
  title,
  subtitle,
  action,
}: {
  crumb?: string;
  back?: { to: string; label: string };
  title: string;
  subtitle?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 pt-8 pb-7">
      <div>
        {crumb && <p className="mt-0 mb-2 text-[13px] text-pk-muted">{crumb}</p>}
        {back && (
          <Link
            to={back.to}
            className="inline-flex items-center gap-1.5 min-h-[44px] mb-1 text-sm font-medium text-pk-link no-underline hover:text-pk-navy"
          >
            <IconArrowLeft />
            {back.label}
          </Link>
        )}
        <PageTitle>{title}</PageTitle>
        {subtitle && <p className="mt-2 mb-0 text-base text-pk-muted">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

/** H1: 34/600, −0.025em, lh 1.15 (28px ≤760px). */
export function PageTitle({ children }: { children: ReactNode }) {
  return (
    <h1 className="m-0 text-[34px] max-[760px]:text-[28px] font-semibold tracking-[-0.025em] leading-[1.15]">{children}</h1>
  );
}

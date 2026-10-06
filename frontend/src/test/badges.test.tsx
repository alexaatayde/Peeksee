import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusBadge } from '../components/Badges';

describe('StatusBadge', () => {
  it('renders patient and screening statuses in the Stitch palette', () => {
    render(
      <div>
        <StatusBadge status="active" />
        <StatusBadge status="pending" />
        <StatusBadge status="in_progress" />
      </div>,
    );
    expect(screen.getByText('active')).toBeInTheDocument();
    expect(screen.getByText('pending')).toBeInTheDocument();
    expect(screen.getByText('in progress')).toBeInTheDocument();
    // Pending badges pulse (visual cue).
    expect(screen.getByText('pending').closest('span')?.querySelector('span.animate-pulse')).not.toBeNull();
  });
});

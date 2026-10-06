import { mockLabels, useMeta } from '../stores/meta';

/** Status-bar strip shown while any provider runs in mock mode (policy). */
export function MockModeBar() {
  const modes = useMeta((s) => s.modes);
  const labels = mockLabels(modes);
  if (labels.length === 0) return null;

  return (
    <div
      role="status"
      className="flex items-center gap-2 px-4 py-1 bg-amber-50 border-b border-amber-200 text-[11px] font-semibold text-amber-800"
    >
      <span className="material-symbols-outlined text-[14px]">science</span>
      <span>{labels.join(' · ')} — simulated output, not real hardware</span>
    </div>
  );
}

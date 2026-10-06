import { create } from 'zustand';
import { get } from '../lib/api';

export type ModeName = 'mock' | 'raspberrypi' | 'onnx' | 'cups';

interface MetaState {
  modes: { hardware: ModeName; inference: ModeName; printer: ModeName; gpio?: ModeName } | null;
  loaded: boolean;
  fetchMeta: () => Promise<void>;
}

export const useMeta = create<MetaState>((set) => ({
  modes: null,
  loaded: false,
  async fetchMeta() {
    try {
      const res = await get<{ modes: MetaState['modes'] }>('/api/meta');
      set({ modes: res.modes, loaded: true });
    } catch {
      set({ loaded: true, modes: null });
    }
  },
}));

/** Human labels for the mock-mode status bar (policy: mocks must be labeled). */
export function mockLabels(modes: MetaState['modes']): string[] {
  if (!modes) return [];
  const labels: string[] = [];
  if (modes.hardware === 'mock') labels.push('Mock hardware');
  if (modes.inference === 'mock') labels.push('Mock inference');
  if (modes.printer === 'mock') labels.push('Mock printing');
  if (modes.gpio === 'mock') labels.push('Mock GPIO');
  return labels;
}

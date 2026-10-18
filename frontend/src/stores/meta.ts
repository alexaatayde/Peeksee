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

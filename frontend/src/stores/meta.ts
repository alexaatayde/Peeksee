import { create } from 'zustand';
import { get } from '../lib/api';

export type ModeName = 'mock' | 'raspberrypi' | 'pi-camera-only' | 'onnx' | 'cups';

interface MetaState {
  modes: { hardware: ModeName; inference: ModeName; printer: ModeName; gpio?: ModeName } | null;
  /** Dev camera sources (webcam / test image) are allowed only while the unit camera is mocked.
   *  cameraOnly: HARDWARE_MODE=pi-camera-only — real camera, no illumination, never clinical. */
  camera: { browserSources: boolean; captureShots: number; cameraOnly?: boolean } | null;
  /** Where the backend really runs (/api/meta host.raspberryPi); null = not reported (older backend) or unknown. */
  raspberryPiHost: boolean | null;
  /** System Settings → screening workflow target (seconds). */
  screening: { timerSeconds: number } | null;
  /** System Settings → online patient sign-up on/off (null = unknown). */
  patientSignup: boolean | null;
  /** Screening needs recorded care consent (server-enforced; on in production). null = unknown. */
  consentRequired: boolean | null;
  /** The clinic's IANA timezone (CLINIC_TIMEZONE); appointment times display in it. null = unknown. */
  clinicTimeZone: string | null;
  loaded: boolean;
  fetchMeta: () => Promise<void>;
}

export const useMeta = create<MetaState>((set) => ({
  modes: null,
  camera: null,
  raspberryPiHost: null,
  screening: null,
  patientSignup: null,
  consentRequired: null,
  clinicTimeZone: null,
  loaded: false,
  async fetchMeta() {
    try {
      const res = await get<{
        modes: MetaState['modes'];
        camera?: MetaState['camera'];
        host?: { raspberryPi?: boolean };
        screening?: MetaState['screening'];
        patientSignup?: boolean;
        consent?: { required: boolean };
        clinic?: { timeZone: string };
      }>('/api/meta');
      set({
        modes: res.modes,
        camera: res.camera ?? null,
        raspberryPiHost: typeof res.host?.raspberryPi === 'boolean' ? res.host.raspberryPi : null,
        screening: res.screening ?? null,
        patientSignup: res.patientSignup ?? null,
        consentRequired: res.consent?.required ?? null,
        clinicTimeZone: res.clinic?.timeZone ?? null,
        loaded: true,
      });
    } catch {
      set({ loaded: true, modes: null, camera: null, raspberryPiHost: null, screening: null, patientSignup: null, consentRequired: null, clinicTimeZone: null });
    }
  },
}));

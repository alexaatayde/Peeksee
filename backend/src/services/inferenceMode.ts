import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { getSetting, setSetting } from './systemSettings.js';

/**
 * Runtime inference mode (SuperAdmin → AI Model → Inference mode).
 *
 * INFERENCE_MODE from the environment is the starting value. Once a
 * SuperAdmin picks a mode it is stored in system_settings and wins over the
 * environment on later starts. The inference and image-processing providers
 * read config.INFERENCE_MODE on every call, so a switch takes effect at once.
 * Mock results stay non-releasable on production units (resultRelease).
 */

export type InferenceMode = 'mock' | 'onnx';
const KEY = 'inference_mode';

const isMode = (v: string | null): v is InferenceMode => v === 'mock' || v === 'onnx';

/** Applies a stored SuperAdmin choice at start-up; returns where the mode came from. */
export function applyStoredInferenceMode(db: Database.Database, config: Pick<AppConfig, 'INFERENCE_MODE'>): 'setting' | 'env' {
  const stored = getSetting(db, KEY);
  if (!isMode(stored)) return 'env';
  config.INFERENCE_MODE = stored;
  return 'setting';
}

export function setInferenceMode(db: Database.Database, config: Pick<AppConfig, 'INFERENCE_MODE'>, mode: InferenceMode): void {
  setSetting(db, KEY, mode);
  config.INFERENCE_MODE = mode;
}

export function inferenceModeSource(db: Database.Database): 'setting' | 'env' {
  return isMode(getSetting(db, KEY)) ? 'setting' : 'env';
}

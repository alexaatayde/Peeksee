import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import type { CameraService } from '../services/camera/index.js';

/** Public-ish metadata: which providers are mocked (UI must label them) and liveness. */
export function createMetaRouter(db: Database.Database, config: AppConfig, camera: CameraService): Router {
  const router = Router();

  /** Facility list for the healthworker sign-up select. Public: needed pre-auth. */
  router.get('/facilities', (_req, res) => {
    const rows = db.prepare('SELECT code, name, type FROM facilities ORDER BY name').all();
    res.json({ facilities: rows });
  });

  router.get('/meta', (_req, res) => {
    res.json({
      app: 'peeksee',
      version: '0.1.0',
      modes: {
        hardware: config.HARDWARE_MODE,
        inference: config.INFERENCE_MODE,
        printer: config.PRINTER_MODE,
        gpio: config.GPIO_MODE,
      },
    });
  });

  router.get('/health', async (_req, res) => {
    let cameraStatus: string;
    try {
      cameraStatus = (await camera.health()).status;
    } catch {
      cameraStatus = 'error';
    }
    res.json({
      ok: true,
      db: true,
      camera: { status: cameraStatus },
    });
  });

  return router;
}

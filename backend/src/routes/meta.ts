import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import type { CameraService } from '../services/camera/index.js';
import type { InferenceProvider } from '../services/inferenceService.js';
import type { PrinterProvider } from '../services/printerService.js';
import { asyncHandler } from '../middleware/error.js';
import { getPortalSettings } from '../services/portalSettings.js';
import { isRaspberryPiHost } from '../services/hostInfo.js';

/** Public-ish metadata: which providers are mocked (UI must label them) and liveness. */
export function createMetaRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  inference: InferenceProvider,
  printer: PrinterProvider,
): Router {
  const router = Router();

  // GET /api/facilities (the public sign-up list) lives in routes/facilities.ts.

  router.get('/meta', (_req, res) => {
    res.json({
      app: 'peeksee',
      version: '0.2.0',
      modes: {
        hardware: config.HARDWARE_MODE,
        inference: config.INFERENCE_MODE,
        printer: config.PRINTER_MODE,
        gpio: config.GPIO_MODE,
      },
      camera: {
        // Webcam / test-image capture is a development aid: only offered
        // while the unit camera is mocked. Production uses the IMX219 only.
        browserSources: config.HARDWARE_MODE === 'mock',
        captureShots: config.CAPTURE_SHOTS,
        // Real IMX219 without illumination hardware: no LED steps, every capture
        // "Development / Not for clinical use", results never releasable.
        cameraOnly: config.HARDWARE_MODE === 'pi-camera-only',
      },
      // Where this backend really runs (not what it is configured as): the UI
      // only calls it the Raspberry Pi unit when this is true.
      host: { raspberryPi: isRaspberryPiHost() },
      // System Settings (SuperAdmin) the public screens need.
      screening: { timerSeconds: getPortalSettings(db).captureTimerSeconds },
      patientSignup: getPortalSettings(db).patientSignup,
      // Whether screening needs recorded care consent (on in production; the server enforces it).
      consent: { required: config.CONSENT_REQUIRED },
      // The clinic's calendar and clock (M4/B2): appointment times are shown in this zone in every portal.
      clinic: { timeZone: config.CLINIC_TIMEZONE },
    });
  });

  router.get('/health', asyncHandler(async (_req, res) => {
    let cameraStatus: string;
    try {
      cameraStatus = (await camera.health()).status;
    } catch {
      cameraStatus = 'error';
    }
    const inferenceHealth = await inference.health();
    const printerHealth = await printer.health();
    res.json({
      ok: true,
      db: true,
      camera: { status: cameraStatus },
      inference:
        inferenceHealth === 'ok'
          ? { ok: true }
          : { ok: false, error: inferenceHealth.error, code: inferenceHealth.code ?? null },
      // Which providers produced results — the UI labels mock modes.
      modes: { hardware: config.HARDWARE_MODE, inference: config.INFERENCE_MODE },
      printer: {
        mode: printerHealth.mode,
        available: printerHealth.available,
        details: printerHealth.details ?? null,
      },
    });
  }));

  return router;
}

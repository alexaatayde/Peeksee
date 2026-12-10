import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { Router } from 'express';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { clinicTodayRange, inRangeSql } from '../lib/clinicTime.js';
import { ApiError } from '../lib/ApiError.js';
import { illuminationAllowed } from '../services/gpio/illuminationPolicy.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import type { CameraService } from '../services/camera/index.js';
import type { GpioProvider, Led } from '../services/gpio/index.js';
import { sidecarModelHealth } from '../services/inferenceService.js';
import type { PrinterProvider } from '../services/printerService.js';
import { getJsonSetting, getSetting, setJsonSetting, setSetting } from '../services/systemSettings.js';

/**
 * SuperAdmin Device & Hardware screen (Phase 3). Every action goes through
 * the same providers the screening flow uses; in a mock mode the response
 * says `provider: 'mock'` and the UI labels it simulated. Off the Pi, the
 * host checks report "not available" instead of failing.
 *
 *  - GET  /api/system/device                    camera, LEDs, printer, Pi status
 *  - POST /api/system/device/camera/test-frame  one still, returned inline (never saved)
 *  - PUT  /api/system/device/leds               save per-LED brightness (used by captures)
 *  - POST /api/system/device/leds/flash         IR then white at the given levels, then restore
 *  - PUT  /api/system/device/printer            default CUPS printer
 *  - POST /api/system/device/printer/test       print a test page
 */

const levelsSchema = z
  .object({ ir: z.number().int().min(0).max(100), white: z.number().int().min(0).max(100) })
  .strict();
const printerSchema = z.object({ printer: z.string().trim().min(1).max(120) }).strict();
const emptyBodySchema = z.object({}).strict();

export type ServiceState = 'active' | 'inactive' | 'failed' | 'activating' | 'unavailable';

/** Host facts the Pi panel shows. Injectable so tests don't depend on the machine. */
export interface HostProbe {
  boardModel(): string | null;
  cpuTemperatureC(): number | null;
  serviceState(unit: string): Promise<ServiceState>;
  sleep(ms: number): Promise<void>;
}

function readFirst(paths: string[]): string | null {
  for (const p of paths) {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      /* not this one */
    }
  }
  return null;
}

export const realHost: HostProbe = {
  boardModel() {
    const raw = readFirst(['/proc/device-tree/model', '/sys/firmware/devicetree/base/model']);
    return raw ? raw.replace(/\0/g, '').trim() || null : null;
  },
  cpuTemperatureC() {
    const raw = readFirst(['/sys/class/thermal/thermal_zone0/temp']);
    const milli = raw ? Number(raw.trim()) : NaN;
    return Number.isFinite(milli) ? Math.round(milli / 100) / 10 : null;
  },
  serviceState(unit) {
    return new Promise((resolve) => {
      execFile('systemctl', ['is-active', unit], { timeout: 3000 }, (err, stdout) => {
        const out = String(stdout ?? '').trim();
        if (['active', 'inactive', 'failed', 'activating'].includes(out)) resolve(out as ServiceState);
        else resolve(err && (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : out ? 'inactive' : 'unavailable');
      });
    });
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** A one-page PDF for the printer test. */
function testPagePdf(unit: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 56 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fontSize(22).text('PeekSee printer test');
    doc.moveDown().fontSize(12).text(`Unit: ${unit}`);
    doc.text(`Printed: ${new Date().toLocaleString()}`);
    doc.moveDown().text('If you can read this page, the printer is ready for screening reports.');
    doc.end();
  });
}

interface PrinterTestRecord {
  ok: boolean;
  provider: 'mock' | 'cups';
  printer: string | null;
  jobId: string | null;
  error: string | null;
  at: string;
}

export function createSystemDeviceRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  gpio: GpioProvider,
  printer: PrinterProvider,
  audit: AuditService,
  host: HostProbe = realHost,
): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  /** A screening touched in the last 15 minutes is treated as live: don't flash or grab the camera. */
  const screeningLive = (): boolean =>
    Boolean(
      db
        .prepare(`SELECT 1 FROM screenings WHERE status = 'in_progress' AND updated_at >= datetime('now', '-15 minutes') LIMIT 1`)
        .get(),
    );
  const assertIdle = () => {
    if (screeningLive()) throw new ApiError(409, 'SCREENING_IN_PROGRESS', 'A screening is in progress on this unit. Try again when it is finished.');
  };

  router.get('/', ...superadminOnly, asyncHandler(async (_req, res) => {
    const [cameraHealth, gpioStatus, printerHealth, printers, modelHealth, backendSvc, sidecarSvc] = await Promise.all([
      camera.health().catch((err: Error) => ({ status: 'error' as const, mode: config.HARDWARE_MODE, details: err.message })),
      gpio.getStatus(),
      printer.health(),
      printer.listPrinters().then(
        (list) => ({ list, error: null as string | null }),
        (err: Error) => ({ list: [] as string[], error: err.message }),
      ),
      config.INFERENCE_MODE === 'onnx' ? sidecarModelHealth(config) : Promise.resolve(null),
      host.serviceState('peeksee-backend'),
      host.serviceState('peeksee-sidecar'),
    ]);
    // Clinic calendar day (audit M4).
    const todayRange = clinicTodayRange(config.CLINIC_TIMEZONE);
    const jobs = db
      .prepare(
        `SELECT count(*) AS today, coalesce(sum(status = 'failed'), 0) AS failed
         FROM print_jobs WHERE ${inRangeSql('created_at')}`,
      )
      .get(todayRange.start, todayRange.end) as { today: number; failed: number };
    const printerTest = getJsonSetting<PrinterTestRecord>(db, 'printer_last_test');
    const board = host.boardModel();
    // The kiosk browser runs on the Pi itself: a live session from the loopback address.
    const kioskSession = db
      .prepare(
        `SELECT 1 FROM sessions WHERE revoked_at IS NULL AND expires_at > ? AND ip IN ('127.0.0.1', '::1')
           AND last_seen_at >= ? LIMIT 1`,
      )
      .get(new Date().toISOString(), new Date(Date.now() - 10 * 60_000).toISOString());

    const checklist = [
      { key: 'board', label: 'Running on a Raspberry Pi', done: Boolean(board?.includes('Raspberry Pi')) },
      { key: 'camera', label: 'IR camera connected', done: cameraHealth.mode === 'raspberrypi' && cameraHealth.status === 'ready' },
      { key: 'leds', label: 'LED PWM available', done: gpioStatus.provider === 'raspberrypi' && gpioStatus.available },
      { key: 'printer', label: 'Test page printed', done: printerHealth.mode === 'cups' && Boolean(printerTest?.ok && printerTest.provider === 'cups') },
      { key: 'model', label: 'AI model loaded (ONNX mode)', done: modelHealth === 'ok' },
    ];

    res.json({
      busy: screeningLive(),
      camera: cameraHealth,
      leds: { ...gpioStatus, defaults: getJsonSetting<Record<Led, number>>(db, 'led_levels') },
      printer: {
        ...printerHealth,
        printers: printers.list,
        listError: printers.error,
        defaultPrinter: printer.getDefaultPrinter() || null,
        jobsToday: jobs.today,
        failedToday: jobs.failed,
        lastTest: printerTest,
      },
      pi: {
        board,
        cpuTemperatureC: host.cpuTemperatureC(),
        services: { backend: backendSvc, sidecar: sidecarSvc },
        kiosk: kioskSession ? 'active' : 'not_detected',
        checklist,
      },
    });
  }));

  router.post('/camera/test-frame', ...superadminOnly, validate(emptyBodySchema), asyncHandler(async (req, res) => {
    assertIdle();
    const still = await camera.captureStill();
    let data = still.data ?? null;
    // A provider that wrote a temporary file: read it, then remove it (test frames are never kept).
    if (!data && still.path && fs.existsSync(still.path)) {
      data = fs.readFileSync(still.path);
      fs.unlinkSync(still.path);
    }
    if (!data) throw new ApiError(502, 'CAMERA_NO_DATA', 'The camera returned no image');
    audit.log({ actorId: req.user!.id, action: 'device.camera_test', entityType: 'device', details: { provider: still.provider, width: still.width, height: still.height } });
    res.set('Cache-Control', 'no-store');
    res.json({
      provider: still.provider,
      capturedAt: still.capturedAt,
      image: { b64: data.toString('base64'), mime: still.mime, width: still.width, height: still.height },
    });
  }));

  router.put('/leds', ...superadminOnly, illuminationAllowed(config), validate(levelsSchema), asyncHandler(async (req, res) => {
    const levels = req.body as z.infer<typeof levelsSchema>;
    await gpio.setLevel('ir', levels.ir);
    await gpio.setLevel('white', levels.white);
    setJsonSetting(db, 'led_levels', levels);
    audit.log({ actorId: req.user!.id, action: 'device.led_defaults_saved', entityType: 'device', details: { ...levels, provider: gpio.mode } });
    res.json({ provider: gpio.mode, levels });
  }));

  router.post('/leds/flash', ...superadminOnly, illuminationAllowed(config), validate(levelsSchema), asyncHandler(async (req, res) => {
    assertIdle();
    const levels = req.body as z.infer<typeof levelsSchema>;
    const before = await gpio.getStatus();
    const steps: string[] = [];
    try {
      await gpio.setLevel('ir', levels.ir);
      await gpio.setMode('ir');
      steps.push(`ir ${levels.ir}%`);
      await host.sleep(800);
      await gpio.setLevel('white', levels.white);
      await gpio.setMode('white');
      steps.push(`white ${levels.white}%`);
      await host.sleep(800);
    } finally {
      // Back to exactly how it was, whatever happened (LEDs off if that fails too).
      try {
        await gpio.setLevel('ir', before.levels.ir);
        await gpio.setLevel('white', before.levels.white);
        await gpio.setMode(before.mode);
        steps.push(`restore ${before.mode}`);
      } catch {
        await gpio.setMode('off').catch(() => undefined);
      }
    }
    audit.log({ actorId: req.user!.id, action: 'device.led_flash_test', entityType: 'device', details: { ...levels, provider: gpio.mode } });
    res.json({ provider: gpio.mode, steps });
  }));

  router.put('/printer', ...superadminOnly, validate(printerSchema), asyncHandler(async (req, res) => {
    const { printer: name } = req.body as z.infer<typeof printerSchema>;
    if (printer.mode !== 'cups') throw new ApiError(409, 'PRINTER_MOCK', 'The printer is simulated (PRINTER_MODE=mock); there is no CUPS printer to choose.');
    const list = await printer.listPrinters();
    if (!list.includes(name)) throw new ApiError(400, 'VALIDATION', `CUPS has no printer named “${name}”`);
    printer.setDefaultPrinter(name);
    setSetting(db, 'printer_name', name);
    audit.log({ actorId: req.user!.id, action: 'device.printer_default_set', entityType: 'device', details: { printer: name } });
    res.json({ defaultPrinter: name });
  }));

  router.post('/printer/test', ...superadminOnly, validate(emptyBodySchema), asyncHandler(async (req, res) => {
    const pdf = await testPagePdf(getSetting(db, 'unit_code') ?? config.UNIT_CODE ?? 'PeekSee');
    let record: PrinterTestRecord;
    try {
      const job = await printer.print({ pdfData: pdf, jobName: 'PeekSee test page' });
      record = { ok: true, provider: printer.mode, printer: job.printer, jobId: job.jobId, error: null, at: new Date().toISOString() };
    } catch (err) {
      record = { ok: false, provider: printer.mode, printer: printer.getDefaultPrinter() || null, jobId: null, error: (err as Error).message, at: new Date().toISOString() };
      setJsonSetting(db, 'printer_last_test', record);
      audit.log({ actorId: req.user!.id, action: 'device.printer_test', entityType: 'device', details: { ok: false, provider: record.provider, error: record.error } });
      throw err;
    }
    setJsonSetting(db, 'printer_last_test', record);
    audit.log({ actorId: req.user!.id, action: 'device.printer_test', entityType: 'device', details: { ok: true, provider: record.provider, jobId: record.jobId } });
    res.json(record);
  }));

  return router;
}

/** Start-up: re-apply the saved LED levels and default printer (Device screen). */
export function applyStoredDeviceSettings(db: Database.Database, gpio: GpioProvider, printer: PrinterProvider): void {
  const levels = getJsonSetting<Record<Led, number>>(db, 'led_levels');
  if (levels) {
    void gpio.setLevel('ir', levels.ir).catch(() => undefined);
    void gpio.setLevel('white', levels.white).catch(() => undefined);
  }
  const name = getSetting(db, 'printer_name');
  if (name && printer.mode === 'cups') printer.setDefaultPrinter(name);
}

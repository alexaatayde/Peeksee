import express, { Router } from 'express';
import type { RequestHandler } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import type Database from 'better-sqlite3-multiple-ciphers';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { auditCamera, type AuditService } from '../services/auditService.js';
import type { CameraService } from '../services/camera/index.js';
import { createFileVault } from '../lib/fileVault.js';
import { ApiError } from '../lib/ApiError.js';
import { sidecarPost } from '../services/sidecarClient.js';
import { classifyPupilFailure, createPupilStateLogger, pupilApiError, type SidecarLog } from '../services/sidecarDiagnostics.js';

const BOUNDARY = 'peeksee-frame';
/** Camera access: operator roles only (patient portal never touches the camera). */
const CAMERA_ROLES = ['superadmin', 'admin', 'healthworker'];
/** Pupil guidance: concurrent sidecar calls across all viewers (excess → 429, the client skips that frame). */
const PUPIL_MAX_IN_FLIGHT = 2;
const PUPIL_TIMEOUT_MS = 2_000;

/** Sidecar /pupil answer, passed on field by field (nothing else leaks through). */
interface PupilResult {
  detected: boolean;
  confidence: number;
  center: { x: number; y: number } | null;
  ellipse: { cx: number; cy: number; major: number; minor: number; angle: number } | null;
  frame: { width: number; height: number };
  metrics: Record<string, unknown> | null;
  elapsedMs: number;
}

/**
 * Field-by-field copy of a sidecar /pupil reply, or null when it is not one.
 * `detected` must be a real boolean (a truthy string or number never becomes
 * a detection), and a detection must carry a numeric centre.
 */
export function parsePupilResult(raw: unknown) {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<PupilResult>;
  if (typeof r.detected !== 'boolean') return null;
  const center = r.center ?? null;
  if (center !== null && (typeof center !== 'object' || !Number.isFinite(center.x) || !Number.isFinite(center.y))) return null;
  if (r.detected && center === null) return null;
  const confidence = Number(r.confidence);
  return {
    detected: r.detected,
    confidence: Number.isFinite(confidence) ? confidence : 0,
    center,
    ellipse: r.ellipse ?? null,
    frame: r.frame,
    metrics: r.metrics ?? null,
    detectMs: r.elapsedMs,
  };
}

export function createCameraRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  audit: AuditService,
  sidecarLog?: SidecarLog,
): Router {
  const router = Router();
  const vault = createFileVault(config);
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  // Operator route group: patient-portal sessions are rejected even if the
  // URL is manipulated (role checks still run first, unchanged).
  const operator: RequestHandler[] = [requireRole(...CAMERA_ROLES), requirePortal('admin', 'healthworker')];

  router.get('/status', ...operator, asyncHandler(async (_req, res) => {
    res.json(await camera.health());
  }));

  /** Live preview: multipart/x-mixed-replace for <img>; ?transport=fetch = same parts as a byte stream (fetch reader). */
  router.get('/preview', ...operator, asyncHandler(async (req, res) => {
    const handle = await camera.startPreview();

    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      void handle.stop();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    // A dead client (tab closed, <img> unmounted, proxy dropped) must stop the
    // stream — otherwise the provider keeps generating frames forever and
    // starves the event loop (observed: leaked streams froze other requests).
    res.on('close', stop);
    res.on('error', (error) => {
      console.error('[camera] Preview response error:', error.message);
      stop();
    });
    // Hard lifetime cap: no preview stream outlives 10 minutes, no matter
    // how the socket behaves.
    const killTimer = setTimeout(stop, 10 * 60_000);
    killTimer.unref?.();
    res.on('finish', () => clearTimeout(killTimer));
    // Same Content-Length-framed parts either way. <img> consumers get
    // multipart/x-mixed-replace (native MJPEG). The fetch() reader
    // (frontend lib/cameraStream) asks for ?transport=fetch and gets an opaque
    // byte stream: Safari/WebKit parses multipart/x-mixed-replace itself,
    // treats each part as a new response and fails a fetch() body read with
    // "TypeError: Load failed" right after the first frame.
    const fetchTransport = req.query.transport === 'fetch';
    res.writeHead(200, {
      'Content-Type': fetchTransport ? 'application/octet-stream' : `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'keep-alive',
    });
    auditCamera.previewStarted(audit, req.user!.id);
    // The camera ended the stream (released for a still capture, unplugged):
    // close the response so the browser's <img> errors and the UI reconnects.
    handle.onEnd?.(stop);

    handle.onFrame((frame) => {
      if (stopped || res.writableEnded || res.destroyed) return;
      // When the socket stops draining (client gone but the connection half-
      // alive), stop instead of buffering frames forever.
      if (res.writableLength > 1024 * 1024) {
        stop();
        return;
      }
      res.write(`--${BOUNDARY}\r\n`);
      res.write(`Content-Type: ${handle.mime}\r\n`);
      res.write(`Content-Length: ${frame.length}\r\n\r\n`);
      res.write(frame);
      res.write('\r\n');
    });
  }));

  /**
   * Alignment guidance: pupil position in ONE live-preview frame the browser
   * already received from /preview (no second camera process, no camera
   * subscriber). The JPEG goes to the vision sidecar in memory and is never
   * stored, logged or audited. Guidance only — not a clinical measurement and
   * never a capture trigger.
   */
  let pupilInFlight = 0;
  // One log line per state change (not per frame); see services/sidecarDiagnostics.
  const pupilState = createPupilStateLogger(sidecarLog, () => config.SIDECAR_URL);
  router.post(
    '/pupil',
    ...operator,
    express.raw({ type: 'image/jpeg', limit: '1mb' }),
    asyncHandler(async (req, res) => {
      const body = req.body as unknown;
      if (!Buffer.isBuffer(body) || body.length < 4 || body[0] !== 0xff || body[1] !== 0xd8) {
        throw new ApiError(400, 'VALIDATION', 'Send one live-preview frame as image/jpeg');
      }
      if (pupilInFlight >= PUPIL_MAX_IN_FLIGHT) {
        res.status(429).json({ error: { code: 'PUPIL_BUSY', message: 'Pupil guidance is busy; frame skipped' } });
        return;
      }
      pupilInFlight++;
      const t0 = Date.now();
      let r: unknown;
      try {
        r = await sidecarPost<unknown>(config.SIDECAR_URL, '/pupil', { imageB64: body.toString('base64') }, PUPIL_TIMEOUT_MS);
      } catch (err) {
        // Guidance is unavailable; the preview carries on. Each kind has its
        // own code so the screen names the real cause (never a fake detection).
        const failure = classifyPupilFailure(err);
        pupilState.failure(failure);
        throw pupilApiError(failure.kind);
      } finally {
        pupilInFlight--;
      }
      const result = parsePupilResult(r);
      if (!result) {
        // A reply we cannot trust is never shown as a detection.
        pupilState.failure({ kind: 'failed', sidecarStatus: 200, reason: null });
        throw pupilApiError('failed');
      }
      pupilState.ok();
      res.json({ ...result, roundTripMs: Date.now() - t0 });
    }),
  );

  /** Capture a still to disk with a metadata sidecar; audit-logged. */
  router.post('/capture', ...operator, asyncHandler(async (req, res) => {
    const capturesDir = path.join(config.DATA_DIR, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });

    const result = await camera.captureStill();
    const filename = result.path.split(/[\\/]/).pop() ?? `${randomUUID()}.bin`;
    const targetPath = path.join(capturesDir, filename);

    // The route owns persistence in the canonical captures dir, encrypted at
    // rest (lib/fileVault). Providers hand over the image bytes; a provider
    // that wrote a temporary file has it encrypted here and the plaintext removed.
    if (result.data) {
      vault.write(targetPath, result.data);
    } else if (fs.existsSync(result.path)) {
      vault.write(targetPath, fs.readFileSync(result.path));
      fs.unlinkSync(result.path);
    }
    const metaPath = `${targetPath}.meta.json`;
    const meta = {
      id: result.id,
      path: targetPath,
      mime: result.mime,
      width: result.width,
      height: result.height,
      provider: result.provider,
      capturedAt: result.capturedAt,
      capturedBy: req.user!.id,
      // Camera-only development mode: real camera, no illumination — never clinical.
      ...(camera.mode === 'pi-camera-only' ? { cameraOnly: true, clinical: false } : {}),
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    auditCamera.capture(audit, req.user!.id, {
      id: result.id,
      provider: result.provider,
      width: result.width,
      height: result.height,
    });

    res.status(201).json(meta);
  }));

  /** Serves a captured still (auth-checked; captures live outside the web root). */
  router.get('/captures/:filename', ...operator, (req, res) => {
    const filename = req.params.filename;
    if (!/^[a-f0-9-]{10,}\.(png|jpg|jpeg)$/i.test(filename)) {
      res.status(400).json({ error: { code: 'VALIDATION', message: 'Invalid capture filename' } });
      return;
    }
    const filePath = path.join(config.DATA_DIR, 'captures', filename);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Capture not found' } });
      return;
    }
    // Decrypted in memory only; nothing plaintext touches the disk.
    res.type(path.extname(filename)).send(vault.read(filePath));
  });

  return router;
}

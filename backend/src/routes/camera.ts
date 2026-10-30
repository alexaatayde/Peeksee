import { Router } from 'express';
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

const BOUNDARY = 'peeksee-frame';
/** Camera access: operator roles only (patient portal never touches the camera). */
const CAMERA_ROLES = ['superadmin', 'admin', 'healthworker'];

export function createCameraRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  audit: AuditService,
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

  /** Live preview as multipart/x-mixed-replace — consumed by <img> directly. */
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
    req.on('close', stop);
    res.on('close', stop);
    res.on('error', stop);
    // Hard lifetime cap: no preview stream outlives 10 minutes, no matter
    // how the socket behaves.
    const killTimer = setTimeout(stop, 10 * 60_000);
    killTimer.unref?.();
    res.on('finish', () => clearTimeout(killTimer));

    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Connection: 'keep-alive',
    });
    auditCamera.previewStarted(audit, req.user!.id);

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

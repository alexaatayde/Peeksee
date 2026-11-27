import express, { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { generateFrame } from '../services/camera/mockFrames.js';
import { inferenceModeSource, setInferenceMode, type InferenceMode } from '../services/inferenceMode.js';
import { sidecarInferSchema, type InferenceProvider, type InferenceResult } from '../services/inferenceService.js';
import { sidecarGet, sidecarPost } from '../services/sidecarClient.js';
import { getJsonSetting, setJsonSetting } from '../services/systemSettings.js';

/**
 * SuperAdmin AI Model screen (Phase 3).
 *  - GET  /api/system/ai          mode, sidecar + model state as reported by the sidecar, upload record
 *  - PUT  /api/system/ai/mode     switch mock / onnx (onnx only when the sidecar has a loaded model)
 *  - POST /api/system/ai/model    upload an .onnx (raw body) → the sidecar validates and installs it
 *  - POST /api/system/ai/test     run a synthetic test frame through the current pipeline; saves nothing to a patient
 * Nothing here reports accuracy: model facts come from the sidecar (which
 * reads the file), never from this server.
 */

export const MAX_MODEL_BYTES = 50 * 1024 * 1024;

const modeSchema = z.object({ mode: z.enum(['mock', 'onnx']) }).strict();
const uploadQuerySchema = z
  .object({
    versionLabel: z.string().trim().min(1, 'Enter a version label').max(60),
    notes: z.string().trim().max(300).optional(),
  })
  .strict();
const emptyBodySchema = z.object({}).strict();

interface SidecarModelState {
  loaded: boolean;
  version?: string;
  path?: string;
  inputLayout?: string;
  outputs?: number | null;
  outputType?: string;
  gradCam?: boolean;
  error?: string;
}

/** What was uploaded through this screen (system_settings.ai_model). */
export interface InstalledModelRecord {
  versionLabel: string;
  notes: string | null;
  sha256: string;
  sizeBytes: number;
  modelVersion: string;
  uploadedAt: string;
  uploadedBy: string;
}

interface TestRecord {
  provider: 'mock' | 'onnx';
  classification: string;
  confidence: number;
  inferenceTimeMs: number;
  modelVersion: string;
  gradCam: boolean;
  at: string;
}

export function createSystemAiRouter(
  db: Database.Database,
  config: AppConfig,
  inference: InferenceProvider,
  audit: AuditService,
  envInferenceMode: InferenceMode,
): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  async function sidecarState(): Promise<{ reachable: boolean; error: string | null; model: SidecarModelState | null }> {
    try {
      const body = await sidecarGet<{ model?: SidecarModelState }>(config.SIDECAR_URL, '/health', Math.min(config.SIDECAR_TIMEOUT_MS, 5000));
      return { reachable: true, error: null, model: body?.model ?? null };
    } catch (err) {
      return { reachable: false, error: err instanceof Error ? err.message : 'Vision sidecar is not reachable', model: null };
    }
  }

  async function overview() {
    const sidecar = await sidecarState();
    return {
      mode: config.INFERENCE_MODE,
      modeSource: inferenceModeSource(db),
      envMode: envInferenceMode,
      sidecar: { reachable: sidecar.reachable, error: sidecar.error, url: config.SIDECAR_URL },
      model: sidecar.model
        ? { ...sidecar.model, fileName: sidecar.model.path ? sidecar.model.path.split(/[\\/]/).pop() : null }
        : null,
      installed: getJsonSetting<InstalledModelRecord>(db, 'ai_model'),
      lastTest: getJsonSetting<TestRecord>(db, 'ai_last_test'),
      maxUploadBytes: MAX_MODEL_BYTES,
    };
  }

  router.get('/', ...superadminOnly, asyncHandler(async (_req, res) => {
    res.json(await overview());
  }));

  router.put('/mode', ...superadminOnly, validate(modeSchema), asyncHandler(async (req, res) => {
    const { mode } = req.body as z.infer<typeof modeSchema>;
    if (mode === 'onnx') {
      const sidecar = await sidecarState();
      if (!sidecar.reachable) {
        throw new ApiError(409, 'SIDECAR_UNAVAILABLE', "The vision sidecar isn't running, so ONNX mode can't be turned on.");
      }
      if (!sidecar.model?.loaded) {
        throw new ApiError(409, 'MODEL_UNAVAILABLE', 'Upload a model first — ONNX mode needs a .onnx file.');
      }
    }
    const from = config.INFERENCE_MODE;
    setInferenceMode(db, config, mode);
    audit.log({ actorId: req.user!.id, action: 'ai.mode_changed', entityType: 'system', details: { from, to: mode } });
    res.json(await overview());
  }));

  /** Raw .onnx body (application/octet-stream), parsed only after the auth checks. */
  router.post(
    '/model',
    ...superadminOnly,
    validate(uploadQuerySchema, 'query'),
    express.raw({ type: 'application/octet-stream', limit: MAX_MODEL_BYTES }),
    asyncHandler(async (req, res) => {
      const query = req.query as unknown as z.infer<typeof uploadQuerySchema>;
      const data = req.body as unknown;
      if (!Buffer.isBuffer(data) || data.length === 0) {
        throw new ApiError(400, 'VALIDATION', 'Send the .onnx file as the request body (application/octet-stream)');
      }
      let installed: {
        sha256: string;
        sizeBytes: number;
        model: SidecarModelState & { version: string };
        dryRunMs: number;
      };
      try {
        installed = await sidecarPost(config.SIDECAR_URL, '/model', { modelB64: data.toString('base64') }, Math.max(config.SIDECAR_TIMEOUT_MS, 120_000));
      } catch (err) {
        const e = err as ApiError;
        audit.log({
          actorId: req.user!.id,
          action: 'ai.model_rejected',
          entityType: 'system',
          details: { versionLabel: query.versionLabel, sizeBytes: data.length, code: e.code ?? 'ERROR', reason: e.message },
        });
        throw err;
      }
      const record: InstalledModelRecord = {
        versionLabel: query.versionLabel,
        notes: query.notes || null,
        sha256: installed.sha256,
        sizeBytes: installed.sizeBytes,
        modelVersion: installed.model.version,
        uploadedAt: new Date().toISOString(),
        uploadedBy: req.user!.full_name,
      };
      setJsonSetting(db, 'ai_model', record);
      audit.log({
        actorId: req.user!.id,
        action: 'ai.model_uploaded',
        entityType: 'system',
        details: { versionLabel: record.versionLabel, sha256: record.sha256, sizeBytes: record.sizeBytes, modelVersion: record.modelVersion },
      });
      res.status(201).json({ ...(await overview()), dryRunMs: installed.dryRunMs });
    }),
  );

  router.post('/test', ...superadminOnly, validate(emptyBodySchema), asyncHandler(async (req, res) => {
    // A synthetic near-IR test frame (mockFrames) — there is no stored fundus
    // image on the unit. It proves the pipeline runs end to end; the class it
    // gets is not a clinical reading.
    const frames = [0, 1, 2].map((i) => generateFrame({ width: 640, height: 480, frameIndex: i }));
    const sample = { b64: frames[0].toString('base64'), mime: 'image/png', width: 640, height: 480 };
    const mode = config.INFERENCE_MODE;

    let result: Omit<InferenceResult, 'seed'>;
    if (mode === 'onnx') {
      const raw = await sidecarPost<unknown>(
        config.SIDECAR_URL,
        '/infer',
        { imagesB64: frames.map((f) => f.toString('base64')), gradCam: true, budgetMs: config.GRADCAM_BUDGET_MS },
        config.SIDECAR_TIMEOUT_MS,
      );
      const parsed = sidecarInferSchema.safeParse(raw);
      if (!parsed.success) throw new ApiError(502, 'SIDECAR_BAD_RESPONSE', 'Vision sidecar returned an unexpected response');
      result = { ...parsed.data, provider: 'onnx' };
    } else {
      // The mock never reads files; the path only seeds its deterministic output.
      const mock = await inference.infer({ imagePaths: ['ai-model-test-frame'], seed: 'ai-model-test' });
      result = mock;
    }
    if (result.provider !== mode) throw Errors.conflict('The inference mode changed during the test; run it again');

    const record: TestRecord = {
      provider: result.provider,
      classification: result.classification,
      confidence: result.confidence,
      inferenceTimeMs: Math.round(result.inferenceTimeMs),
      modelVersion: result.modelVersion,
      gradCam: Boolean(result.gradCam),
      at: new Date().toISOString(),
    };
    setJsonSetting(db, 'ai_last_test', record);
    audit.log({ actorId: req.user!.id, action: 'ai.test_run', entityType: 'system', details: { ...record } });
    res.json({
      ...record,
      preprocessTimeMs: Math.round(result.preprocessTimeMs),
      sample,
      processedImage: result.processedImage ?? null,
      gradCamImage: result.gradCam ?? null,
    });
  }));

  return router;
}

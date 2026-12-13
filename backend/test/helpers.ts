import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import type { Express } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import request from 'supertest';
import { DEFAULT_TEST_CONFIG, type AppConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { roleToPortal } from '../src/lib/jwt.js';
import { createAuditService, type AuditService } from '../src/services/auditService.js';
import { createCameraService, type CameraService } from '../src/services/camera/index.js';
import { createGpioService, type GpioProvider } from '../src/services/gpio/index.js';
import { createImageProcessingService, type ImageProcessingProvider } from '../src/services/imageProcessingService.js';
import { createInferenceService, type InferenceProvider } from '../src/services/inferenceService.js';
import { createPrinterService, type PrinterProvider } from '../src/services/printerService.js';
import { createEmailService, type EmailService, type SmtpSettings } from '../src/services/emailService.js';
import type { Transporter } from 'nodemailer';
import { seedSuperAdmin } from '../src/seed/superadmin.js';
import { hashPassword } from '../src/lib/argon.js';
import { createFileVault } from '../src/lib/fileVault.js';
import type { HostProbe } from '../src/routes/systemDevice.js';

export interface TestContext {
  app: Express;
  server: http.Server;
  port: number;
  db: Database.Database;
  config: AppConfig;
  audit: AuditService;
  camera: CameraService;
  gpio: GpioProvider;
  imageProcessing: ImageProcessingProvider;
  inference: InferenceProvider;
  printer: PrinterProvider;
  email: EmailService;
  tempDir: string;
  cleanup: () => void;
}

/** Cheap argon2 parameters for tests (production defaults are 64 MiB / 3 iterations). */
export const TEST_HASH_OPTIONS = { memoryCost: 4096, timeCost: 2, parallelism: 1 } as const;

/** DATA_DIR → DB_KEY for every test config, so readTestFile can decrypt. */
const testKeys = new Map<string, string>();

export function makeTestConfig(): AppConfig {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-test-'));
  const config = {
    ...DEFAULT_TEST_CONFIG,
    DB_PATH: path.join(tempDir, 'test.db'),
    DATA_DIR: path.join(tempDir, 'data'),
    DB_KEY: randomBytes(16).toString('hex'),
    JWT_SECRET: randomBytes(16).toString('hex'),
  };
  testKeys.set(config.DATA_DIR, config.DB_KEY);
  return config;
}

/** Reads a patient file (capture or PDF) written by a test context: files are
 *  encrypted at rest, so tests that inspect them decrypt with that context's key. */
export function readTestFile(file: string): Buffer {
  for (const [dataDir, key] of testKeys) {
    if (file.startsWith(dataDir)) return createFileVault({ DB_KEY: key }).read(file);
  }
  throw new Error(`No test context owns `);
}

export async function createTestContext(
  overrides: Partial<AppConfig> = {},
  extra: {
    host?: HostProbe;
    smtpTransportFactory?: (smtp: SmtpSettings) => Transporter;
    /** Replaces the HARDWARE_MODE camera (e.g. the real Pi provider over a fake process). */
    camera?: CameraService;
  } = {},
): Promise<TestContext> {
  const config = { ...makeTestConfig(), ...overrides };
  const db = openDatabase(config);
  liveDbs.add(db);
  const audit = createAuditService(db);
  await seedSuperAdmin(db, config, audit);
  const camera = extra.camera ?? createCameraService(config, config.HARDWARE_MODE === 'mock' ? { fail: config.MOCK_CAMERA_FAIL } : {});
  const gpio = createGpioService(config);
  const imageProcessing = createImageProcessingService(config);
  const inference = createInferenceService(config);
  const printer = createPrinterService(config);
  // Unconfigured SMTP in tests (emails stay queued); quiet logger.
  const email = createEmailService(db, config, audit, () => undefined, { transportFactory: extra.smtpTransportFactory });
  const app = createApp({ db, config, camera, gpio, imageProcessing, inference, printer, email, audit, logger: false, host: extra.host });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const tempDir = path.dirname(config.DB_PATH);

  return {
    app,
    server,
    port,
    db,
    config,
    audit,
    camera,
    gpio,
    imageProcessing,
    inference,
    printer,
    email,
    tempDir,
    cleanup: () => {
      server.close();
      liveDbs.delete(db);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

/** Raw HTTP GET for streaming routes; stops after `bytesUntilStop` and resolves. */
export function fetchStream(
  port: number,
  pathname: string,
  cookieHeader?: string,
  bytesUntilStop = 5000,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: pathname, headers: cookieHeader ? { Cookie: cookieHeader } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        const finish = () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          if (Buffer.concat(chunks).length >= bytesUntilStop) {
            res.destroy();
            finish();
          }
        });
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', reject);
      },
    );
    req.on('error', reject);
  });
}

/** Databases of the test contexts currently open in this test file (see loginPath). */
const liveDbs = new Set<Database.Database>();

/**
 * Sign-in route for an account: the portal of its stored role
 * (/api/auth/{admin|healthworker|patient}/login). The role-agnostic legacy
 * /api/auth/login was retired (audit H6), so tests sign in exactly like the
 * app does. Unknown emails get the admin portal (wrong credentials answer the
 * same generic 401 on every portal).
 */
export function loginPath(email: string): string {
  for (const db of liveDbs) {
    const row = db.prepare(`SELECT role FROM users WHERE email = ? COLLATE NOCASE`).get(email) as { role: string } | undefined;
    if (row) return `/api/auth/${roleToPortal(row.role) ?? 'admin'}/login`;
  }
  return '/api/auth/admin/login';
}

/** Logs in via supertest and returns the raw Cookie header for http requests. */
export async function loginCookie(app: Express, email: string, password: string): Promise<string> {
  const res = await request(app).post(loginPath(email)).send({ email, password });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status}`);
  const setCookie = res.headers['set-cookie'] as unknown as string[];
  return setCookie[0].split(';')[0];
}

/** Directly inserts an ACTIVE, email-verified user (email_verified = 1, as
 *  patient sign-in requires) with a fast test hash,
 *  bypassing the register flow (test bootstrap = a fully usable account). */
export async function insertActiveUser(
  db: Database.Database,
  role: string,
  email: string,
  password = 'password-123',
  opts: {
    /** Health Workers only. Default 'doctor' (the clinical operator these
     *  fixtures always acted as); null = not assigned (fail-closed tests). */
    subrole?: 'secretary' | 'doctor' | null;
    professionalTitle?: string | null;
  } = {},
): Promise<number> {
  const passwordHash = await hashPassword(password, TEST_HASH_OPTIONS);
  const subrole = role === 'healthworker' ? (opts.subrole === undefined ? 'doctor' : opts.subrole) : null;
  const result = db
    .prepare(
      `INSERT INTO users (email, password_hash, full_name, role, status, email_verified, email_verified_at, subrole, professional_title)
       VALUES (?, ?, ?, ?, 'active', 1, datetime('now'), ?, ?)`,
    )
    .run(email, passwordHash, `Test ${role}`, role, subrole, opts.professionalTitle ?? null);
  return Number(result.lastInsertRowid);
}

/** Minimal PDF text extraction: inflate content streams, pull Tj/TJ strings
 *  (PDFKit writes them as hex strings — <5045454b…> — as well as literals). */
export function extractPdfText(file: string): string {
  const buf = readTestFile(file); // PDFs are encrypted at rest
  const text: string[] = [];
  const decode = (s: string): string => {
    if (s.startsWith('<')) {
      const hex = s.slice(1, -1);
      let out = '';
      for (let i = 0; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      return out;
    }
    return s.replace(/\\([()\\])/g, '$1');
  };
  const stringRe = /(?:\(((?:[^()\\]|\\.)*)\)|<([0-9a-fA-F]+)>)/g;
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(buf.toString('latin1')))) {
    let data: Buffer;
    try {
      data = inflateSync(Buffer.from(m[1], 'latin1'));
    } catch {
      continue;
    }
    const content = data.toString('latin1');
    for (const s of content.matchAll(new RegExp(`${stringRe.source}\\s*Tj`, 'g'))) {
      text.push(decode(s[0]));
    }
    for (const arr of content.matchAll(/\[((?:[^[\]]|\\.)*)\]\s*TJ/g)) {
      for (const part of arr[1].matchAll(stringRe)) {
        text.push(decode(part[0]));
      }
    }
  }
  return text.join(' ');
}

const deskAgents = new WeakMap<TestContext, Promise<ReturnType<typeof request.agent>>>();

/**
 * A signed-in Secretary (front desk) for tests whose subject is clinical but
 * whose setup needs front-desk work: registering a patient, booking and
 * confirming an appointment (P3: those are Secretary / Admin capabilities,
 * not a Doctor's). One synthetic account per test context.
 */
export function deskAgent(ctx: TestContext): Promise<ReturnType<typeof request.agent>> {
  let agent = deskAgents.get(ctx);
  if (!agent) {
    agent = (async () => {
      const email = 'desk.secretary@test.local';
      await insertActiveUser(ctx.db, 'healthworker', email, 'password-123', { subrole: 'secretary' });
      const a = request.agent(ctx.app);
      const res = await a.post(loginPath(email)).send({ email, password: 'password-123' });
      if (res.status !== 200) throw new Error(`desk login failed: ${res.status}`);
      return a;
    })();
    deskAgents.set(ctx, agent);
  }
  return agent;
}


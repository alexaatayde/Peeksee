import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { ApiError } from '../lib/ApiError.js';

/** Runs a command; optional `input` is written to its stdin (used to hand the
 *  decrypted PDF to `lp` without writing a plaintext file). */
export type ExecFn = (
  cmd: string,
  args: string[],
  opts: { timeout: number; input?: Buffer },
) => Promise<{ stdout: string; stderr: string }>;

const execWithInput: ExecFn = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { timeout: opts.timeout });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve({ stdout, stderr }) : reject(Object.assign(new Error(`${cmd} exited ${code}: ${stderr.trim()}`), { code: `EXIT_${code}` })),
    );
    child.stdin.on('error', () => undefined); // e.g. lp missing: the close/error handlers report it
    child.stdin.end(opts.input ?? undefined);
  });

/**
 * Printer provider pair (PRINTER_MODE selects):
 *  - mock: "prints" instantly — returns a mock job id and records the job in
 *    print_jobs (status printed). MOCK_PRINTER_FAIL=true forces failures so
 *    the UI failure state can be exercised (mock provider only).
 *  - cups: sends the PDF to CUPS via `lp` on stdin (the PDF is decrypted in
 *    memory; no plaintext file is written); queue status via `lpstat`.
 *    Missing lp / disabled printer → PRINTER_UNAVAILABLE (never a fake job).
 */

export interface PrintRequest {
  /** The PDF bytes (decrypted in memory by the caller). */
  pdfData: Buffer;
  jobName?: string;
  copies?: number;
  printer?: string;
}

export interface PrinterHealth {
  mode: 'mock' | 'cups';
  available: boolean;
  details?: string;
  jobsQueued: number;
}

export interface PrinterProvider {
  readonly mode: 'mock' | 'cups';
  print(req: PrintRequest): Promise<{ jobId: string; printer: string }>;
  health(): Promise<PrinterHealth>;
  /** Print destinations known to CUPS (`lpstat -e`); the mock lists its one fake printer. */
  listPrinters(): Promise<string[]>;
  /** The destination used when a job names none ('' = the CUPS system default). */
  getDefaultPrinter(): string;
  setDefaultPrinter(name: string): void;
}


/* ---------------------------------------------------------------- cups --- */

export function createCupsPrinterProvider(
  options: { exec?: ExecFn; defaultPrinter?: string } = {},
): PrinterProvider {
  const exec = options.exec ?? execWithInput;
  let defaultPrinter = options.defaultPrinter ?? '';

  const run = async (cmd: string, args: string[], input?: Buffer): Promise<string> => {
    try {
      const { stdout } = await exec(cmd, args, { timeout: 15_000, input });
      return stdout.trim();
    } catch (err) {
      const e = err as { code?: string; message?: string };
      throw new ApiError(503, 'PRINTER_UNAVAILABLE', `Print command failed (${e.code ?? 'unknown'}): ${cmd}`);
    }
  };

  return {
    mode: 'cups',

    async print(req) {
      const args = [
        ...(req.printer || defaultPrinter ? ['-d', req.printer || defaultPrinter] : []),
        ...(req.copies && req.copies > 1 ? ['-n', String(req.copies)] : []),
        ...(req.jobName ? ['-t', req.jobName] : []),
        // No file argument: lp reads the document from stdin (CUPS lp(1)).
      ];
      const out = await run('lp', args, req.pdfData);
      // lp prints "request id is <name>-<id> (<n> file(s))"
      const jobId = (out.match(/request id is (\S+)/) ?? [])[1] ?? `cups-${randomUUID()}`;
      return { jobId, printer: req.printer || defaultPrinter || 'default' };
    },

    async health() {
      try {
        const { stdout } = await exec('lpstat', ['-o'], { timeout: 10_000 });
        const queued = stdout.trim() ? stdout.trim().split('\n').length : 0;
        return { mode: 'cups', available: true, jobsQueued: queued };
      } catch {
        return {
          mode: 'cups',
          available: false,
          details: 'lpstat is not available — is CUPS installed and running?',
          jobsQueued: 0,
        };
      }
    },

    async listPrinters() {
      // One destination name per line; an empty list is a real answer (no printer added yet).
      const out = await run('lpstat', ['-e']);
      return out ? out.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    },

    getDefaultPrinter: () => defaultPrinter,
    setDefaultPrinter(name) {
      defaultPrinter = name;
    },
  };
}

/* --------------------------------------------------------------- mock --- */

export function createMockPrinterProvider(options: { fail?: boolean } = {}): PrinterProvider {
  const fail = options.fail ?? false;
  return {
    mode: 'mock',

    async print(req) {
      if (fail) {
        throw new ApiError(503, 'PRINTER_UNAVAILABLE', 'Mock printer is configured to fail (MOCK_PRINTER_FAIL=true)');
      }
      return { jobId: `mock-${randomUUID()}`, printer: 'mock-printer' };
    },

    async health() {
      return fail
        ? { mode: 'mock', available: false, details: 'Mock printer configured to fail', jobsQueued: 0 }
        : { mode: 'mock', available: true, jobsQueued: 0 };
    },

    async listPrinters() {
      return ['mock-printer'];
    },
    getDefaultPrinter: () => 'mock-printer',
    setDefaultPrinter() {
      /* the mock has a single fake printer */
    },
  };
}

export function createPrinterService(
  config: Pick<AppConfig, 'PRINTER_MODE' | 'PRINTER_NAME' | 'MOCK_PRINTER_FAIL'>,
): PrinterProvider {
  if (config.PRINTER_MODE === 'cups') {
    return createCupsPrinterProvider({ defaultPrinter: config.PRINTER_NAME });
  }
  return createMockPrinterProvider({ fail: config.MOCK_PRINTER_FAIL });
}

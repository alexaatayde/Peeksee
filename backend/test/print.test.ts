import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';
import { createCupsPrinterProvider, type ExecFn } from '../src/services/printerService.js';

/**
 * Printing (Increment 3): mock print success, forced failure states, CUPS
 * provider argument wiring (lp/lpstat with an injected exec), queue status.
 */

async function setup(overrides: Parameters<typeof createTestContext>[0] = {}) {
  const ctx = await createTestContext(overrides);
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  const hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  return { ctx, hw };
}

async function screeningWithReport(hw: ReturnType<typeof request.agent>, ctx: TestContext) {
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  const admin = request.agent(ctx.app);
  await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
  const created = await admin.post('/api/patients').send({ fullName: 'Print Patient', dob: '1950-01-01', gender: 'male' });
  const verified = created; // the Patient ID is assigned at registration
  const session = await hw.post('/api/screenings').send({ patientId: verified.body.patient.id, laterality: 'os' });
  const id = session.body.screening.id as number;
  await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' });
  await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'os' });
  // Printing a report that shows the AI result needs released results.
  await hw.post(`/api/screenings/${id}/finish`);
  await hw.post(`/api/screenings/${id}/release`);
  return { screeningId: id };
}

describe('mock printing', () => {
  let state: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    state = await setup();
  });
  afterEach(() => state.ctx.cleanup());

  it('prints a generated report: print_jobs row, queue status, audit', async () => {
    const { ctx, hw } = state;
    const { screeningId } = await screeningWithReport(hw, ctx);
    await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);

    const printed = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/print`);
    expect(printed.status).toBe(201);
    expect(printed.body.printJob.status).toBe('printed');
    expect(printed.body.printJob.jobRef).toMatch(/^mock-/);

    const jobs = ctx.db.prepare(`SELECT status, printer, job_ref FROM print_jobs ORDER BY id DESC LIMIT 1`).get() as {
      status: string;
      printer: string;
      job_ref: string;
    };
    expect(jobs.status).toBe('printed');
    expect(jobs.job_ref).toMatch(/^mock-/);

    const queue = await hw.get('/api/print/queue');
    expect(queue.status).toBe(200);
    expect(queue.body.printer.mode).toBe('mock');
    expect(queue.body.printer.available).toBe(true);
    expect(queue.body.jobs.length).toBe(1);
    expect(queue.body.jobs[0].status).toBe('printed');
    expect(queue.body.jobs[0].reference).toMatch(/^PSR-/);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('report.printed');
  });

  it('print auto-generates a missing report first', async () => {
    const { ctx, hw } = state;
    const { screeningId } = await screeningWithReport(hw, ctx);
    const printed = await hw.post(`/api/screenings/${screeningId}/reports/patient_sheet/print`);
    expect(printed.status).toBe(201);
    const report = ctx.db
      .prepare(`SELECT report_type, version FROM reports WHERE screening_id = ? AND report_type = 'patient_sheet'`)
      .get(screeningId);
    expect(report).toBeTruthy();
  });
});

describe('printer forced failure (MOCK_PRINTER_FAIL=true)', () => {
  it('shows the failure state: 503 PRINTER_UNAVAILABLE + failed job + queue reflects it', async () => {
    const state = await setup({ MOCK_PRINTER_FAIL: true });
    try {
      const { ctx, hw } = state;
      const { screeningId } = await screeningWithReport(hw, ctx);
      await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);

      const printed = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/print`);
      expect(printed.status).toBe(503);
      expect(printed.body.error.code).toBe('PRINTER_UNAVAILABLE');

      const job = ctx.db.prepare(`SELECT status, error FROM print_jobs ORDER BY id DESC LIMIT 1`).get() as {
        status: string;
        error: string | null;
      };
      expect(job.status).toBe('failed');
      expect(job.error).toBeTruthy();

      const queue = await hw.get('/api/print/queue');
      expect(queue.body.printer.available).toBe(false);
      expect(queue.body.jobs[0].status).toBe('failed');

      const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
      expect(actions).toContain('report.print_failed');
    } finally {
      state.ctx.cleanup();
    }
  });
});

describe('cups printer provider (injected exec)', () => {
  it('sends the PDF to lp on stdin with -d/-n/-t and parses the job id', async () => {
    const calls: { cmd: string; args: string[]; input?: Buffer }[] = [];
    const exec = (async (cmd: string, args: string[], opts: { input?: Buffer }) => {
      calls.push({ cmd, args, input: opts.input });
      return { stdout: 'request id is HP-LaserJet-42 (1 file(s))\n', stderr: '' };
    }) as unknown as ExecFn;

    const printer = createCupsPrinterProvider({ exec, defaultPrinter: 'HP-LaserJet' });
    const pdf = Buffer.from('%PDF-1.7 test');
    const result = await printer.print({ pdfData: pdf, jobName: 'PSR-000042-MC', copies: 2 });
    expect(result.jobId).toBe('HP-LaserJet-42');
    expect(result.printer).toBe('HP-LaserJet');
    const lpCall = calls.find((c) => c.cmd === 'lp')!;
    // No file path: the decrypted PDF goes to lp on stdin.
    expect(lpCall.args).toEqual(['-d', 'HP-LaserJet', '-n', '2', '-t', 'PSR-000042-MC']);
    expect(lpCall.input).toEqual(pdf);
  });

  it('reports PRINTER_UNAVAILABLE when lp fails', async () => {
    const exec = (async () => {
      const err = new Error('spawn lp ENOENT') as Error & { code: string };
      err.code = 'ENOENT';
      throw err;
    }) as unknown as ExecFn;
    const printer = createCupsPrinterProvider({ exec });
    await expect(printer.print({ pdfData: Buffer.from('x') })).rejects.toMatchObject({ status: 503, code: 'PRINTER_UNAVAILABLE' });
    const health = await printer.health();
    expect(health.available).toBe(false);
  });
});

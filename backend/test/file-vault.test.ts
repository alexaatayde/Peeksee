import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createFileVault, findPlaintextFiles } from '../src/lib/fileVault.js';
import { createTestContext, insertActiveUser, readTestFile, type TestContext, loginPath, deskAgent } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-vault-'));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('file vault (encryption at rest)', () => {
  const key = { DB_KEY: 'vault-test-key-0123456789' };

  it('round-trips, and the bytes on disk are not the plaintext', () => {
    const file = path.join(tmp(), 'img.png');
    const plain = Buffer.from('fundus image bytes');
    createFileVault(key).write(file, plain);
    const raw = fs.readFileSync(file);
    expect(raw.subarray(0, 5).toString()).toBe('PKENC');
    expect(raw.includes(plain)).toBe(false);
    expect(createFileVault(key).read(file)).toEqual(plain);
  });

  it('detects tampering, a renamed file, and the wrong key', () => {
    const dir = tmp();
    const file = path.join(dir, 'a.png');
    createFileVault(key).write(file, Buffer.from('x'.repeat(64)));
    const raw = fs.readFileSync(file);
    raw[raw.length - 1] ^= 0xff;
    fs.writeFileSync(path.join(dir, 'tampered.png'), raw);
    expect(() => createFileVault(key).read(path.join(dir, 'tampered.png'))).toThrow();
    fs.copyFileSync(file, path.join(dir, 'b.png')); // same bytes, other name
    expect(() => createFileVault(key).read(path.join(dir, 'b.png'))).toThrow();
    expect(() => createFileVault({ DB_KEY: 'another-key-0123456789' }).read(file)).toThrow();
  });

  it('refuses legacy plaintext in production, allows it in development, and finds it', () => {
    const dataDir = tmp();
    const legacy = path.join(dataDir, 'captures', 'old.png');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, 'plain');
    fs.writeFileSync(`${legacy}.meta.json`, '{}'); // metadata is not patient image data
    expect(() => createFileVault({ ...key, NODE_ENV: 'production' }).read(legacy)).toThrow(/files:encrypt/);
    expect(createFileVault({ ...key, NODE_ENV: 'development' }).read(legacy).toString()).toBe('plain');
    expect(findPlaintextFiles(createFileVault(key), dataDir)).toEqual([legacy]);
  });
});

describe('screening flow leaves no readable patient file on disk', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('captures, derived images and both report PDFs are encrypted', async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    const patientId = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Vault Patient', dob: '1950-01-01', gender: 'male' })).body.patient.id;
    const id = (await hw.post('/api/screenings').send({ patientId, laterality: 'od' })).body.screening.id;
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${id}/finish`);
    await hw.post(`/api/screenings/${id}/release`);
    const chart = (await hw.post(`/api/screenings/${id}/reports/provider_chart/generate`)).body.report.pdf_path as string;
    const sheet = (await hw.post(`/api/screenings/${id}/reports/patient_sheet/generate`)).body.report.pdf_path as string;

    const files = ['captures', 'reports'].flatMap((d) =>
      fs.readdirSync(path.join(ctx.config.DATA_DIR, d)).filter((n) => !n.endsWith('.json')).map((n) => path.join(ctx.config.DATA_DIR, d, n)),
    );
    expect(files.length).toBeGreaterThanOrEqual(5); // 3 shots + processed (+ Grad-CAM) + 2 PDFs
    for (const f of files) {
      const head = fs.readFileSync(f).subarray(0, 5).toString('latin1');
      expect(head, f).toBe('PKENC');
    }
    expect(findPlaintextFiles(createFileVault(ctx.config), ctx.config.DATA_DIR)).toEqual([]);
    // Still usable through the app: decrypted PDFs are real PDFs.
    expect(readTestFile(chart).subarray(0, 4).toString()).toBe('%PDF');
    expect(readTestFile(sheet).subarray(0, 4).toString()).toBe('%PDF');
    const download = await hw.get(`/api/screenings/${id}/reports/provider_chart/pdf?download=1`);
    expect(download.status).toBe(200);
  });
});

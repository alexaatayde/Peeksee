import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, readTestFile, type TestContext, loginPath } from './helpers.js';
import { encodePng } from '../src/services/camera/mockFrames.js';
import { createUploadedFrameSource, decodeUploadedFrames } from '../src/services/camera/uploaded.js';
import type { AppConfig } from '../src/config.js';

function png(width: number, height: number, shade = 120): Buffer {
  return encodePng(width, height, Buffer.alloc(width * height * 4, shade));
}

/** Smallest JPEG header the dimension reader accepts: SOI + SOF0 (no scan data). */
function jpegHeader(width: number, height: number): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

const frame = (buf: Buffer, mime: 'image/png' | 'image/jpeg' = 'image/png') => ({ mime, data: buf.toString('base64') });

describe('uploaded frame source', () => {
  it('reads dimensions from PNG and JPEG headers and hands frames out as browser captures', async () => {
    expect(decodeUploadedFrames([frame(png(32, 24))])[0]).toMatchObject({ width: 32, height: 24 });
    expect(decodeUploadedFrames([frame(jpegHeader(1280, 720), 'image/jpeg')])[0]).toMatchObject({ width: 1280, height: 720 });

    const source = createUploadedFrameSource([frame(png(16, 16)), frame(png(16, 16, 10))]);
    const first = await source.captureStill();
    expect(first).toMatchObject({ provider: 'browser', mime: 'image/png', width: 16, height: 16 });
    expect(first.path).toMatch(/^[a-f0-9-]+\.png$/);
    await source.captureStill();
    await expect(source.captureStill()).rejects.toMatchObject({ code: 'INVALID_FRAME' });
  });

  it('rejects non-image bytes, mime mismatch and mixed frame sizes', () => {
    expect(() => decodeUploadedFrames([frame(Buffer.from('not an image at all, honestly'))])).toThrow(/not a valid PNG/);
    expect(() => decodeUploadedFrames([frame(png(8, 8), 'image/jpeg')])).toThrow(/not a valid JPEG/);
    expect(() => decodeUploadedFrames([frame(png(8, 8)), frame(png(9, 8))])).toThrow(/same dimensions/);
  });
});

describe('POST /api/screenings/:id/capture-upload', () => {
  let ctx: TestContext;
  afterEach(() => ctx?.cleanup());

  async function setup(overrides: Partial<AppConfig> = {}) {
    ctx = await createTestContext(overrides);
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const admin = request.agent(ctx.app);
    const hw = request.agent(ctx.app);
    await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    const patient = (await admin.post('/api/patients').send({ fullName: 'Cam Patient', dob: '1950-01-01', gender: 'male' })).body
      .patient as { id: string };
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    return { hw, id: session.body.screening.id as number };
  }

  it('stores browser frames through the same LED sequence, triple-shot group and encrypted storage', async () => {
    const { hw, id } = await setup();
    const frames = [png(64, 48, 100), png(64, 48, 110), png(64, 48, 120)];
    // Larger than the app-wide 1 MB JSON limit would allow is fine here too.
    const res = await hw
      .post(`/api/screenings/${id}/capture-upload`)
      .send({ eye: 'od', source: 'webcam', frames: frames.map((f) => frame(f)) });
    expect(res.status).toBe(201);
    expect(res.body.shots).toBe(3);
    expect(res.body.steps).toEqual(['white on', 'capture done', 'restore off']);
    expect(res.body.image).toMatchObject({ provider: 'browser', width: 64, height: 48, eye: 'od' });

    const rows = ctx.db
      .prepare(`SELECT image_path, shot_index, capture_group FROM screening_images WHERE screening_id = ? ORDER BY shot_index`)
      .all(id) as { image_path: string; shot_index: number; capture_group: string }[];
    expect(rows.map((r) => r.shot_index)).toEqual([0, 1, 2]);
    expect(new Set(rows.map((r) => r.capture_group)).size).toBe(1);
    // Encrypted at rest, decrypts to exactly the uploaded bytes.
    rows.forEach((row, i) => {
      expect(fs.readFileSync(row.image_path).subarray(0, 5).toString()).toBe('PKENC');
      expect(readTestFile(row.image_path).equals(frames[i])).toBe(true);
    });

    const audit = ctx.db
      .prepare(`SELECT details FROM audit_logs WHERE action = 'screening.image_captured' ORDER BY id DESC LIMIT 1`)
      .get() as { details: string };
    expect(JSON.parse(audit.details)).toMatchObject({ provider: 'browser', source: 'webcam', shots: 3 });

    // The analysis step runs on the uploaded group exactly as for the unit camera.
    const analyzed = await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
    expect(analyzed.status).toBe(201);
    expect(analyzed.body.result.provider).toBe('mock');
  });

  it('accepts bodies above the app-wide 1 MB JSON limit', async () => {
    const { hw, id } = await setup();
    // Pseudo-random pixels so the PNG does not compress below the 1 MB limit.
    const noisy = encodePng(600, 600, randomBytes(600 * 600 * 4));
    expect(noisy.length * 3 * 1.34).toBeGreaterThan(1024 * 1024);
    const res = await hw
      .post(`/api/screenings/${id}/capture-upload`)
      .send({ eye: 'od', source: 'test-image', frames: [frame(noisy), frame(noisy), frame(noisy)] });
    expect(res.status).toBe(201);
  });

  it('rejects the wrong frame count and invalid images without storing anything', async () => {
    const { hw, id } = await setup();
    const two = await hw
      .post(`/api/screenings/${id}/capture-upload`)
      .send({ eye: 'od', source: 'webcam', frames: [frame(png(8, 8)), frame(png(8, 8))] });
    expect(two.status).toBe(400);
    expect(two.body.error.code).toBe('INVALID_FRAME');

    const junk = await hw.post(`/api/screenings/${id}/capture-upload`).send({
      eye: 'od',
      source: 'webcam',
      frames: [frame(Buffer.from('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')), frame(png(8, 8)), frame(png(8, 8))],
    });
    expect(junk.status).toBe(400);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM screening_images`).get()).toEqual({ n: 0 });
  });

  it('is refused on a production unit (HARDWARE_MODE=raspberrypi)', async () => {
    const { hw, id } = await setup({ HARDWARE_MODE: 'raspberrypi' });
    const res = await hw
      .post(`/api/screenings/${id}/capture-upload`)
      .send({ eye: 'od', source: 'webcam', frames: [frame(png(8, 8)), frame(png(8, 8)), frame(png(8, 8))] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('BROWSER_CAMERA_DISABLED');
  });

  it('meta tells the UI whether browser sources are allowed', async () => {
    ctx = await createTestContext();
    const res = await request(ctx.app).get('/api/meta');
    expect(res.body.camera).toEqual({ browserSources: true, captureShots: 3, cameraOnly: false });
  });

  it('rejects unauthenticated uploads before parsing the body', async () => {
    ctx = await createTestContext();
    const res = await request(ctx.app).post('/api/screenings/1/capture-upload').send({ eye: 'od', source: 'webcam', frames: [] });
    expect(res.status).toBe(401);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createTestContext, fetchStream, insertActiveUser, loginCookie, readTestFile, type TestContext, loginPath } from './helpers.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createCameraService } from '../src/services/camera/index.js';
import {
  createRaspberryPiCameraProvider,
  NO_CAMERA_DETAILS,
  parseCameraList,
  RPICAM_APPS,
} from '../src/services/camera/raspberrypi.js';
import { assertReleasable, nonClinicalReasons } from '../src/services/resultRelease.js';
import { simulationFlags } from '../src/services/reportService.js';

/* ------------------------------------------------- fake rpicam apps --- */

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  args: string[];
};

const JPEG = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);

/**
 * Stands in for rpicam-vid / rpicam-still / --list-cameras. `behavior`
 * decides what the next process does, so a test can unplug the camera,
 * freeze the preview, etc. Every spawned process is kept for assertions.
 */
function fakeRpicam() {
  const behavior = {
    /** rpicam-vid: emit a frame every N ms ('none' = never; 'once' = one frame, then frozen). */
    vid: 'stream' as 'stream' | 'none' | 'once',
    /** rpicam-still: 'ok' (JPEG + exit 0), 'enoent' (app missing), 'nocamera' (no sensor). */
    still: 'ok' as 'ok' | 'enoent' | 'nocamera',
    list: '0 : imx219 [3280x2464 10-bit RGGB] (/base/axi/pcie@120000/rp1/i2c@88000/imx219@10)\n',
  };
  const spawned: FakeChild[] = [];
  let stillCount = 0;
  const spawnFn = vi.fn((cmd: string, args: string[]) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.args = args;
    let timer: NodeJS.Timeout | null = null;
    let exited = false;
    const exit = (code: number | null) => {
      if (exited) return;
      exited = true;
      if (timer) clearInterval(timer);
      child.emit('exit', code);
      child.emit('close', code);
    };
    child.kill = vi.fn(() => {
      setImmediate(() => exit(null));
      return true;
    });
    spawned.push(child);
    setImmediate(() => {
      if (args.includes('--list-cameras')) {
        child.stdout.emit('data', Buffer.from(behavior.list));
        exit(0);
      } else if (cmd.endsWith('-vid')) {
        if (behavior.vid === 'none') return;
        let n = 0;
        child.stdout.emit('data', JPEG(`frame${n++}`));
        if (behavior.vid === 'once') return;
        timer = setInterval(() => child.stdout.emit('data', JPEG(`frame${n++}`)), 10);
      } else if (behavior.still === 'enoent') {
        child.emit('error', Object.assign(new Error('spawn rpicam-still ENOENT'), { code: 'ENOENT' }));
      } else if (behavior.still === 'nocamera') {
        child.stderr.emit('data', Buffer.from('ERROR: *** no cameras available ***\n'));
        exit(255);
      } else {
        child.stdout.emit('data', JPEG(`still${stillCount++}`));
        exit(0);
      }
    });
    return child;
  });
  return { behavior, spawned, spawnFn };
}

const vidProcesses = (spawned: FakeChild[]) => spawned.filter((c) => c.args.includes('--codec'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------ configuration --- */

describe('camera-only configuration', () => {
  const base = {
    DB_KEY: 'test-key-0123456789abcdef',
    JWT_SECRET: 'test-secret-0123456789abcdef',
    SUPERADMIN_EMAIL: 'sa@test.local',
    SUPERADMIN_PASSWORD: 'superadmin-pw',
  } as NodeJS.ProcessEnv;

  it('is an explicit HARDWARE_MODE that never drives GPIO', () => {
    expect(loadConfig({ ...base, HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'mock' }).HARDWARE_MODE).toBe('pi-camera-only');
    expect(() => loadConfig({ ...base, HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'raspberrypi' })).toThrow(/GPIO_MODE=mock/);
  });

  it('a Pi camera without LEDs cannot be configured as the clinical mode', () => {
    expect(() => loadConfig({ ...base, HARDWARE_MODE: 'raspberrypi', GPIO_MODE: 'mock' })).toThrow(/pi-camera-only/);
    expect(loadConfig({ ...base, HARDWARE_MODE: 'raspberrypi', GPIO_MODE: 'raspberrypi' }).HARDWARE_MODE).toBe('raspberrypi');
    // Development defaults are unchanged.
    expect(loadConfig(base)).toMatchObject({ HARDWARE_MODE: 'mock', GPIO_MODE: 'mock' });
  });

  it('selects the real rpicam provider (never mock) under the camera-only mode name', async () => {
    const fake = fakeRpicam();
    const camera = createCameraService({ HARDWARE_MODE: 'pi-camera-only' }, { spawnFn: fake.spawnFn as never, apps: RPICAM_APPS });
    expect(camera.mode).toBe('pi-camera-only');
    expect(await camera.health()).toMatchObject({ status: 'ready', mode: 'pi-camera-only', sensor: 'imx219' });
    expect(fake.spawnFn).toHaveBeenCalledWith('rpicam-still', ['--list-cameras']);
    const shot = await camera.captureStill();
    expect(shot.provider).toBe('raspberrypi');
    expect(shot.data!.includes(Buffer.from('still0'))).toBe(true);

    expect(createCameraService({ HARDWARE_MODE: 'mock' }).mode).toBe('mock');
    expect(createCameraService({ HARDWARE_MODE: 'raspberrypi' }).mode).toBe('raspberrypi');
  });
});

/* ------------------------------------------------ detection & health --- */

describe('camera detection', () => {
  it('parses rpicam --list-cameras output', () => {
    expect(parseCameraList('Available cameras\n-----------------\n0 : imx219 [3280x2464 10-bit RGGB] (/base/...)\n').sensors).toEqual(['imx219']);
    expect(parseCameraList('No cameras available!\n').sensors).toEqual([]);
  });

  it('no sensor attached → unavailable with what to check', async () => {
    const fake = fakeRpicam();
    fake.behavior.list = 'No cameras available!\n';
    const camera = createRaspberryPiCameraProvider({ spawnFn: fake.spawnFn as never, apps: RPICAM_APPS, mode: 'pi-camera-only' });
    expect(await camera.health()).toEqual({ status: 'unavailable', mode: 'pi-camera-only', details: NO_CAMERA_DETAILS });
  });

  it('camera apps not installed → unavailable', async () => {
    const spawnFn = vi.fn(() => {
      const child = new EventEmitter() as FakeChild;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
      return child;
    });
    const camera = createRaspberryPiCameraProvider({ spawnFn: spawnFn as never, apps: RPICAM_APPS });
    expect(await camera.health()).toMatchObject({ status: 'unavailable', details: expect.stringMatching(/rpicam-still not found/) });
  });

  it('caches detection briefly (health is polled)', async () => {
    const fake = fakeRpicam();
    const camera = createRaspberryPiCameraProvider({ spawnFn: fake.spawnFn as never, apps: RPICAM_APPS, detectCacheMs: 60_000 });
    await camera.health();
    await camera.health();
    expect(fake.spawnFn).toHaveBeenCalledTimes(1);
  });

  it('a still with no sensor is CAMERA_NOT_DETECTED (503), never a substitute frame', async () => {
    const fake = fakeRpicam();
    fake.behavior.still = 'nocamera';
    const camera = createRaspberryPiCameraProvider({ spawnFn: fake.spawnFn as never, apps: RPICAM_APPS });
    await expect(camera.captureStill()).rejects.toMatchObject({ status: 503, code: 'CAMERA_NOT_DETECTED' });
  });
});

/* -------------------------------------------- live preview lifecycle --- */

describe('live preview lifecycle (rpicam-vid)', () => {
  const opts = (fake: ReturnType<typeof fakeRpicam>) => ({
    spawnFn: fake.spawnFn as never,
    apps: RPICAM_APPS,
    mode: 'pi-camera-only' as const,
    firstFrameTimeoutMs: 80,
    stallTimeoutMs: 80,
  });

  it('is ready only once real frames arrive', async () => {
    const fake = fakeRpicam();
    const camera = createRaspberryPiCameraProvider(opts(fake));
    const handle = await camera.startPreview();
    // Starting: no --list-cameras against a camera that is being opened.
    expect((await camera.health()).details).toMatch(/Starting/);
    const frames: Buffer[] = [];
    handle.onFrame((f) => frames.push(f));
    await sleep(40);
    expect(frames.length).toBeGreaterThan(1);
    expect(await camera.health()).toMatchObject({ status: 'ready', mode: 'pi-camera-only' });
    expect(fake.spawnFn.mock.calls.some(([, args]) => (args as string[]).includes('--list-cameras'))).toBe(false);
    await handle.stop();
  });

  it('no first frame → disconnected; viewers are ended and the process is killed', async () => {
    const fake = fakeRpicam();
    fake.behavior.vid = 'none';
    const camera = createRaspberryPiCameraProvider(opts(fake));
    const handle = await camera.startPreview();
    const ended = vi.fn();
    handle.onEnd!(ended);
    await sleep(150);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(vidProcesses(fake.spawned)[0].kill).toHaveBeenCalledWith('SIGTERM');
    expect(await camera.health()).toMatchObject({ status: 'disconnected', details: expect.stringMatching(/no picture/) });
  });

  it('a frozen stream is detected (stale frame never passes for live video)', async () => {
    const fake = fakeRpicam();
    fake.behavior.vid = 'once';
    const camera = createRaspberryPiCameraProvider(opts(fake));
    const handle = await camera.startPreview();
    const ended = vi.fn();
    const frames: Buffer[] = [];
    handle.onFrame((f) => frames.push(f));
    handle.onEnd!(ended);
    await sleep(30);
    expect(await camera.health()).toMatchObject({ status: 'ready' });
    await sleep(150);
    expect(frames).toHaveLength(1);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(await camera.health()).toMatchObject({ status: 'disconnected', details: expect.stringMatching(/frozen/) });
  });

  it('reconnects: a new preview after a fault starts a fresh process and clears the fault', async () => {
    const fake = fakeRpicam();
    const camera = createRaspberryPiCameraProvider(opts(fake));
    const first = await camera.startPreview();
    await sleep(30);
    // The camera app crashes (cable knocked, app fault).
    const vid = vidProcesses(fake.spawned)[0];
    vid.stderr.emit('data', Buffer.from('ERROR: camera frontend has timed out!\n'));
    vid.emit('exit', 1);
    expect(await camera.health()).toMatchObject({ status: 'disconnected', details: expect.stringMatching(/timed out/) });
    await first.stop();

    const again = await camera.startPreview();
    await sleep(40);
    expect(vidProcesses(fake.spawned)).toHaveLength(2);
    expect(await camera.health()).toMatchObject({ status: 'ready' });
    await again.stop();
  });

  it('a preview that exits with "no cameras" reports the camera missing', async () => {
    const fake = fakeRpicam();
    fake.behavior.vid = 'none';
    const camera = createRaspberryPiCameraProvider(opts(fake));
    await camera.startPreview();
    await sleep(5);
    const vid = vidProcesses(fake.spawned)[0];
    vid.stderr.emit('data', Buffer.from('ERROR: *** no cameras available ***\n'));
    vid.emit('exit', 255);
    expect(await camera.health()).toEqual({ status: 'unavailable', mode: 'pi-camera-only', details: NO_CAMERA_DETAILS });
  });

  it('cleanup: the last viewer releases the camera; shutdown kills preview and refuses new work', async () => {
    const fake = fakeRpicam();
    const camera = createRaspberryPiCameraProvider(opts(fake));
    const a = await camera.startPreview();
    const b = await camera.startPreview();
    expect(vidProcesses(fake.spawned)).toHaveLength(1);
    await a.stop();
    expect(vidProcesses(fake.spawned)[0].kill).not.toHaveBeenCalled();
    await b.stop();
    expect(vidProcesses(fake.spawned)[0].kill).toHaveBeenCalledWith('SIGTERM');

    const c = await camera.startPreview();
    const ended = vi.fn();
    c.onEnd!(ended);
    await camera.shutdown!();
    expect(ended).toHaveBeenCalled();
    expect(vidProcesses(fake.spawned)[1].kill).toHaveBeenCalled();
    await expect(camera.startPreview()).rejects.toMatchObject({ code: 'CAMERA_UNAVAILABLE' });
    await expect(camera.captureStill()).rejects.toMatchObject({ code: 'CAMERA_UNAVAILABLE' });
  });
});

/* -------------------------------------------- screening integration --- */

describe('camera-only screening session (HARDWARE_MODE=pi-camera-only)', () => {
  let ctx: TestContext;
  afterEach(() => ctx?.cleanup());

  async function setup(overrides: Partial<AppConfig> = { HARDWARE_MODE: 'pi-camera-only' }, fake = fakeRpicam()) {
    const camera = createRaspberryPiCameraProvider({
      spawnFn: fake.spawnFn as never,
      apps: RPICAM_APPS,
      mode: overrides.HARDWARE_MODE === 'raspberrypi' ? 'raspberrypi' : 'pi-camera-only',
    });
    ctx = await createTestContext(overrides, { camera });
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const admin = request.agent(ctx.app);
    const hw = request.agent(ctx.app);
    await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    const patient = (await admin.post('/api/patients').send({ fullName: 'Cam Only', dob: '1950-01-01', gender: 'male' })).body
      .patient as { id: string };
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    const gpioSequence = vi.spyOn(ctx.gpio, 'runCaptureSequence');
    const gpioMode = vi.spyOn(ctx.gpio, 'setMode');
    return { admin, hw, fake, patientId: patient.id, id: session.body.screening.id as number, gpioSequence, gpioMode };
  }

  const imagesOf = (id: number) =>
    ctx.db
      .prepare(`SELECT eye, image_path, shot_index, capture_group, capture_source FROM screening_images WHERE screening_id = ? ORDER BY id`)
      .all(id) as { eye: string; image_path: string; shot_index: number; capture_group: string; capture_source: string }[];

  it('meta labels the mode and offers no browser/mock substitutes', async () => {
    await setup();
    const meta = (await request(ctx.app).get('/api/meta')).body;
    expect(meta.modes).toMatchObject({ hardware: 'pi-camera-only', gpio: 'mock' });
    expect(meta.camera).toEqual({ browserSources: false, captureShots: 3, cameraOnly: true });
  });

  it('captures a real triple shot without touching GPIO, stored encrypted as non-clinical', async () => {
    const { hw, id, fake, gpioSequence, gpioMode } = await setup();
    const res = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ shots: 3, steps: [], illumination: 'none', clinical: false, captureSource: 'pi-camera-only' });
    // No illumination sequence, no LED mode change, LEDs still off.
    expect(gpioSequence).not.toHaveBeenCalled();
    expect(gpioMode).not.toHaveBeenCalled();
    expect((await ctx.gpio.getStatus()).mode).toBe('off');
    // Three real rpicam-still runs.
    expect(fake.spawnFn.mock.calls.filter(([cmd]) => cmd === 'rpicam-still')).toHaveLength(3);

    const rows = imagesOf(id);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.shot_index)).toEqual([0, 1, 2]);
    expect(new Set(rows.map((r) => r.capture_group)).size).toBe(1);
    expect(rows.every((r) => r.eye === 'od' && r.capture_source === 'pi-camera-only')).toBe(true);
    // Encrypted at rest; decrypts to the camera's own JPEG bytes.
    for (const [i, row] of rows.entries()) {
      expect(fs.readFileSync(row.image_path).subarray(0, 5).toString('ascii')).toBe('PKENC');
      expect(readTestFile(row.image_path).includes(Buffer.from(`still${i}`))).toBe(true);
    }
    const auditRow = ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = 'screening.image_captured'`).get() as { details: string };
    expect(JSON.parse(auditRow.details)).toMatchObject({ source: 'pi-camera-only', illumination: 'none', provider: 'raspberrypi' });
  });

  it('retake replaces only that eye; OD and OS stay in the one session (B1) and a second session is refused (B3)', async () => {
    const { hw, id, patientId } = await setup();
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' }).expect(201);
    const firstOd = imagesOf(id);
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' }).expect(201);
    const retake = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    expect(retake.status).toBe(201);

    const rows = imagesOf(id);
    const od = rows.filter((r) => r.eye === 'od');
    const os = rows.filter((r) => r.eye === 'os');
    expect(od).toHaveLength(3);
    expect(os).toHaveLength(3);
    expect(od[0].capture_group).toBe(retake.body.group);
    expect(od[0].capture_group).not.toBe(firstOd[0].capture_group);
    expect(os[0].capture_group).not.toBe(od[0].capture_group);
    // The replaced OD group's files are gone; nothing plaintext was left behind.
    for (const old of firstOd) expect(fs.existsSync(old.image_path)).toBe(false);

    const dup = await hw.post('/api/screenings').send({ patientId, laterality: 'os' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('ACTIVE_SCREENING_EXISTS');
  });

  it('results are labeled "Development / Not for clinical use" and can never be released', async () => {
    const { hw, admin, id } = await setup();
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' }).expect(201);
    await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' }).expect(201);
    await hw.post(`/api/screenings/${id}/finish`).expect(200);

    const detail = (await admin.get(`/api/screenings/${id}`)).body;
    expect(detail.nonClinical.join(' ')).toMatch(/camera-only development capture.*Development \/ Not for clinical use/);
    // CR2 would allow it (current result for the captured eye); the camera-only rule does not.
    expect(detail.releaseEligibility).toMatchObject({ eligible: false, code: 'NOT_CLINICAL_RESULT' });
    expect(detail.releaseEligibility.message).toMatch(/camera-only development mode/);

    const release = await admin.post(`/api/screenings/${id}/release`);
    expect(release.status).toBe(409);
    expect(release.body.error.code).toBe('NOT_CLINICAL_RESULT');
    expect((ctx.db.prepare(`SELECT status FROM screenings WHERE id = ?`).get(id) as { status: string }).status).toBe('pending_review');
    // Production units refuse it too — and so does a development one (above).
    expect(() => assertReleasable(ctx.db, id, 'production')).toThrow(/camera-only/);
    expect(() => assertReleasable(ctx.db, id, 'development')).toThrow(/camera-only/);
    // A report stays printable/downloadable only once released: refused.
    const reportFlags = simulationFlags({
      eyes: {
        od: { captured: true, captureSource: 'pi-camera-only', result: null },
        os: { captured: false, captureSource: null, result: null },
      },
    } as never);
    expect(reportFlags).toContain('DEVELOPMENT / NOT FOR CLINICAL USE - CAMERA-ONLY');
  });

  it('a camera failure is a 503 with nothing stored — no mock frame is substituted', async () => {
    const fake = fakeRpicam();
    fake.behavior.still = 'enoent';
    const { hw, id } = await setup(undefined, fake);
    const res = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('CAMERA_UNAVAILABLE');
    expect(imagesOf(id)).toHaveLength(0);
    const dir = path.join(ctx.config.DATA_DIR, 'captures');
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);

    fake.behavior.still = 'nocamera';
    const missing = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    expect(missing.status).toBe(503);
    expect(missing.body.error.code).toBe('CAMERA_NOT_DETECTED');
    expect(imagesOf(id)).toHaveLength(0);
  });

  it('browser frame uploads stay refused (no webcam/test-image substitute)', async () => {
    const { hw, id } = await setup();
    const res = await hw.post(`/api/screenings/${id}/capture-upload`).send({ eye: 'od', source: 'webcam', frames: [] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('BROWSER_CAMERA_DISABLED');
  });

  it('GET /api/camera/preview streams the real camera frames as multipart JPEG', async () => {
    await setup();
    const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
    const res = await fetchStream(ctx.port, '/api/camera/preview', cookie, 600);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('multipart/x-mixed-replace');
    expect(res.body.includes(Buffer.from('Content-Type: image/jpeg'))).toBe(true);
    expect(res.body.includes(Buffer.from('frame0'))).toBe(true);
  });

  it('safety net: a Pi camera whose LEDs are not real GPIO is never stored as a clinical capture', async () => {
    // Bypasses loadConfig (which refuses this combination) to prove the route itself is safe.
    const { hw, id, gpioSequence } = await setup({ HARDWARE_MODE: 'raspberrypi', GPIO_MODE: 'mock' });
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' }).expect(201);
    expect(imagesOf(id).every((r) => r.capture_source === 'pi-camera-only')).toBe(true);
    expect(gpioSequence).not.toHaveBeenCalled();
    expect(nonClinicalReasons(ctx.db, id).join(' ')).toMatch(/camera-only/);
  });
});

/* ------------------------------------------- existing sources intact --- */

describe('mock unit camera is unchanged', () => {
  let ctx: TestContext;
  afterEach(() => ctx?.cleanup());

  it('still runs the LED sequence and records the mock source', async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const admin = request.agent(ctx.app);
    await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    const patient = (await admin.post('/api/patients').send({ fullName: 'Mock Cam', dob: '1950-01-01', gender: 'female' })).body.patient;
    const session = await admin.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    const seq = vi.spyOn(ctx.gpio, 'runCaptureSequence');
    const res = await admin.post(`/api/screenings/${session.body.screening.id}/capture`).send({ eye: 'od' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ captureSource: 'mock', illumination: 'led-sequence', clinical: false });
    expect(res.body.steps.length).toBeGreaterThan(0);
    expect(seq).toHaveBeenCalledTimes(1);
  });

  it('the image table accepts the new source and still rejects unknown ones; the research view survives', async () => {
    ctx = await createTestContext();
    const insert = (source: string) =>
      ctx.db
        .prepare(`INSERT INTO screening_images (screening_id, eye, image_path, capture_source) VALUES (1, 'od', '/x', ?)`)
        .run(source);
    ctx.db.pragma('foreign_keys = OFF');
    expect(() => insert('pi-camera-only')).not.toThrow();
    expect(() => insert('bogus')).toThrow(/CHECK/);
    expect(() => ctx.db.prepare(`SELECT * FROM research_eligible_images`).all()).not.toThrow();
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { assertCameraTuning, loadConfig, parseAwbGains, tuningFilePathProblem } from '../src/config.js';
import { createCameraService } from '../src/services/camera/index.js';
import {
  buildPreviewArgs,
  buildStillArgs,
  cameraTuningArgs,
  createRaspberryPiCameraProvider,
  RPICAM_APPS,
} from '../src/services/camera/raspberrypi.js';

const NOIR = '/usr/share/libcamera/ipa/rpi/pisp/imx219_noir.json';

const base = {
  DB_KEY: 'test-key-0123456789abcdef',
  JWT_SECRET: 'test-secret-0123456789abcdef',
  SUPERADMIN_EMAIL: 'sa@test.local',
  SUPERADMIN_PASSWORD: 'superadmin-pw',
} as NodeJS.ProcessEnv;
const camOnly = { ...base, HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'mock' } as NodeJS.ProcessEnv;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-tuning-'));
const tuningJson = path.join(tmpDir, 'imx219_noir.json');
fs.writeFileSync(tuningJson, '{"version": 2.0}');
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

/* --------------------------------------------------- fake rpicam apps --- */

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn>; cmd: string; args: string[] };
const JPEG = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);

function fakeRpicam() {
  const spawned: FakeChild[] = [];
  const spawnFn = vi.fn((cmd: string, args: string[]) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.cmd = cmd;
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
        child.stdout.emit('data', Buffer.from('0 : imx219 [3280x2464 10-bit RGGB] (/base/imx219@10)\n'));
        exit(0);
      } else if (cmd.endsWith('-vid')) {
        child.stdout.emit('data', JPEG('frame'));
        timer = setInterval(() => child.stdout.emit('data', JPEG('frame')), 10);
      } else {
        child.stdout.emit('data', JPEG('still'));
        exit(0);
      }
    });
    return child;
  });
  return { spawned, spawnFn };
}

async function previewThenCapture(camera: ReturnType<typeof createRaspberryPiCameraProvider>, spawned: FakeChild[]) {
  const handle = await camera.startPreview();
  await new Promise<void>((resolve) => handle.onFrame(() => resolve()));
  await camera.captureStill();
  await camera.shutdown?.();
  return {
    vid: spawned.find((c) => c.cmd === 'rpicam-vid')!,
    still: spawned.find((c) => c.cmd === 'rpicam-still' && !c.args.includes('--list-cameras'))!,
  };
}

/* --------------------------------------------------------- defaults --- */

describe('camera tuning — defaults (disabled)', () => {
  it('is off when unset or blank', () => {
    for (const env of [base, { ...base, CAMERA_TUNING_FILE: '', CAMERA_AWB_GAINS: '   ' }]) {
      const config = loadConfig(env);
      expect(config.CAMERA_TUNING_FILE).toBeUndefined();
      expect(config.CAMERA_AWB_GAINS).toBeUndefined();
    }
  });

  it('adds no tuning arguments: preview and still commands are exactly the previous ones', () => {
    expect(cameraTuningArgs()).toEqual([]);
    expect(cameraTuningArgs({})).toEqual([]);
    expect(buildPreviewArgs({ width: 640, height: 480, fps: 15 })).toEqual([
      '-t', '0', '--width', '640', '--height', '480', '--framerate', '15', '--codec', 'mjpeg', '--output', '-', '--nopreview',
    ]);
    expect(buildStillArgs({ width: 3280, height: 2464 })).toEqual([
      '-o', '-', '--width', '3280', '--height', '2464', '--nopreview', '-t', '1', '--quality', '95',
    ]);
  });

  it('the real provider spawns without --tuning-file / --awbgains by default', async () => {
    const fake = fakeRpicam();
    const camera = createRaspberryPiCameraProvider({ spawnFn: fake.spawnFn as never, apps: RPICAM_APPS });
    const { vid, still } = await previewThenCapture(camera, fake.spawned);
    for (const c of [vid, still]) {
      expect(c.args).not.toContain('--tuning-file');
      expect(c.args).not.toContain('--awbgains');
    }
  });
});

/* ----------------------------------------------------- valid values --- */

describe('camera tuning — valid settings', () => {
  it('parses AWB gains "red,blue"', () => {
    expect(parseAwbGains('1.45,1.05')).toEqual([1.45, 1.05]);
    expect(parseAwbGains(' 2 , 1.5 ')).toEqual([2, 1.5]);
    expect(parseAwbGains('0.1,8')).toEqual([0.1, 8]);
    expect(loadConfig({ ...base, CAMERA_AWB_GAINS: '1.45,1.05' }).CAMERA_AWB_GAINS).toEqual([1.45, 1.05]);
  });

  it('accepts the NoIR tuning path format; mock mode does not require the file to exist', () => {
    expect(tuningFilePathProblem(NOIR)).toBeNull();
    // A Mac dev .env may carry the Pi path: mock never reads it.
    expect(loadConfig({ ...base, CAMERA_TUNING_FILE: NOIR }).CAMERA_TUNING_FILE).toBe(NOIR);
  });

  it('real camera modes accept an existing, readable tuning file', () => {
    const config = loadConfig({ ...camOnly, CAMERA_TUNING_FILE: tuningJson, CAMERA_AWB_GAINS: '1.45,1.05' });
    expect(config).toMatchObject({ CAMERA_TUNING_FILE: tuningJson, CAMERA_AWB_GAINS: [1.45, 1.05] });
    expect(() => assertCameraTuning({ HARDWARE_MODE: 'raspberrypi', CAMERA_TUNING_FILE: NOIR }, () => true)).not.toThrow();
  });

  it('either setting can be used alone', () => {
    expect(cameraTuningArgs({ tuningFile: NOIR })).toEqual(['--tuning-file', NOIR]);
    expect(cameraTuningArgs({ awbGains: [1.45, 1.05] })).toEqual(['--awbgains', '1.45,1.05']);
  });
});

/* --------------------------------------------------- invalid values --- */

describe('camera tuning — invalid settings are refused at startup', () => {
  it.each([
    ['1.45'],
    ['1.45,1.05,1'],
    ['a,b'],
    ['-1,1'],
    ['0,1'],
    ['1,9'],
    ['1.45;reboot,1'],
    ['1.45,1.05 && reboot'],
    ['1e1,1'],
  ])('CAMERA_AWB_GAINS=%j', (value) => {
    expect(parseAwbGains(value)).toBeNull();
    expect(() => loadConfig({ ...base, CAMERA_AWB_GAINS: value })).toThrow(/CAMERA_AWB_GAINS must be "red,blue"/);
  });

  it.each([
    ['imx219_noir.json', /absolute path/],
    ['./imx219_noir.json', /absolute path/],
    ['--help.json', /absolute path/],
    ['/usr/share/libcamera/ipa/rpi/pisp/../../../../etc/x.json', /\.\./],
    ['/usr/share/libcamera/ipa/rpi/pisp/imx219_noir.txt', /\.json/],
    ['/usr/share/libcamera/ipa/rpi/pisp/imx219\nnoir.json', /control characters/],
  ])('CAMERA_TUNING_FILE=%j', (value, message) => {
    expect(tuningFilePathProblem(value)).toMatch(message);
    expect(() => loadConfig({ ...base, CAMERA_TUNING_FILE: value })).toThrow(/CAMERA_TUNING_FILE/);
  });

  it('real camera modes refuse a tuning file that does not exist or is not a file', () => {
    const missing = path.join(tmpDir, 'missing.json');
    expect(() => loadConfig({ ...camOnly, CAMERA_TUNING_FILE: missing })).toThrow(/CAMERA_TUNING_FILE not found or not readable/);
    const dir = path.join(tmpDir, 'adir.json');
    fs.mkdirSync(dir);
    expect(() => loadConfig({ ...camOnly, CAMERA_TUNING_FILE: dir })).toThrow(/not found or not readable/);
    expect(() =>
      loadConfig({ ...base, HARDWARE_MODE: 'raspberrypi', GPIO_MODE: 'raspberrypi', CAMERA_TUNING_FILE: missing }),
    ).toThrow(/not found or not readable/);
  });

  it('does not relax the clinical hardware checks', () => {
    expect(() => loadConfig({ ...base, HARDWARE_MODE: 'raspberrypi', GPIO_MODE: 'mock', CAMERA_AWB_GAINS: '1.45,1.05' })).toThrow(
      /pi-camera-only/,
    );
  });
});

/* ------------------------------------------------ command generation --- */

describe('camera tuning — command generation', () => {
  const tuning = { tuningFile: NOIR, awbGains: [1.45, 1.05] as const };

  it('appends the same tuning arguments to preview and still', () => {
    const extra = ['--tuning-file', NOIR, '--awbgains', '1.45,1.05'];
    expect(buildPreviewArgs({ width: 640, height: 480, fps: 15, tuning }).slice(-4)).toEqual(extra);
    expect(buildStillArgs({ width: 3280, height: 2464, tuning }).slice(-4)).toEqual(extra);
  });

  it('passes a path as ONE argv entry (no shell, no word splitting)', () => {
    const odd = '/opt/peeksee tuning/$(reboot) `id`;x.json';
    expect(tuningFilePathProblem(odd)).toBeNull();
    const args = cameraTuningArgs({ tuningFile: odd });
    expect(args).toEqual(['--tuning-file', odd]);
  });

  it('the real provider uses the configured tuning for BOTH the preview and the still', async () => {
    const fake = fakeRpicam();
    const camera = createCameraService(
      { HARDWARE_MODE: 'pi-camera-only', CAMERA_TUNING_FILE: NOIR, CAMERA_AWB_GAINS: [1.45, 1.05] },
      { spawnFn: fake.spawnFn as never, apps: RPICAM_APPS },
    ) as ReturnType<typeof createRaspberryPiCameraProvider>;
    expect(await camera.health()).toMatchObject({ status: 'ready', sensor: 'imx219' });
    const { vid, still } = await previewThenCapture(camera, fake.spawned);
    for (const c of [vid, still]) {
      const i = c.args.indexOf('--tuning-file');
      expect(c.args[i + 1]).toBe(NOIR);
      const j = c.args.indexOf('--awbgains');
      expect(c.args[j + 1]).toBe('1.45,1.05');
    }
    // spawn(cmd, argv) — never a shell string.
    for (const call of fake.spawnFn.mock.calls) {
      expect(Array.isArray(call[1])).toBe(true);
      expect(call).toHaveLength(2);
    }
    // --list-cameras detection is unchanged.
    expect(fake.spawnFn).toHaveBeenCalledWith('rpicam-still', ['--list-cameras']);
  });

  it('mock mode ignores the settings (no camera process at all)', async () => {
    const camera = createCameraService({ HARDWARE_MODE: 'mock', CAMERA_TUNING_FILE: NOIR, CAMERA_AWB_GAINS: [1.45, 1.05] });
    expect(camera.mode).toBe('mock');
    const shot = await camera.captureStill();
    expect(shot.provider).toBe('mock');
  });
});

import fs from 'node:fs';
import { z } from 'zod';
import { DEFAULT_CLINIC_TIMEZONE, isValidTimeZone } from './lib/clinicTime.js';

/** Blank env values (`CAMERA_TUNING_FILE=`) mean "not set". */
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** Manual AWB gain bounds (red, blue). Gains outside this are almost certainly typos. */
export const AWB_GAIN_MIN = 0.1;
export const AWB_GAIN_MAX = 8;

/**
 * CAMERA_TUNING_FILE format: an absolute path to a .json file, without
 * control characters or `..` segments. Existence is checked separately (and
 * only for the real camera modes) in assertCameraTuning.
 */
export function tuningFilePathProblem(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'must not contain control characters';
  if (!value.startsWith('/')) return 'must be an absolute path (e.g. /usr/share/libcamera/ipa/rpi/pisp/imx219_noir.json)';
  if (value.split('/').includes('..')) return 'must not contain ".." segments';
  if (!/\.json$/i.test(value)) return 'must be a libcamera tuning .json file';
  return null;
}

/** Parses CAMERA_AWB_GAINS "red,blue" (e.g. "1.45,1.05"); null when invalid. */
export function parseAwbGains(value: string): [number, number] | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(value);
  if (!m) return null;
  const gains: [number, number] = [Number(m[1]), Number(m[2])];
  return gains.every((g) => Number.isFinite(g) && g >= AWB_GAIN_MIN && g <= AWB_GAIN_MAX) ? gains : null;
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DB_PATH: z.string().min(1).default('./data/peeksee.db'),
  DB_KEY: z.string().min(16, 'DB_KEY must be at least 16 characters'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_MINUTES: z.coerce.number().int().positive().default(60),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  DATA_DIR: z.string().min(1).default('./data'),
  SUPERADMIN_EMAIL: z.string().email(),
  SUPERADMIN_PASSWORD: z.string().min(8, 'SUPERADMIN_PASSWORD must be at least 8 characters'),
  // This unit's code: prefix of every display Patient ID (e.g. PK01 → PK01-P0001).
  // Required in production; fixed once the first ID is issued (see db/displayIds.ts).
  // Require recorded care consent for online patient sign-up and before
  // screening. Default: on in production, off elsewhere (until the consent
  // screens ship in the redesign).
  CONSENT_REQUIRED: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  UNIT_CODE: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{2,8}$/, 'UNIT_CODE must be 2–8 uppercase letters or digits (e.g. PK01)')
    .optional(),
  // mock            synthetic frames (development/tests)
  // raspberrypi     the IMX219 fundus camera with its LED illumination (GPIO_MODE=raspberrypi) — the clinical unit
  // pi-camera-only  the real IMX219 camera WITHOUT illumination hardware: development only, every
  //                 capture is "Development / Not for clinical use" and can never be released.
  HARDWARE_MODE: z.enum(['mock', 'raspberrypi', 'pi-camera-only']).default('mock'),
  // --- Optional Raspberry Pi camera tuning (EXPERIMENTAL, off by default) ---
  // Applied to BOTH the live preview and the still capture (real camera modes
  // only; the mock camera ignores them). Unset = the camera apps' auto-detected
  // tuning file and automatic white balance — the existing behaviour.
  CAMERA_TUNING_FILE: z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .superRefine((v, ctx) => {
        const problem = tuningFilePathProblem(v);
        if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `CAMERA_TUNING_FILE ${problem}` });
      })
      .optional(),
  ),
  CAMERA_AWB_GAINS: z.preprocess(
    blankToUndefined,
    z
      .string()
      .transform((v, ctx) => {
        const gains = parseAwbGains(v);
        if (!gains) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `CAMERA_AWB_GAINS must be "red,blue" gains between ${AWB_GAIN_MIN} and ${AWB_GAIN_MAX} (e.g. 1.45,1.05)`,
          });
          return z.NEVER;
        }
        return gains;
      })
      .optional(),
  ),
  INFERENCE_MODE: z.enum(['mock', 'onnx']).default('mock'),
  PRINTER_MODE: z.enum(['mock', 'cups']).default('mock'),
  GPIO_MODE: z.enum(['mock', 'raspberrypi']).default('mock'),
  PWM_CHIP: z.string().default('pwmchip2'),
  PWM_PERIOD_NS: z.coerce.number().int().positive().default(1_000_000),
  // Illumination safety profile (JSON) recording the electrical and optical-
  // safety validation and the validated LED limits. Unset/incomplete =
  // physical illumination LOCKED (services/gpio/illuminationSafety.ts).
  // No default exists: there are no validated limits yet.
  ILLUMINATION_SAFETY_PROFILE: z.string().trim().min(1).optional(),
  REGISTER_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  REGISTER_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  // Sign-ins are less abused than registrations; a shared kiosk must never
  // lock its operators out after a handful of attempts.
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  // --- Vision sidecar (Increment 3) ---
  SIDECAR_URL: z.string().min(1).default('http://127.0.0.1:8400'),
  SIDECAR_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  GRADCAM_BUDGET_MS: z.coerce.number().int().nonnegative().default(500),
  // --- Capture (triple-shot temporal averaging) ---
  CAPTURE_SHOTS: z.coerce.number().int().min(1).max(5).default(3),
  // --- Printing ---
  PRINTER_NAME: z.string().default(''),
  // --- Mock provider failure injection (mock providers only; production paths unaffected) ---
  MOCK_CAMERA_FAIL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  MOCK_PRINTER_FAIL: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // --- Patient email verification (real SMTP only — no mock mode) ---
  // SMTP is OPTIONAL: an offline Pi runs without it and emails wait in the
  // outbox until a relay is configured and reachable. It is all-or-nothing
  // (see SMTP_VARS): set none or all five. No defaults: a value is never
  // borrowed from some other account.
  // EMAIL_MODE is a legacy variable: accepted and IGNORED.
  EMAIL_MODE: z.string().optional(),
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: z.coerce.number().int().positive().optional(),
  SMTP_USER: z.string().trim().optional(),
  // Google app passwords are displayed with spaces — strip all whitespace.
  SMTP_PASS: z
    .string()
    .transform((v) => v.replace(/\s+/g, ''))
    .optional(),
  // The only sender address. Every outgoing email uses it as "from".
  SMTP_FROM: z.string().trim().optional(),
  // Base URL for links inside emails (the verification link is built from
  // this). Must be reachable from the patient's phone — set it to the unit's
  // LAN address / hostname in production, never localhost.
  APP_BASE_URL: z.string().optional(),
  EMAIL_VERIFICATION_TTL_MINUTES: z.coerce.number().int().positive().default(24 * 60),
  // Patient password recovery (audit H4): how long a reset link works, and
  // how many recovery requests one address (IP) may make per 15 minutes.
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().max(24 * 60).default(30),
  PASSWORD_RESET_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  /** IANA zone of the clinic's calendar: "today", per-day and per-month counts (audit M4). */
  CLINIC_TIMEZONE: z
    .string()
    .trim()
    .default(DEFAULT_CLINIC_TIMEZONE)
    .refine(isValidTimeZone, 'CLINIC_TIMEZONE must be an IANA time zone such as Asia/Manila'),
});

export type AppConfig = z.infer<typeof envSchema>;

const SMTP_VARS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // MAIL_FROM used to take priority over SMTP_FROM, so a stale value left in
  // the shell or an old env file silently changed the sender. Refuse it.
  if (env.MAIL_FROM !== undefined) {
    throw new Error('MAIL_FROM is no longer supported — remove it (shell, .env, or EnvironmentFile) and set SMTP_FROM instead');
  }
  // All five or none. None = email off (outbox holds messages); a partial
  // set is almost always a typo, so it still fails loudly.
  const missingSmtp = SMTP_VARS.filter((key) => !env[key]?.trim());
  if (missingSmtp.length > 0 && missingSmtp.length < SMTP_VARS.length) {
    throw new Error(
      `Incomplete SMTP settings — missing: ${missingSmtp.join(', ')}. Set all five SMTP_* variables, or none to run without email (messages are queued).`,
    );
  }
  if (env.NODE_ENV === 'production' && !env.UNIT_CODE?.trim()) {
    throw new Error('UNIT_CODE is required in production (e.g. UNIT_CODE=PK01): it prefixes every Patient ID this unit issues');
  }
  const result = envSchema.safeParse(env);
  if (result.success) {
    assertHardwareModes(result.data);
    assertCameraTuning(result.data);
  }
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  // Development/test default; production must set it (checked above).
  return {
    ...result.data,
    UNIT_CODE: result.data.UNIT_CODE ?? DEV_UNIT_CODE,
    CONSENT_REQUIRED: result.data.CONSENT_REQUIRED ?? result.data.NODE_ENV === 'production',
  };
}

/**
 * Camera-only development mode is separated from the clinical hardware
 * configuration explicitly (never inferred):
 *  - HARDWARE_MODE=pi-camera-only never drives GPIO/LEDs, so GPIO_MODE must stay mock;
 *  - HARDWARE_MODE=raspberrypi is the clinical unit and needs its LEDs
 *    (GPIO_MODE=raspberrypi). A Pi camera without illumination must be
 *    configured as pi-camera-only, so its captures are marked non-clinical.
 */
export function assertHardwareModes(config: Pick<AppConfig, 'HARDWARE_MODE' | 'GPIO_MODE'>): void {
  // The mock camera never needs real light, and every mock capture runs the
  // illumination sequence: physical LEDs would flash for simulated images.
  if (config.HARDWARE_MODE === 'mock' && config.GPIO_MODE !== 'mock') {
    throw new Error(
      'HARDWARE_MODE=mock (simulated camera) cannot drive physical LEDs: set GPIO_MODE=mock. Physical illumination is only for HARDWARE_MODE=raspberrypi, and stays locked until the hardware is validated.',
    );
  }
  if (config.HARDWARE_MODE === 'pi-camera-only' && config.GPIO_MODE !== 'mock') {
    throw new Error(
      'HARDWARE_MODE=pi-camera-only never uses the LEDs: set GPIO_MODE=mock (or use HARDWARE_MODE=raspberrypi with the illumination hardware installed)',
    );
  }
  if (config.HARDWARE_MODE === 'raspberrypi' && config.GPIO_MODE !== 'raspberrypi') {
    throw new Error(
      'HARDWARE_MODE=raspberrypi is the clinical configuration and needs the LED illumination (GPIO_MODE=raspberrypi). For the Pi camera without LEDs set HARDWARE_MODE=pi-camera-only (development, not for clinical use).',
    );
  }
}

/**
 * A configured tuning file must exist and be readable when the real camera
 * will use it — a missing file would otherwise surface only as a camera-app
 * failure at the first preview. Mock mode never reads it (a Mac .env may
 * carry the Pi path), so it is not checked there.
 */
export function assertCameraTuning(
  config: Pick<AppConfig, 'HARDWARE_MODE' | 'CAMERA_TUNING_FILE'>,
  fileCheck: (p: string) => boolean = isReadableFile,
): void {
  if (config.HARDWARE_MODE === 'mock' || !config.CAMERA_TUNING_FILE) return;
  if (!fileCheck(config.CAMERA_TUNING_FILE)) {
    throw new Error(
      `CAMERA_TUNING_FILE not found or not readable: ${config.CAMERA_TUNING_FILE} (on a Pi 5 the tuning files live in /usr/share/libcamera/ipa/rpi/pisp/; remove the variable to use the default tuning)`,
    );
  }
}

function isReadableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export const DEV_UNIT_CODE = 'PK01';

export const DEFAULT_TEST_CONFIG: AppConfig = {
  UNIT_CODE: DEV_UNIT_CODE,
  CONSENT_REQUIRED: false,
  NODE_ENV: 'test',
  PORT: 0,
  DB_PATH: ':memory:',
  DB_KEY: 'test-key-0123456789abcdef',
  JWT_SECRET: 'test-secret-0123456789abcdef',
  JWT_EXPIRES_MINUTES: 60,
  COOKIE_SECURE: false,
  DATA_DIR: ':tmp:',
  SUPERADMIN_EMAIL: 'superadmin@test.local',
  SUPERADMIN_PASSWORD: 'superadmin-test-pw',
  CLINIC_TIMEZONE: DEFAULT_CLINIC_TIMEZONE,
  HARDWARE_MODE: 'mock',
  INFERENCE_MODE: 'mock',
  PRINTER_MODE: 'mock',
  GPIO_MODE: 'mock',
  PWM_CHIP: 'pwmchip2',
  PWM_PERIOD_NS: 1_000_000,
  REGISTER_RATE_LIMIT_MAX: 1000,
  REGISTER_RATE_LIMIT_WINDOW_MS: 60_000,
  LOGIN_RATE_LIMIT_MAX: 1000,
  LOGIN_RATE_LIMIT_WINDOW_MS: 60_000,
  SIDECAR_URL: 'http://127.0.0.1:8400',
  SIDECAR_TIMEOUT_MS: 15_000,
  GRADCAM_BUDGET_MS: 500,
  CAPTURE_SHOTS: 3,
  PRINTER_NAME: '',
  MOCK_CAMERA_FAIL: false,
  MOCK_PRINTER_FAIL: false,
  EMAIL_MODE: undefined,
  SMTP_HOST: undefined,
  SMTP_PORT: undefined,
  SMTP_USER: undefined,
  SMTP_PASS: undefined,
  SMTP_FROM: undefined,
  APP_BASE_URL: undefined,
  EMAIL_VERIFICATION_TTL_MINUTES: 24 * 60,
  PASSWORD_RESET_TTL_MINUTES: 30,
  PASSWORD_RESET_RATE_LIMIT_MAX: 1000,
};

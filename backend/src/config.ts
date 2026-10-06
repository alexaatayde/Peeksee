import { z } from 'zod';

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
  HARDWARE_MODE: z.enum(['mock', 'raspberrypi']).default('mock'),
  INFERENCE_MODE: z.enum(['mock', 'onnx']).default('mock'),
  PRINTER_MODE: z.enum(['mock', 'cups']).default('mock'),
  GPIO_MODE: z.enum(['mock', 'raspberrypi']).default('mock'),
  PWM_CHIP: z.string().default('pwmchip2'),
  PWM_PERIOD_NS: z.coerce.number().int().positive().default(1_000_000),
  REGISTER_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  REGISTER_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return result.data;
}

export const DEFAULT_TEST_CONFIG: AppConfig = {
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
  HARDWARE_MODE: 'mock',
  INFERENCE_MODE: 'mock',
  PRINTER_MODE: 'mock',
  GPIO_MODE: 'mock',
  PWM_CHIP: 'pwmchip2',
  PWM_PERIOD_NS: 1_000_000,
  REGISTER_RATE_LIMIT_MAX: 1000,
  REGISTER_RATE_LIMIT_WINDOW_MS: 60_000,
};

'use strict';

const { z } = require('zod');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),

  WEBHOOK_SECRET: z.string().default('whsec_aiopen_r2_test'),

  ADMIN_EMAIL: z.string().email().default('admin@tomato.local'),
  ADMIN_PASSWORD: z.string().min(8).default('admin_password_change_me'),

  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),

  LLM_API_KEY: z.string().optional(),
  LLM_BASE_URL: z.string().url().optional(),
  LLM_MODEL: z.string().optional(),

  ENABLE_EVAL: z
    .string()
    .transform((v) => v === 'true')
    .default('false'),
});

function loadEnv() {
  const result = schema.safeParse(process.env);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    console.error('❌  Environment validation failed:\n' + issues);
    process.exit(1);
  }
  return result.data;
}

module.exports = loadEnv();

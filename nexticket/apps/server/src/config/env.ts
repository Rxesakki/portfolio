import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Environment configuration, validated once at startup. Secrets come only from the
 * environment (or an env file the operator controls) and are never hardcoded.
 */
const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /** Comma-separated origins allowed for browser clients. Electron uses a custom scheme. */
  CORS_ORIGINS: z.string().default(''),
  /** Number of reverse proxies (Nginx) in front of the API, for correct client IPs. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),

  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().default(3306),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_NAME: z
    .string()
    .regex(/^[A-Za-z0-9_]+$/, 'DB_NAME may only contain letters, digits and underscores'),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(200).default(10),
  DB_SSL: bool.default(false),
  /** PEM file of the CA that signed the MySQL server certificate (optional with DB_SSL). */
  DB_SSL_CA: z.string().min(1).optional(),
  /** Set false only with a private DB_SSL_CA whose certs don't name the host (MySQL auto-generated certs). */
  DB_SSL_VERIFY_HOSTNAME: bool.default(true),

  /** 32-byte key (base64) used to encrypt mailbox secrets and secret settings at rest. */
  NEXTICKET_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
  /** HMAC secret for access tokens (>= 32 bytes of entropy). */
  JWT_ACCESS_SECRET: z.string().min(43, 'use at least 32 random bytes (base64)'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),

  /**
   * One-time secret required to create the first Super Admin (POST /api/setup). Stops anyone
   * who reaches a fresh server before the administrator from claiming it. Required in production.
   */
  NEXTICKET_SETUP_TOKEN: z.string().min(24, 'use at least 24 random characters').optional(),
  /** Login attempts allowed per client IP + identifier per minute (account lockout applies too). */
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(10),
  /** All sign-in attempts from one client IP per minute, whatever the account (office NATs share an IP). */
  LOGIN_RATE_LIMIT_PER_IP_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(60),
  /** Absolute session lifetime: a refreshed session still ends this many days after sign-in. */
  SESSION_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  /** Microsoft Graph endpoints. Override only for national clouds (e.g. graph.microsoft.us). */
  GRAPH_API_URL: z.url().default('https://graph.microsoft.com/v1.0').transform((u) => u.replace(/\/+$/, '')),
  GRAPH_LOGIN_URL: z.url().default('https://login.microsoftonline.com').transform((u) => u.replace(/\/+$/, '')),
  /** Address users open NexTicket at (e.g. https://desk.example.com), for links in emails such as password resets. */
  APP_PUBLIC_URL: z.url().optional().transform((u) => u?.replace(/\/+$/, '')),

  STORAGE_DIR: z.string().default('./storage'),
  /** ClamAV daemon (clamd) for attachment scanning. Unset: files stay PENDING (not scanned). */
  CLAMAV_HOST: z.string().min(1).optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  BACKUP_DIR: z.string().default('./backups'),
  /** Disable background workers (e.g. for a pure API replica or in tests). */
  WORKERS_ENABLED: bool.default(true),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production') {
    if (env.APP_PUBLIC_URL && !env.APP_PUBLIC_URL.startsWith('https://')) {
      ctx.addIssue({ code: 'custom', path: ['APP_PUBLIC_URL'], message: 'must use https in production' });
    }
    for (const key of ['GRAPH_API_URL', 'GRAPH_LOGIN_URL'] as const) {
      if (!env[key].startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must use https in production' });
      }
    }
  }
  if (env.NODE_ENV === 'production' && !env.NEXTICKET_SETUP_TOKEN) {
    ctx.addIssue({
      code: 'custom',
      path: ['NEXTICKET_SETUP_TOKEN'],
      message: 'required in production (protects first-time Super Admin setup)',
    });
  }
});

export type Env = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/** Secrets that may be given as a file path instead (Docker secrets: NAME_FILE=/run/secrets/name). */
export const FILE_SECRETS = ['DB_PASSWORD', 'NEXTICKET_ENCRYPTION_KEY', 'JWT_ACCESS_SECRET', 'NEXTICKET_SETUP_TOKEN'] as const;

/**
 * Fills NAME from the file named by NAME_FILE (trailing newline removed), so secrets can come
 * from mounted files rather than environment variables. Setting both is an error.
 */
export function resolveFileSecrets(
  source: Record<string, string | undefined>,
  read: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): Record<string, string | undefined> {
  const out = { ...source };
  const problems: string[] = [];
  for (const name of FILE_SECRETS) {
    const file = source[`${name}_FILE`];
    if (!file) continue;
    if (source[name]) {
      problems.push(`${name}: set either ${name} or ${name}_FILE, not both`);
      continue;
    }
    try {
      out[name] = read(file).replace(/\r?\n$/, '');
    } catch {
      problems.push(`${name}_FILE: cannot read the file it names`);
    }
  }
  if (problems.length) throw new ConfigError(problems);
  return out;
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = EnvSchema.safeParse(resolveFileSecrets(source));
  if (!result.success) {
    // Report which keys are wrong without echoing their values (they may be secrets).
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return result.data;
}

let cached: Env | undefined;

export function loadEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

import path from 'path';
import dotenv from 'dotenv';

// Load repo-root .env in local dev. In production (Railway) vars come from the environment.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const REQUIRED_VARS = ['DATABASE_URL', 'SESSION_SECRET', 'PROMETHEUS_TOKEN', 'NODE_ENV'] as const;
const NODE_ENVS = ['development', 'production', 'test'] as const;

/** Plain decimal digits only: Number() alone would also accept '1e3', '0x20' or '0b11'. */
const NON_NEGATIVE_INTEGER = /^\d+$/;

type NodeEnv = (typeof NODE_ENVS)[number];

/**
 * Request counts per window for the REST rate limits (docs/architecture/security.md §6).
 * Each can be raised with an optional env var; these values are the defaults and the minimums,
 * so a misconfigured environment can never run with weaker brute-force protection than §6 sets.
 * Windows are fixed (see server/src/auth/rateLimits.ts).
 */
export const RATE_LIMIT_DEFAULTS = {
  /** POST /auth/login, per IP per 15 minutes. */
  login: 10,
  /** POST /auth/register, per IP per hour. */
  register: 5,
  /** POST /auth/reset-password, per IP per hour. */
  resetPassword: 5,
  /** POST /bug-reports, per user per hour. */
  bugReports: 10,
  /** PATCH /users/me wrong-password (401) responses, per IP per 15 minutes. */
  currentPassword: 10,
} as const;

export type RateLimits = { -readonly [K in keyof typeof RATE_LIMIT_DEFAULTS]: number };

/** Env var for each limit. */
export const RATE_LIMIT_ENV_VARS: { [K in keyof RateLimits]: string } = {
  login: 'RATE_LIMIT_LOGIN',
  register: 'RATE_LIMIT_REGISTER',
  resetPassword: 'RATE_LIMIT_RESET_PASSWORD',
  bugReports: 'RATE_LIMIT_BUG_REPORTS',
  currentPassword: 'RATE_LIMIT_CURRENT_PASSWORD',
};

export interface Config {
  databaseUrl: string;
  sessionSecret: string;
  prometheusToken: string;
  nodeEnv: NodeEnv;
  port: number;
  isProduction: boolean;
  /** Origin allowed by CORS. Production: APP_ORIGIN. Otherwise: the Vite dev server. */
  corsOrigin: string;
  /** Number of reverse-proxy hops to trust for the client IP (Express `trust proxy`). */
  trustProxyHops: number;
  /** REST rate-limit counts; see RATE_LIMIT_DEFAULTS. */
  rateLimits: RateLimits;
}

function loadRateLimits(env: NodeJS.ProcessEnv): RateLimits {
  const limits = { ...RATE_LIMIT_DEFAULTS } as RateLimits;
  for (const key of Object.keys(RATE_LIMIT_DEFAULTS) as (keyof RateLimits)[]) {
    const name = RATE_LIMIT_ENV_VARS[key];
    // Blank counts as unset, like TRUST_PROXY_HOPS.
    const raw = env[name]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    const min = RATE_LIMIT_DEFAULTS[key];
    if (!NON_NEGATIVE_INTEGER.test(raw) || value < min) {
      throw new Error(`Invalid ${name} "${env[name]}". Expected an integer of at least ${min} (docs/architecture/security.md §6).`);
    }
    limits[key] = value;
  }
  return limits;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing = REQUIRED_VARS.filter((key) => !env[key] || env[key]!.trim() === '');
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        `Copy .env.example to .env and fill in every key.`,
    );
  }

  const nodeEnv = env.NODE_ENV as NodeEnv;
  if (!NODE_ENVS.includes(nodeEnv)) {
    throw new Error(`Invalid NODE_ENV "${env.NODE_ENV}". Expected one of: ${NODE_ENVS.join(', ')}.`);
  }

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid PORT "${env.PORT}". Expected a positive integer.`);
  }

  // In production the CORS origin must be stated explicitly; never fall back to a default.
  const appOrigin = env.APP_ORIGIN?.trim();
  if (nodeEnv === 'production' && !appOrigin) {
    throw new Error('Missing required environment variable APP_ORIGIN (required when NODE_ENV=production).');
  }
  if (appOrigin && !/^https?:\/\/[^/]+$/.test(appOrigin)) {
    throw new Error(`Invalid APP_ORIGIN "${appOrigin}". Expected an origin like https://example.com (no path).`);
  }
  // Production sends HSTS and upgrade-insecure-requests (server/src/http/security.ts), which make
  // browsers load everything over HTTPS: an http:// origin would be a broken, half-upgraded app.
  if (nodeEnv === 'production' && appOrigin && !appOrigin.startsWith('https://')) {
    throw new Error(`Invalid APP_ORIGIN "${appOrigin}". It must be https:// when NODE_ENV=production.`);
  }

  // Railway puts one proxy in front of the app, so production trusts one hop by default.
  // Locally there is no proxy, so X-Forwarded-For is ignored unless explicitly enabled.
  // An empty or blank value counts as unset, so it cannot silently become 0 behind Railway.
  const trustProxyHopsRaw = env.TRUST_PROXY_HOPS?.trim() || (nodeEnv === 'production' ? '1' : '0');
  const trustProxyHops = Number(trustProxyHopsRaw);
  if (!NON_NEGATIVE_INTEGER.test(trustProxyHopsRaw)) {
    throw new Error(`Invalid TRUST_PROXY_HOPS "${env.TRUST_PROXY_HOPS}". Expected a non-negative integer.`);
  }

  return {
    databaseUrl: env.DATABASE_URL!,
    sessionSecret: env.SESSION_SECRET!,
    prometheusToken: env.PROMETHEUS_TOKEN!,
    nodeEnv,
    port,
    isProduction: nodeEnv === 'production',
    corsOrigin: nodeEnv === 'production' ? appOrigin! : 'http://localhost:5173',
    trustProxyHops,
    rateLimits: loadRateLimits(env),
  };
}

export const config = loadConfig();

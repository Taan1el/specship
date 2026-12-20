// Server settings, read once from the environment and checked at start, so a
// bad value stops the process with a clear message instead of being ignored.

export type RateLimitConfig = {
  /** GET requests per minute per client address on /api. */
  readRpm: number
  /** POST and PATCH requests per minute per client address on /api. */
  writeRpm: number
}

export type AppConfig = {
  port: number
  /** Number of reverse proxies in front of the server whose X-Forwarded-For entries are believed. 0 means none. */
  trustProxyHops: number
  logLevel: string
  rateLimit: RateLimitConfig
  shutdownTimeoutMs: number
}

export class ConfigError extends Error {}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']

export const DEFAULT_RATE_LIMITS: RateLimitConfig = { readRpm: 600, writeRpm: 60 }

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw.trim())
  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new ConfigError(`${name} must be a whole number between ${min} and ${max}, got "${raw}".`)
  }
  return value
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const underTest = env.NODE_ENV === 'test' || env.VITEST !== undefined
  const logLevel = (env.LOG_LEVEL ?? (underTest ? 'silent' : 'info')).trim().toLowerCase()
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${env.LOG_LEVEL}".`)
  }

  return {
    port: integer(env, 'PORT', 4175, 1, 65535),
    // A hop count, never "true": trusting every X-Forwarded-For entry would let
    // any caller pick the address the rate limits count against.
    trustProxyHops: integer(env, 'TRUST_PROXY', 0, 0, 10),
    logLevel,
    rateLimit: {
      readRpm: integer(env, 'RATE_LIMIT_READ_RPM', DEFAULT_RATE_LIMITS.readRpm, 1, 100000),
      writeRpm: integer(env, 'RATE_LIMIT_WRITE_RPM', DEFAULT_RATE_LIMITS.writeRpm, 1, 100000),
    },
    shutdownTimeoutMs: integer(env, 'SHUTDOWN_TIMEOUT_MS', 10000, 100, 120000),
  }
}

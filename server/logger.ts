import pino, { type DestinationStream, type Logger } from 'pino'

export type { Logger } from 'pino'

const REDACTED = '[redacted]'

// Where a secret could end up if a request, header set or settings object were
// ever logged. Nothing logs these today; the list keeps it that way.
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'cookie',
  'password',
  'token',
  'secret',
  'connectionString',
  'databaseUrl',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.token',
  '*.secret',
  '*.connectionString',
  '*.databaseUrl',
]

// A Postgres URL carries its password between "//user:" and "@".
const URL_PASSWORD = /(postgres(?:ql)?:\/\/[^:/\s@]+:)[^@\s]+@/gi

/** Removes database passwords from text, such as an error message that quotes the connection string. */
export function scrubSecrets(text: string): string {
  return text.replace(URL_PASSWORD, `$1${REDACTED}@`)
}

/**
 * Makes a value that came from a caller safe to put in a log line: control
 * characters, including CR and LF, become spaces, and long values are cut.
 */
export function cleanForLog(value: unknown, max = 200): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}

export function createLogger(level = 'info', destination?: DestinationStream): Logger {
  const config = {
    level,
    base: { service: 'specship' },
    timestamp: pino.stdTimeFunctions.isoTime,
    serializers: {
      err: (error: Error) => {
        const plain = pino.stdSerializers.err(error)
        return {
          ...plain,
          message: scrubSecrets(String(plain.message)),
          stack: plain.stack ? scrubSecrets(plain.stack) : plain.stack,
        }
      },
    },
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    formatters: {
      level: (label: string) => ({ level: label }),
    },
  }
  return destination ? pino(config, destination) : pino(config)
}

import crypto from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import type { Logger } from './logger.js'
import { cleanForLog } from './logger.js'
import { sendProblem } from './problem.js'

declare global {
  // Express merges these into its Request type.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id?: string
      log?: Logger
    }
  }
}

// The API answers JSON only and is never framed or used as a page, so its
// policy allows nothing. The browser app is served by Vite or GitHub Pages,
// which carry their own policy (localBuild.ts).
const API_CSP_DIRECTIVES: Record<string, string[]> = {
  'default-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"],
  'frame-ancestors': ["'none'"],
}

const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=()'

/** Security headers on every response. */
export function securityHeaders(): RequestHandler[] {
  const base = helmet({
    contentSecurityPolicy: { useDefaults: false, directives: API_CSP_DIRECTIVES },
    strictTransportSecurity: { maxAge: 63072000, includeSubDomains: true },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    xFrameOptions: { action: 'deny' },
  })
  const extras = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY)
    next()
  }
  return [base, extras]
}

/** Spec data changes often and can be private, so no cache keeps a copy. */
export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store')
  next()
}

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH'])

/**
 * The API reads JSON bodies only. A body sent as any other type is refused
 * with 415 instead of being skipped by the parser and read as empty.
 */
export function requireJsonBody(req: Request, res: Response, next: NextFunction): void {
  if (!BODY_METHODS.has(req.method)) return next()
  const length = req.headers['content-length']
  const hasBody = (length !== undefined && length !== '0') || req.headers['transfer-encoding'] !== undefined
  if (!hasBody || req.is('application/json') || req.is('application/*+json')) return next()
  sendProblem(req, res, 415, {
    code: 'UNSUPPORTED_MEDIA_TYPE',
    error: 'Request body must be JSON',
    detail: 'Send the request body as JSON with the header Content-Type: application/json.',
  })
}

// Letters, digits, dot, dash and underscore only, 8 to 64 characters, so an id
// from outside can never carry a line break or a long value into the logs.
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/

export function requestId(incoming: unknown): string {
  return typeof incoming === 'string' && VALID_REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID()
}

/** Gives every request an id, echoes it as X-Request-Id and logs one line when the response is sent. */
export function requestContext(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const id = requestId(req.headers['x-request-id'])
    const log = logger.child({ request_id: id })
    req.id = id
    req.log = log
    res.setHeader('X-Request-Id', id)

    const started = process.hrtime.bigint()
    res.on('finish', () => {
      const path = req.originalUrl.split('?')[0]
      // Probes run every few seconds; logging them would bury the real traffic.
      if (path === '/livez' || path === '/readyz') return
      const status = res.statusCode
      const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'
      log[level](
        {
          event: 'request.completed',
          method: req.method,
          // The path only: query strings are not kept in the logs.
          path: cleanForLog(path),
          status,
          duration_ms: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10,
          ip: cleanForLog(req.ip, 64),
        },
        'request completed',
      )
    })
    next()
  }
}

/**
 * Limits how often one client address may call the API. The address is
 * `req.ip`, which follows X-Forwarded-For only for as many proxies as
 * TRUST_PROXY names.
 */
export function addressRateLimit(name: 'read' | 'write', limitPerMinute: number): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit: limitPerMinute,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // A hop count is checked in config.ts; the library's own proxy checks
    // would only warn about the same settings.
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (req, res, _next, options) => {
      const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime
      const seconds = resetTime
        ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
        : Math.ceil(options.windowMs / 1000)
      req.log?.warn({ event: 'rate_limit.exceeded', bucket: name, limit_per_minute: limitPerMinute }, 'client address rate limit exceeded')
      sendProblem(req, res, 429, {
        code: 'RATE_LIMITED',
        error: 'Too many requests',
        detail: `Too many ${name === 'write' ? 'changes' : 'requests'} from this address (limit ${limitPerMinute} a minute). Wait ${seconds} seconds, then try again.`,
        headers: { 'Retry-After': String(seconds) },
      })
    },
  })
}

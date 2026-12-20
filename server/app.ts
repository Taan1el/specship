import { createHash } from 'node:crypto'
import express from 'express'
import { z, ZodError } from 'zod'
import type { ProductSpec } from '../shared/spec.js'
import { DEFAULT_RATE_LIMITS, type RateLimitConfig } from './config.js'
import type { Readiness } from './lifecycle.js'
import { createLogger, type Logger } from './logger.js'
import { addressRateLimit, noStore, requestContext, requireJsonBody, securityHeaders } from './middleware.js'
import { sendProblem } from './problem.js'
import type { ServerSpecStore } from './specStore.js'
import { createSpecSchema, statusSchema } from './validation.js'

export type AppOptions = {
  logger?: Logger
  readiness?: Readiness
  rateLimit?: RateLimitConfig
  trustProxyHops?: number
}

// The largest valid spec is about 18,000 characters of text; 64 kB leaves
// room for JSON escaping and multi-byte characters.
export const JSON_BODY_LIMIT = '64kb'

// The server takes exactly these fields; anything else is refused rather than dropped.
const createBody = z.strictObject(createSpecSchema.shape)
const statusBody = z.strictObject(statusSchema.shape)
const specId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'Spec ids are letters, digits, dot, dash or underscore, up to 100 characters')

/** A strong validator for one spec's stored state: any change to any field gives a new value. */
export function specEtag(spec: ProductSpec): string {
  return `"${createHash('sha256').update(JSON.stringify(spec)).digest('base64url').slice(0, 27)}"`
}

/** True when an If-Match header names this ETag (or `*`). Weak validators never match, as RFC 9110 requires. */
function ifMatchAllows(header: string, etag: string): boolean {
  return header
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === '*' || value === etag)
}

function validationProblem(issues: { path: PropertyKey[]; message: string }[]) {
  return {
    code: 'VALIDATION_ERROR',
    error: 'Invalid request',
    detail: issues
      .slice(0, 3)
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
      .join('; '),
    extra: {
      issues: issues.map((issue) => ({ path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)), message: issue.message })),
    },
  }
}

/** Routes that take no query string say so, instead of ignoring parameters a caller expected to work. */
const noQuery: express.RequestHandler = (request, response, next) => {
  const names = Object.keys(request.query)
  if (names.length === 0) return next()
  sendProblem(request, response, 400, validationProblem(names.map((name) => ({ path: [name], message: `Unknown query parameter "${name.slice(0, 40)}"` }))))
}

export function createApp(store: ServerSpecStore, options: AppOptions = {}) {
  const app = express()
  const logger = options.logger ?? createLogger('silent')
  const readiness = options.readiness ?? { shuttingDown: false }
  const limits = options.rateLimit ?? DEFAULT_RATE_LIMITS

  app.disable('x-powered-by')
  app.set('trust proxy', options.trustProxyHops ?? 0)
  // The handlers send their own ETags; Express's weak body hashes would only add a second kind.
  app.set('etag', false)

  app.use(requestContext(logger))
  app.use(securityHeaders())

  // Probes stay outside /api and its rate limits, so an orchestrator polling them never gets a 429.
  app.get('/livez', noStore, (_request, response) => {
    response.json({ ok: true })
  })

  app.get('/readyz', noStore, async (request, response) => {
    if (readiness.shuttingDown) {
      sendProblem(request, response, 503, { code: 'SHUTTING_DOWN', error: 'Server is shutting down' })
      return
    }
    try {
      await store.ping?.()
      response.json({ ok: true })
    } catch (error) {
      request.log?.error({ event: 'readiness.failed', err: error }, 'store is not reachable')
      sendProblem(request, response, 503, { code: 'STORE_UNAVAILABLE', error: 'Storage is not reachable', detail: 'The spec store is not answering. Check the database connection.' })
    }
  })

  const readLimit = addressRateLimit('read', limits.readRpm)
  const writeLimit = addressRateLimit('write', limits.writeRpm)
  app.use('/api', noStore, (request, response, next) =>
    (request.method === 'GET' || request.method === 'HEAD' ? readLimit : writeLimit)(request, response, next),
  )
  app.use('/api', requireJsonBody, express.json({ limit: JSON_BODY_LIMIT }))

  app.get('/api/health', (_request, response) => {
    response.json({ ok: true })
  })

  async function findSpec(id: string) {
    if (store.get) return store.get(id)
    return (await store.list()).find((spec) => spec.id === id) ?? null
  }

  function sendSpec(response: express.Response, spec: ProductSpec, status = 200) {
    response.status(status).setHeader('ETag', specEtag(spec))
    response.json(spec)
  }

  app.get('/api/specs', noQuery, async (_request, response, next) => {
    try {
      response.json(await store.list())
    } catch (error) {
      next(error)
    }
  })

  app.post('/api/specs', noQuery, async (request, response, next) => {
    try {
      const input = createBody.parse(request.body)
      const spec = await store.create(input)
      request.log?.info({ event: 'spec.created', spec_id: spec.id }, 'spec created')
      response.setHeader('Location', `/api/specs/${encodeURIComponent(spec.id)}`)
      sendSpec(response, spec, 201)
    } catch (error) {
      next(error)
    }
  })

  app.get('/api/specs/:id', noQuery, async (request, response, next) => {
    try {
      const id = specId.parse(request.params.id)
      const spec = await findSpec(id)
      if (!spec) {
        sendProblem(request, response, 404, { code: 'SPEC_NOT_FOUND', error: 'Spec not found' })
        return
      }
      sendSpec(response, spec)
    } catch (error) {
      next(error)
    }
  })

  app.patch('/api/specs/:id/status', noQuery, async (request, response, next) => {
    try {
      const id = specId.parse(request.params.id)
      const { status } = statusBody.parse(request.body)
      const ifMatch = request.get('If-Match')

      let spec: ProductSpec | null
      if (ifMatch === undefined) {
        // If-Match stays optional, so clients that never read an ETag keep working.
        spec = await store.updateStatus(id, status)
      } else {
        const current = await findSpec(id)
        if (current && !ifMatchAllows(ifMatch, specEtag(current))) {
          sendProblem(request, response, 412, {
            code: 'SPEC_CHANGED',
            error: 'Spec has changed',
            detail: 'Someone changed this spec after you loaded it. Load it again, then repeat the change.',
          })
          return
        }
        const result = current && store.updateStatusIfUnchanged
          ? await store.updateStatusIfUnchanged(id, status, current.updatedAt)
          : current && (await store.updateStatus(id, status))
        if (result === 'changed') {
          sendProblem(request, response, 412, {
            code: 'SPEC_CHANGED',
            error: 'Spec has changed',
            detail: 'Someone changed this spec after you loaded it. Load it again, then repeat the change.',
          })
          return
        }
        spec = result || null
      }

      if (!spec) {
        sendProblem(request, response, 404, { code: 'SPEC_NOT_FOUND', error: 'Spec not found' })
        return
      }
      request.log?.info({ event: 'spec.status_changed', spec_id: spec.id, status: spec.status }, 'spec status changed')
      sendSpec(response, spec)
    } catch (error) {
      next(error)
    }
  })

  app.use((request, response) => {
    sendProblem(request, response, 404, { code: 'NOT_FOUND', error: 'Route not found' })
  })

  app.use(
    (
      error: unknown,
      request: express.Request,
      response: express.Response,
      next: express.NextFunction,
    ) => {
      if (response.headersSent) {
        next(error)
        return
      }

      if (error instanceof ZodError) {
        sendProblem(request, response, 400, validationProblem(error.issues))
        return
      }

      const type = error && typeof error === 'object' && 'type' in error
        ? error.type
        : undefined

      if (type === 'entity.parse.failed') {
        sendProblem(request, response, 400, {
          code: 'INVALID_JSON',
          error: 'Malformed JSON body',
          detail: 'The request body is not valid JSON. Check quotes, commas and brackets.',
        })
        return
      }

      if (type === 'entity.too.large') {
        sendProblem(request, response, 413, {
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Request body is too large',
          detail: `Request bodies are limited to ${JSON_BODY_LIMIT}. Shorten the requirement or the criteria.`,
        })
        return
      }

      if (type === 'charset.unsupported' || type === 'encoding.unsupported') {
        sendProblem(request, response, 415, {
          code: 'UNSUPPORTED_ENCODING',
          error: 'Unsupported request encoding',
          detail: 'Send the body as uncompressed UTF-8 JSON.',
        })
        return
      }

      // The error is logged with its stack for the operator; the caller only learns that it failed.
      request.log?.error({ event: 'request.failed', err: error }, 'request failed')
      sendProblem(request, response, 500, {
        code: 'INTERNAL_ERROR',
        error: 'Unable to complete request',
        detail: 'The server could not complete the request. Try again; if it keeps failing, check the server logs.',
      })
    },
  )

  return app
}

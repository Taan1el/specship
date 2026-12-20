import { Writable } from 'node:stream'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp, specEtag } from './app.js'
import { ConfigError, loadConfig } from './config.js'
import { createShutdown } from './lifecycle.js'
import { createLogger, scrubSecrets } from './logger.js'
import { createMemorySpecStore, createPostgresSpecStore, MIGRATIONS, type PoolLike } from './specStore.js'

const validInput = {
  acceptanceCriteria: ['Show a passing review state'],
  owner: 'Frontend',
  priority: 'High',
  requirement: 'The team needs to see a complete delivery checklist.',
  title: 'Delivery checklist',
}

function captureLogs() {
  const lines: Record<string, unknown>[] = []
  const stream = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) lines.push(JSON.parse(line))
      done()
    },
  })
  return { lines, logger: createLogger('info', stream) }
}

describe('response headers', () => {
  it('sends security headers and no-store on the API, without x-powered-by', async () => {
    const response = await request(createApp(createMemorySpecStore())).get('/api/specs')

    expect(response.status).toBe(200)
    expect(response.headers['x-powered-by']).toBeUndefined()
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['referrer-policy']).toBe('strict-origin-when-cross-origin')
    expect(response.headers['strict-transport-security']).toContain('max-age=63072000')
    expect(response.headers['cross-origin-opener-policy']).toBe('same-origin')
    expect(response.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()')
    expect(response.headers['content-security-policy']).toContain("default-src 'none'")
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('echoes a valid request id and replaces one that is not', async () => {
    const app = createApp(createMemorySpecStore())
    const kept = await request(app).get('/api/health').set('X-Request-Id', 'trace-1234')
    const replaced = await request(app).get('/api/health').set('X-Request-Id', 'bad id with spaces')

    expect(kept.headers['x-request-id']).toBe('trace-1234')
    expect(replaced.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('request bodies and validation', () => {
  it('refuses a body that is not JSON with 415', async () => {
    const store = createMemorySpecStore()
    const create = vi.spyOn(store, 'create')
    const response = await request(createApp(store))
      .post('/api/specs')
      .set('Content-Type', 'text/plain')
      .send('title=Delivery')

    expect(response.status).toBe(415)
    expect(response.type).toBe('application/problem+json')
    expect(response.body).toMatchObject({
      type: 'urn:specship:problem:unsupported-media-type',
      title: 'Unsupported Media Type',
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: 'Request body must be JSON',
    })
    expect(response.body.instance).toMatch(/^urn:specship:request:/)
    expect(create).not.toHaveBeenCalled()
  })

  it('refuses unknown body fields instead of dropping them', async () => {
    const store = createMemorySpecStore()
    const create = vi.spyOn(store, 'create')
    const app = createApp(store)
    const created = await request(app).post('/api/specs').send({ ...validInput, status: 'Shipped' })
    const moved = await request(app).patch('/api/specs/spec-release-checklist/status').send({ status: 'Review', owner: 'x' })

    expect(created.status).toBe(400)
    expect(created.body.code).toBe('VALIDATION_ERROR')
    expect(created.body.detail).toContain('status')
    expect(moved.status).toBe(400)
    expect(create).not.toHaveBeenCalled()
  })

  it('refuses query parameters the route does not take', async () => {
    const response = await request(createApp(createMemorySpecStore())).get('/api/specs?status=Shipped')

    expect(response.status).toBe(400)
    expect(response.body.issues).toEqual([{ path: ['status'], message: 'Unknown query parameter "status"' }])
  })

  it('refuses spec ids that could not exist', async () => {
    const app = createApp(createMemorySpecStore())
    const long = await request(app).get(`/api/specs/${'a'.repeat(101)}`)
    const odd = await request(app).patch('/api/specs/%20spaced%20/status').send({ status: 'Review' })

    expect(long.status).toBe(400)
    expect(long.body.issues[0].path).toEqual([])
    expect(odd.status).toBe(400)
  })
})

describe('rate limits and proxies', () => {
  it('answers 429 with Retry-After once an address passes the write limit', async () => {
    const app = createApp(createMemorySpecStore(), { rateLimit: { readRpm: 100, writeRpm: 2 } })
    const send = () => request(app).patch('/api/specs/spec-release-checklist/status').send({ status: 'Review' })

    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(200)
    const limited = await send()

    expect(limited.status).toBe(429)
    expect(limited.type).toBe('application/problem+json')
    expect(limited.body.code).toBe('RATE_LIMITED')
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
    // Reads have their own budget.
    expect((await request(app).get('/api/specs')).status).toBe(200)
  })

  it('counts addresses from X-Forwarded-For only for the configured number of proxies', async () => {
    const direct = createApp(createMemorySpecStore(), { rateLimit: { readRpm: 1, writeRpm: 1 } })
    await request(direct).get('/api/specs').set('X-Forwarded-For', '203.0.113.1')
    const spoofed = await request(direct).get('/api/specs').set('X-Forwarded-For', '203.0.113.2')
    expect(spoofed.status).toBe(429)

    const proxied = createApp(createMemorySpecStore(), { rateLimit: { readRpm: 1, writeRpm: 1 }, trustProxyHops: 1 })
    await request(proxied).get('/api/specs').set('X-Forwarded-For', '203.0.113.1')
    const other = await request(proxied).get('/api/specs').set('X-Forwarded-For', '203.0.113.2')
    expect(other.status).toBe(200)
  })

  it('keeps the probes outside the API rate limits', async () => {
    const app = createApp(createMemorySpecStore(), { rateLimit: { readRpm: 1, writeRpm: 1 } })
    for (let i = 0; i < 3; i += 1) {
      expect((await request(app).get('/livez')).status).toBe(200)
    }
  })
})

describe('reading one spec and conditional changes', () => {
  it('returns one spec with a strong ETag', async () => {
    const response = await request(createApp(createMemorySpecStore())).get('/api/specs/spec-release-checklist')

    expect(response.status).toBe(200)
    expect(response.body.id).toBe('spec-release-checklist')
    expect(response.headers.etag).toBe(specEtag(response.body))
    expect(response.headers.etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/)
  })

  it('answers 404 as a problem for an unknown id', async () => {
    const response = await request(createApp(createMemorySpecStore())).get('/api/specs/missing')

    expect(response.status).toBe(404)
    expect(response.body).toMatchObject({ code: 'SPEC_NOT_FOUND', status: 404 })
  })

  it('applies a status change when If-Match names the current ETag and refuses a stale one with 412', async () => {
    const app = createApp(createMemorySpecStore())
    const first = await request(app).get('/api/specs/spec-release-checklist')
    const changed = await request(app)
      .patch('/api/specs/spec-release-checklist/status')
      .set('If-Match', first.headers.etag)
      .send({ status: 'Review' })

    expect(changed.status).toBe(200)
    expect(changed.body.status).toBe('Review')
    expect(changed.headers.etag).not.toBe(first.headers.etag)

    const stale = await request(app)
      .patch('/api/specs/spec-release-checklist/status')
      .set('If-Match', first.headers.etag)
      .send({ status: 'Shipped' })

    expect(stale.status).toBe(412)
    expect(stale.body.code).toBe('SPEC_CHANGED')
    const after = await request(app).get('/api/specs/spec-release-checklist')
    expect(after.body.status).toBe('Review')
  })

  it('treats a weak validator as not matching', async () => {
    const app = createApp(createMemorySpecStore())
    const first = await request(app).get('/api/specs/spec-release-checklist')
    const response = await request(app)
      .patch('/api/specs/spec-release-checklist/status')
      .set('If-Match', `W/${first.headers.etag}`)
      .send({ status: 'Review' })

    expect(response.status).toBe(412)
  })

  it('reports 412 when the store finds the spec changed between the check and the write', async () => {
    const store = {
      ...createMemorySpecStore(),
      updateStatusIfUnchanged: vi.fn().mockResolvedValue('changed' as const),
    }
    const app = createApp(store)
    const first = await request(app).get('/api/specs/spec-release-checklist')
    const response = await request(app)
      .patch('/api/specs/spec-release-checklist/status')
      .set('If-Match', first.headers.etag)
      .send({ status: 'Review' })

    expect(response.status).toBe(412)
    expect(store.updateStatusIfUnchanged).toHaveBeenCalledWith('spec-release-checklist', 'Review', first.body.updatedAt)
  })

  it('sends an ETag and Location when a spec is created', async () => {
    const response = await request(createApp(createMemorySpecStore())).post('/api/specs').send(validInput)

    expect(response.status).toBe(201)
    expect(response.headers.location).toBe(`/api/specs/${response.body.id}`)
    expect(response.headers.etag).toBe(specEtag(response.body))
  })
})

describe('probes', () => {
  it('reports live and ready, and not ready while shutting down', async () => {
    const readiness = { shuttingDown: false }
    const app = createApp(createMemorySpecStore(), { readiness })

    expect((await request(app).get('/livez')).body).toEqual({ ok: true })
    expect((await request(app).get('/readyz')).status).toBe(200)

    readiness.shuttingDown = true
    const draining = await request(app).get('/readyz')
    expect(draining.status).toBe(503)
    expect(draining.body.code).toBe('SHUTTING_DOWN')
    expect((await request(app).get('/livez')).status).toBe(200)
    expect((await request(app).get('/api/health')).body).toEqual({ ok: true })
  })

  it('reports not ready when the store does not answer, without the reason', async () => {
    const store = { ...createMemorySpecStore(), ping: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432')) }
    const response = await request(createApp(store)).get('/readyz')

    expect(response.status).toBe(503)
    expect(response.body.code).toBe('STORE_UNAVAILABLE')
    expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED')
  })
})

describe('logging', () => {
  it('logs one line per request with the id and path but not the query string', async () => {
    const { lines, logger } = captureLogs()
    await request(createApp(createMemorySpecStore(), { logger })).get('/api/specs?secret=abc').set('X-Request-Id', 'trace-5678')

    const line = lines.find((entry) => entry.event === 'request.completed')
    expect(line).toMatchObject({ level: 'warn', request_id: 'trace-5678', path: '/api/specs', status: 400, service: 'specship' })
    expect(JSON.stringify(lines)).not.toContain('abc')
  })

  it('logs a failure with its stack for the operator and sends a generic body', async () => {
    const { lines, logger } = captureLogs()
    const store = createMemorySpecStore()
    vi.spyOn(store, 'list').mockRejectedValue(new Error('relation "specs" does not exist'))
    const response = await request(createApp(store, { logger })).get('/api/specs')

    expect(response.status).toBe(500)
    expect(JSON.stringify(response.body)).not.toContain('relation')
    const failed = lines.find((entry) => entry.event === 'request.failed') as { err: { message: string; stack: string } }
    expect(failed.err.message).toContain('relation "specs"')
    expect(failed.err.stack).toContain('Error')
  })

  it('leaves probe requests out of the log', async () => {
    const { lines, logger } = captureLogs()
    await request(createApp(createMemorySpecStore(), { logger })).get('/livez')

    expect(lines.filter((entry) => entry.event === 'request.completed')).toHaveLength(0)
  })

  it('removes database passwords and secret fields from log output', () => {
    const { lines, logger } = captureLogs()
    logger.error({ err: new Error('could not connect to postgres://specship:hunter2@db:5432/specship'), password: 'p', headers: { authorization: 'Bearer x' } }, 'failed')

    const text = JSON.stringify(lines)
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('Bearer x')
    expect(text).toContain('[redacted]')
    expect(scrubSecrets('postgresql://a:b@host/db')).toBe('postgresql://a:[redacted]@host/db')
  })
})

describe('settings', () => {
  it('reads defaults and checks every number', () => {
    expect(loadConfig({ VITEST: 'true' })).toMatchObject({ port: 4175, trustProxyHops: 0, logLevel: 'silent', rateLimit: { readRpm: 600, writeRpm: 60 } })
    expect(loadConfig({ TRUST_PROXY: '2', LOG_LEVEL: 'debug' })).toMatchObject({ trustProxyHops: 2, logLevel: 'debug' })
    expect(() => loadConfig({ TRUST_PROXY: 'true' })).toThrow(ConfigError)
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/PORT must be/)
    expect(() => loadConfig({ LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/)
  })
})

describe('shutdown', () => {
  function fakeServer() {
    let onClosed: ((error?: Error) => void) | undefined
    return {
      server: {
        close: vi.fn((callback: (error?: Error) => void) => {
          onClosed = callback
        }),
        closeIdleConnections: vi.fn(),
        closeAllConnections: vi.fn(),
      },
      finish: () => onClosed?.(),
    }
  }

  it('stops reporting ready, drains connections, closes the store and exits 0 once', async () => {
    const { server, finish } = fakeServer()
    const readiness = { shuttingDown: false }
    const closeStore = vi.fn().mockResolvedValue(undefined)
    const exit = vi.fn()
    const shutdown = createShutdown({ server: server as never, closeStore, logger: createLogger('silent'), readiness, timeoutMs: 5000, exit })

    shutdown('SIGTERM')
    shutdown('SIGINT')
    expect(readiness.shuttingDown).toBe(true)
    expect(server.close).toHaveBeenCalledTimes(1)
    expect(server.closeIdleConnections).toHaveBeenCalled()
    expect(closeStore).not.toHaveBeenCalled()

    finish()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
    expect(closeStore).toHaveBeenCalledTimes(1)
  })

  it('exits 1 when the store does not close cleanly', async () => {
    const { server, finish } = fakeServer()
    const exit = vi.fn()
    const shutdown = createShutdown({
      server: server as never,
      closeStore: vi.fn().mockRejectedValue(new Error('pool end failed')),
      logger: createLogger('silent'),
      readiness: { shuttingDown: false },
      timeoutMs: 5000,
      exit,
    })
    shutdown('SIGTERM')
    finish()
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
  })

  it('closes every connection and exits 1 after the timeout', async () => {
    vi.useFakeTimers()
    try {
      const { server } = fakeServer()
      const exit = vi.fn()
      const shutdown = createShutdown({ server: server as never, closeStore: vi.fn(), logger: createLogger('silent'), readiness: { shuttingDown: false }, timeoutMs: 1000, exit })
      shutdown('SIGTERM')
      vi.advanceTimersByTime(1000)
      expect(server.closeAllConnections).toHaveBeenCalled()
      expect(exit).toHaveBeenCalledWith(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Postgres store', () => {
  type Query = { text: string; values?: unknown[] }

  function fakePool(options: { version?: number; specCount?: number } = {}) {
    const queries: Query[] = []
    const listeners: ((error: Error) => void)[] = []
    const run = async (text: string, values?: unknown[]) => {
      queries.push({ text: text.replace(/\s+/g, ' ').trim(), values })
      if (text.includes('select version from specship_schema')) {
        return { rows: options.version === undefined ? [] : [{ version: options.version }] }
      }
      if (text.includes('count(*)')) return { rows: [{ count: options.specCount ?? 0 }] }
      if (text.includes('returning *') || text.includes('select * from specs')) {
        return {
          rows: [{ id: 'a', title: 'A spec', owner: 'Ops', status: 'Review', priority: 'Low', requirement: 'Ten chars at least', acceptance_criteria: ['One'], updated_at: new Date('2026-12-01T10:00:00.123Z') }],
        }
      }
      return { rows: [] }
    }
    const client = { query: vi.fn(run), release: vi.fn() }
    const pool = {
      query: vi.fn(run),
      connect: vi.fn(async () => client),
      on: vi.fn((_event: 'error', listener: (error: Error) => void) => listeners.push(listener)),
      end: vi.fn(async () => undefined),
    }
    return { pool, client, queries, listeners }
  }

  it('migrates once under a lock, seeds an empty table and records the schema version', async () => {
    const { pool, client, queries } = fakePool()
    const store = createPostgresSpecStore('postgres://unused', { pool: pool as unknown as PoolLike })

    await store.list()
    await store.list()

    expect(pool.connect).toHaveBeenCalledTimes(1)
    expect(client.release).toHaveBeenCalledTimes(1)
    const texts = queries.map((query) => query.text)
    expect(texts[0]).toBe('begin')
    expect(texts[1]).toContain('pg_advisory_xact_lock')
    expect(texts.some((text) => text.startsWith('create table if not exists specs ('))).toBe(true)
    expect(queries.find((query) => query.text.startsWith('insert into specship_schema'))?.values).toEqual([MIGRATIONS.length])
    expect(texts.filter((text) => text.startsWith('insert into specs')).length).toBeGreaterThan(0)
    expect(texts).toContain('commit')
  })

  it('skips applied migrations on a database from an earlier release', async () => {
    const { pool, queries } = fakePool({ version: MIGRATIONS.length, specCount: 3 })
    const store = createPostgresSpecStore('postgres://unused', { pool: pool as unknown as PoolLike })
    await store.ping?.()

    const texts = queries.map((query) => query.text)
    expect(texts.some((text) => text.startsWith('create table if not exists specs ('))).toBe(false)
    expect(texts.some((text) => text.startsWith('insert into specs'))).toBe(false)
    expect(texts).toContain('select 1')
  })

  it('refuses a schema newer than the server and tries again on the next call', async () => {
    const { pool, client } = fakePool({ version: MIGRATIONS.length + 1 })
    const store = createPostgresSpecStore('postgres://unused', { pool: pool as unknown as PoolLike })

    await expect(store.list()).rejects.toThrow(/newer than this server/)
    expect(client.query).toHaveBeenCalledWith('rollback')
    await expect(store.list()).rejects.toThrow(/newer than this server/)
    expect(pool.connect).toHaveBeenCalledTimes(2)
  })

  it('passes every value as a parameter and compares updatedAt at millisecond precision', async () => {
    const { pool, queries } = fakePool({ version: MIGRATIONS.length, specCount: 1 })
    const store = createPostgresSpecStore('postgres://unused', { pool: pool as unknown as PoolLike })
    const hostileId = "a'; drop table specs; --"

    await store.get?.(hostileId)
    const result = await store.updateStatusIfUnchanged?.(hostileId, 'Shipped', '2026-12-01T10:00:00.123Z')

    expect(result).toMatchObject({ id: 'a', updatedAt: '2026-12-01T10:00:00.123Z' })
    for (const query of queries) expect(query.text).not.toContain('drop table')
    const conditional = queries.find((query) => query.text.includes('date_trunc'))
    expect(conditional?.values).toEqual([hostileId, 'Shipped', '2026-12-01T10:00:00.123Z'])
  })

  it('listens for idle connection errors and ends the pool on close', async () => {
    const { pool, listeners } = fakePool()
    const onPoolError = vi.fn()
    const store = createPostgresSpecStore('postgres://unused', { pool: pool as unknown as PoolLike, onPoolError })

    listeners[0](new Error('terminating connection due to administrator command'))
    expect(onPoolError).toHaveBeenCalledTimes(1)
    await store.close?.()
    expect(pool.end).toHaveBeenCalledTimes(1)
  })
})

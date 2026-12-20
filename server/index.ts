import 'dotenv/config'
import { createApp } from './app.js'
import { ConfigError, loadConfig } from './config.js'
import { createShutdown, type Readiness } from './lifecycle.js'
import { createLogger } from './logger.js'
import {
  createMemorySpecStore,
  createPostgresSpecStore,
  type ServerSpecStore,
} from './specStore.js'

let config
try {
  config = loadConfig()
} catch (error) {
  if (error instanceof ConfigError) {
    // The logger's level is one of the settings, so a bad setting is reported as one plain JSON line.
    process.stderr.write(`${JSON.stringify({ level: 'fatal', service: 'specship', event: 'config.invalid', msg: error.message })}\n`)
    process.exit(1)
  }
  throw error
}

const logger = createLogger(config.logLevel)
const store: ServerSpecStore = process.env.DATABASE_URL
  ? createPostgresSpecStore(process.env.DATABASE_URL, {
      onPoolError: (error) => logger.error({ event: 'database.pool_error', err: error }, 'an idle database connection failed'),
    })
  : createMemorySpecStore()
const readiness: Readiness = { shuttingDown: false }

const app = createApp(store, {
  logger,
  readiness,
  rateLimit: config.rateLimit,
  trustProxyHops: config.trustProxyHops,
})

const server = app.listen(config.port, () => {
  logger.info(
    {
      event: 'server.started',
      port: config.port,
      store: process.env.DATABASE_URL ? 'postgres' : 'memory',
      trust_proxy_hops: config.trustProxyHops,
    },
    `SpecShip API listening on http://127.0.0.1:${config.port}`,
  )
})

const shutdown = createShutdown({
  server,
  closeStore: async () => {
    await store.close?.()
  },
  logger,
  readiness,
  timeoutMs: config.shutdownTimeoutMs,
})
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

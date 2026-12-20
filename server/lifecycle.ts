import type { Server } from 'node:http'
import type { Logger } from './logger.js'

export type Readiness = { shuttingDown: boolean }

export type ShutdownOptions = {
  server: Pick<Server, 'close' | 'closeIdleConnections' | 'closeAllConnections'>
  /** Closes the store, for example the Postgres pool. */
  closeStore: () => Promise<void>
  logger: Logger
  readiness: Readiness
  timeoutMs: number
  /** Ends the process. Replaced in tests so the test process keeps running. */
  exit?: (code: number) => void
}

/**
 * Builds the routine for SIGTERM and SIGINT: stop reporting ready, stop taking
 * connections, drop idle keep-alive connections, close the store once open
 * requests have finished, and give up after a timeout. A second signal while it
 * runs does nothing.
 */
export function createShutdown(options: ShutdownOptions): (signal: string) => void {
  const { server, closeStore, logger, readiness, timeoutMs } = options
  const exit = options.exit ?? ((code: number) => process.exit(code))
  let started = false

  return (signal) => {
    if (started) return
    started = true
    readiness.shuttingDown = true
    logger.info({ event: 'shutdown.started', signal }, 'shutting down')

    const forced = setTimeout(() => {
      logger.error({ event: 'shutdown.forced', timeout_ms: timeoutMs }, 'shutdown timed out, closing remaining connections')
      server.closeAllConnections()
      exit(1)
    }, timeoutMs)
    forced.unref()

    server.close((error?: Error) => {
      void closeStore()
        .then(
          () => (error ? 1 : 0),
          (closeError: unknown) => {
            logger.error({ event: 'shutdown.store_close_failed', err: closeError }, 'store did not close cleanly')
            return 1
          },
        )
        .then((code) => {
          clearTimeout(forced)
          logger.info({ event: 'shutdown.completed', exit_code: code }, 'shutdown complete')
          exit(code)
        })
    })
    // Connections with no request in flight would hold the server open until their keep-alive ends.
    server.closeIdleConnections()
  }
}

import pg from 'pg'
import type { ProductSpec, SpecStatus } from '../shared/spec.js'
import { seedSpecs } from '../shared/spec.js'
import { slugify } from '../shared/specStore.js'
import type { SpecStore } from '../shared/specStore.js'

export type { SpecStore } from '../shared/specStore.js'
export { createMemorySpecStore } from '../shared/specStore.js'

/** What the API server can use beyond the shared SpecStore. Every extra is optional, so the in-memory store works as it is. */
export type ServerSpecStore = SpecStore & {
  /** Reads one spec. Without it the server searches `list()`. */
  get?(id: string): Promise<ProductSpec | null>
  /** Changes the status only if the spec still has the given updatedAt. Returns 'changed' when it does not. */
  updateStatusIfUnchanged?(id: string, status: SpecStatus, updatedAt: string): Promise<ProductSpec | null | 'changed'>
  /** Resolves when the store can answer queries. Used by /readyz. */
  ping?(): Promise<void>
  /** Releases connections on shutdown. */
  close?(): Promise<void>
}

type SpecRow = {
  id: string
  title: string
  owner: string
  status: SpecStatus
  priority: ProductSpec['priority']
  requirement: string
  acceptance_criteria: string[]
  updated_at: Date
}

/** The parts of pg.Pool the store uses, so tests can pass a stand-in. */
export type PoolLike = {
  query: pg.Pool['query']
  connect(): Promise<Pick<pg.PoolClient, 'query' | 'release'>>
  on(event: 'error', listener: (error: Error) => void): unknown
  end(): Promise<void>
}

export type PostgresStoreOptions = {
  /** Called when an idle pooled connection fails, for example when the database restarts. */
  onPoolError?: (error: Error) => void
  pool?: PoolLike
}

function toSpec(row: SpecRow): ProductSpec {
  return {
    acceptanceCriteria: row.acceptance_criteria,
    id: row.id,
    owner: row.owner,
    priority: row.priority,
    requirement: row.requirement,
    status: row.status,
    title: row.title,
    updatedAt: row.updated_at.toISOString(),
  }
}

const INSERT_SPEC = `
  insert into specs (id, title, owner, status, priority, requirement, acceptance_criteria, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8)
  returning *
`

function insertValues(spec: ProductSpec) {
  return [spec.id, spec.title, spec.owner, spec.status, spec.priority, spec.requirement, spec.acceptanceCriteria, spec.updatedAt]
}

/**
 * Schema changes in order. The applied count is kept in `specship_schema`, so
 * each one runs once. Version 1 matches the table earlier releases created, so
 * a database from those releases is picked up as it is.
 */
export const MIGRATIONS: string[] = [
  `
    create table if not exists specs (
      id text primary key,
      title text not null,
      owner text not null,
      status text not null,
      priority text not null,
      requirement text not null,
      acceptance_criteria text[] not null,
      updated_at timestamptz not null
    )
  `,
]

// Any fixed number works; it only has to be the same in every server process.
const MIGRATION_LOCK = 4175_0001

/**
 * PostgreSQL-backed spec store used for container and database runs. Uses
 * the `pg` Node client, so this stays server-only (not imported by the
 * browser demo build).
 */
export function createPostgresSpecStore(connectionString: string, options: PostgresStoreOptions = {}): ServerSpecStore {
  const pool: PoolLike = options.pool ?? new pg.Pool({ connectionString })
  // Without a listener, an idle connection that drops would crash the process.
  pool.on('error', (error) => options.onPoolError?.(error))

  let ready: Promise<void> | null = null

  async function migrate() {
    const client = await pool.connect()
    try {
      await client.query('begin')
      // Two servers starting at once take turns instead of both migrating.
      await client.query('select pg_advisory_xact_lock($1)', [MIGRATION_LOCK])
      await client.query('create table if not exists specship_schema (version integer not null)')
      const { rows } = await client.query<{ version: number }>('select version from specship_schema limit 1')
      const current = rows[0]?.version ?? 0
      if (current > MIGRATIONS.length) {
        throw new Error(`The database schema is version ${current}, newer than this server (${MIGRATIONS.length}). Run a newer SpecShip.`)
      }
      for (const statement of MIGRATIONS.slice(current)) {
        await client.query(statement)
      }
      if (rows.length === 0) {
        await client.query('insert into specship_schema (version) values ($1)', [MIGRATIONS.length])
      } else if (current < MIGRATIONS.length) {
        await client.query('update specship_schema set version = $1', [MIGRATIONS.length])
      }

      const count = await client.query<{ count: number }>('select count(*)::int as count from specs')
      if (count.rows[0]?.count === 0) {
        for (const spec of seedSpecs) {
          await client.query(INSERT_SPEC, insertValues(spec))
        }
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  /** Runs the migrations once per process. A failed attempt is retried on the next call. */
  function ensureSchema(): Promise<void> {
    ready ??= migrate().catch((error: unknown) => {
      ready = null
      throw error
    })
    return ready
  }

  return {
    async create(input) {
      await ensureSchema()
      const spec: ProductSpec = {
        ...input,
        id: `${slugify(input.title)}-${Date.now()}`,
        status: 'Backlog',
        updatedAt: new Date().toISOString(),
      }
      const { rows } = await pool.query<SpecRow>(INSERT_SPEC, insertValues(spec))
      return toSpec(rows[0])
    },
    async list() {
      await ensureSchema()
      const { rows } = await pool.query<SpecRow>('select * from specs order by updated_at desc')
      return rows.map(toSpec)
    },
    async get(id) {
      await ensureSchema()
      const { rows } = await pool.query<SpecRow>('select * from specs where id = $1', [id])
      return rows[0] ? toSpec(rows[0]) : null
    },
    async updateStatus(id, status) {
      await ensureSchema()
      const { rows } = await pool.query<SpecRow>(
        'update specs set status = $2, updated_at = now() where id = $1 returning *',
        [id, status],
      )
      return rows[0] ? toSpec(rows[0]) : null
    },
    async updateStatusIfUnchanged(id, status, updatedAt) {
      await ensureSchema()
      // One statement, so a change that lands between the check and the write is still caught.
      // updatedAt is sent to clients with millisecond precision; the column keeps microseconds.
      const { rows } = await pool.query<SpecRow>(
        `update specs set status = $2, updated_at = now()
         where id = $1 and date_trunc('milliseconds', updated_at) = $3::timestamptz
         returning *`,
        [id, status, updatedAt],
      )
      if (rows[0]) return toSpec(rows[0])
      const exists = await pool.query('select 1 from specs where id = $1', [id])
      return exists.rows.length > 0 ? 'changed' : null
    },
    async ping() {
      await ensureSchema()
      await pool.query('select 1')
    },
    async close() {
      await pool.end()
    },
  }
}

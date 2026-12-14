import { setTimeout as delay } from 'node:timers/promises'

import type { HistoryStorage, HistoryStorageState } from '@/migrations/history/storage'
import {
  assertHistoryStorageReady,
  createHistoryStorage,
} from '@/migrations/history/storage'
import type { Executor } from '@/query'
import { InvariantError } from '@/utils/error'

import type { CancellationState, PostgresMigrationRuntimeOptions } from './coordination'
import {
  POSTGRES_MIGRATION_SESSION_CALL_TIMEOUT_MS,
  PostgresMigrationLockTimeoutError,
  PostgresMigrationSignalAbortedError,
  runCancellable,
} from './coordination'

const schema = '_stratom_history'
const relation = 'runs'
const table = `"${schema}"."${relation}"`
const marker = 'stratom:history:v1'

/** READ COMMITTED can observe a different commit between history and catalog reads. */
async function consistentHistoryRead(executor: Executor): Promise<boolean> {
  const rows = await executor.execute(
    { sql: 'show transaction_isolation', params: [] },
    { source: 'catalog' },
  )

  const row = rows[0] as { transaction_isolation?: unknown } | undefined
  const isolation = row?.transaction_isolation

  if (rows.length !== 1 || typeof isolation !== 'string')
    throw new InvariantError('Missing PostgreSQL transaction isolation evidence')

  return isolation === 'repeatable read' || isolation === 'serializable'
}

const bootstrap = [
  `create schema "${schema}"`,
  `create table ${table} (
    ordinal pg_catalog.int8 generated always as identity primary key,
    run_id pg_catalog.text not null,
    scope_key pg_catalog.text not null,
    request pg_catalog.text not null,
    progress pg_catalog.text,
    completion pg_catalog.text
  )`,
  `comment on schema "${schema}" is '${marker}'`,
  `comment on table ${table} is '${marker}'`,
]

// Inspect native facts in one snapshot without selecting from an untrusted object.
// Keep nextval allocation strictly ordered between sessions (no sequence cache).
const inspectSql = `
  select pg_catalog.obj_description(n.oid, 'pg_namespace') as namespace_marker,
         pg_catalog.obj_description(t.oid, 'pg_class') as table_marker,
         t.relkind = 'r' and t.relpersistence = 'p' and t.relowner = n.nspowner
         and not (t.relrowsecurity or t.relforcerowsecurity or t.relispartition)
         and not exists (select from pg_catalog.pg_trigger where tgrelid = t.oid)
         and not exists (select from pg_catalog.pg_rewrite where ev_class = t.oid)
         and not exists (select from pg_catalog.pg_policy where polrelid = t.oid)
         and not exists (select from pg_catalog.pg_inherits where t.oid in (inhrelid, inhparent))
         and not exists (
           select from pg_catalog.pg_constraint
           where confrelid = t.oid or (conrelid = t.oid and contype not in ('p', 'n'))
         )
         and (
           select count(*) = 6 and bool_and(
             a.attname = (array['ordinal','run_id','scope_key','request','progress','completion'])[a.attnum]
             and not (a.attisdropped or a.atthasdef)
             and a.attnotnull = (a.attnum <= 4)
             and case when a.attnum = 1 then
               a.atttypid = 'pg_catalog.int8'::regtype and a.attidentity = 'a'
             else
               a.atttypid = 'pg_catalog.text'::regtype and a.attidentity = ''
               and a.attcollation = 'pg_catalog."default"'::regcollation
             end
           )
           from pg_catalog.pg_attribute a where a.attrelid = t.oid and a.attnum > 0
         )
         and (
           select count(*) = 1 and bool_and(
             i.indisprimary and i.indisvalid and i.indisready and i.indimmediate
             and i.indnatts = 1 and i.indkey[0] = 1
             and k.relname = 'runs_pkey'
           )
           from pg_catalog.pg_index i join pg_catalog.pg_class k on k.oid = i.indexrelid
           where i.indrelid = t.oid
         )
         and exists (
           select from pg_catalog.pg_depend d
           join pg_catalog.pg_sequence s on s.seqrelid = d.objid
           join pg_catalog.pg_class q on q.oid = s.seqrelid
           where d.classid = 'pg_catalog.pg_class'::regclass
             and d.refclassid = 'pg_catalog.pg_class'::regclass
             and d.refobjid = t.oid and d.refobjsubid = 1 and d.deptype = 'i'
             and q.relname = 'runs_ordinal_seq' and q.relnamespace = n.oid
             and s.seqincrement = 1 and s.seqcache = 1 and not s.seqcycle
             and s.seqstart = 1 and s.seqmin = 1 and s.seqmax = 9223372036854775807
         ) as valid
  from pg_catalog.pg_namespace n
  left join pg_catalog.pg_class t on t.relnamespace = n.oid and t.relname = 'runs'
  where n.nspname = $1
`

/** A pre-existing namespace alone is a collision, even if it is empty. */
async function inspectPostgresHistoryOwnership(
  executor: Pick<Executor, 'execute'>,
): Promise<{ state: HistoryStorageState; marked: boolean }> {
  const rows = await executor.execute(
    { sql: inspectSql, params: [schema] },
    { source: 'catalog' },
  )

  if (!rows.length) return { state: 'missing', marked: false }

  const row = rows[0] as {
    namespace_marker?: unknown
    table_marker?: unknown
    valid?: unknown
  } | null

  const version = row?.namespace_marker
  const marked = [version, row?.table_marker].some(
    (value) => typeof value === 'string' && value.startsWith('stratom:history:'),
  )

  if (rows.length !== 1 || typeof version !== 'string' || version !== row?.table_marker)
    return { state: 'collision', marked }

  if (version !== marker)
    return {
      state: /^stratom:history:v[0-9]+$/.test(version) ? 'incompatible' : 'collision',
      marked,
    }

  return { state: row.valid === true ? 'ready' : 'collision', marked }
}

async function inspect(
  executor: Pick<Executor, 'execute'>,
): Promise<HistoryStorageState> {
  return (await inspectPostgresHistoryOwnership(executor)).state
}

const postgresHistoryStorage: HistoryStorage = createHistoryStorage({
  inspect,
  readSql: `select h.ordinal::text as ordinal, run_id, request, progress, completion
            from ${table} h where scope_key = $1 order by h.ordinal`,
  latestSql: `select h.ordinal::text as ordinal, run_id, completion
              from ${table} h where scope_key = $1 order by h.ordinal desc limit 1`,
  reserveSql: `insert into ${table} (run_id, scope_key, request)
               values ($1, $2, $3) returning ordinal::text as ordinal`,
  updateSql: (field) => `update ${table} set ${field} = $1
                         where scope_key = $2 and ordinal = $3 and run_id = $4
                         and completion is null`,
})

/** Each physical call has its own cancellation boundary inside the original lock budget. */
function bootstrapCalls(
  runtime: PostgresMigrationRuntimeOptions,
  state: CancellationState,
  deadline: number,
) {
  return <T>(operation: () => Promise<T>) => {
    if (state.sessionUncertain || state.cancelled)
      throw new InvariantError('Unsafe PostgreSQL history session')

    const timeoutMs =
      runtime.lockTimeoutMs === 0
        ? POSTGRES_MIGRATION_SESSION_CALL_TIMEOUT_MS
        : Math.min(
            POSTGRES_MIGRATION_SESSION_CALL_TIMEOUT_MS,
            deadline - performance.now(),
          )

    if (timeoutMs <= 0)
      throw new PostgresMigrationLockTimeoutError(
        'PostgreSQL history initialization timed out',
        'lock',
      )

    return runCancellable({
      runtime,
      state,
      operation,
      stage: 'lock',
      timeoutMs,
      timeoutMessage: 'PostgreSQL history initialization timed out',
    })
  }
}

/** Wait without holding a physical call open so an abort can still roll back. */
async function waitForBootstrap(remaining: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(Math.min(remaining, 50), undefined, { signal })
  } catch (cause) {
    if (!signal?.aborted) throw cause

    throw new PostgresMigrationSignalAbortedError(
      'Migration execution was aborted',
      'lock',
    )
  }
}

/** The single-bigint key space is disjoint from all two-int migration locks. */
async function lockBootstrap(
  runtime: PostgresMigrationRuntimeOptions,
  call: ReturnType<typeof bootstrapCalls>,
  deadline: number,
): Promise<void> {
  for (;;) {
    const [row] = await call(() =>
      runtime.executor.execute(
        {
          sql: 'select pg_catalog.pg_try_advisory_xact_lock(8319407824870689139::bigint) as locked',
          params: [],
        },
        { source: 'coordination' },
      ),
    )

    const locked = (row as { locked?: unknown } | undefined)?.locked

    if (locked === true) return

    if (locked !== false)
      throw new InvariantError('Missing PostgreSQL history lock result')

    const remaining = deadline - performance.now()

    if (runtime.lockTimeoutMs === 0 || remaining <= 0)
      throw new PostgresMigrationLockTimeoutError(
        'PostgreSQL history initialization timed out',
        'lock',
      )

    await waitForBootstrap(remaining, runtime.signal)
  }
}

/**
 * Runs inside the caller's READ COMMITTED transaction under migration coordination.
 * On contention the second inspection sees the first initializer's committed DDL.
 */
async function initializePostgresHistory(
  runtime: PostgresMigrationRuntimeOptions,
  cancellation: CancellationState,
): Promise<void> {
  const { executor } = runtime
  const deadline = runtime.lockDeadline ?? performance.now() + runtime.lockTimeoutMs
  const call = bootstrapCalls(runtime, cancellation, deadline)
  const before = await call(() => inspect(executor))

  if (before !== 'missing') return assertHistoryStorageReady(before)

  await lockBootstrap(runtime, call, deadline)
  const after = await call(() => inspect(executor))

  if (after !== 'missing') return assertHistoryStorageReady(after)

  for (const sql of bootstrap)
    await call(() => executor.run({ sql, params: [] }, { source: 'ddl' }))

  assertHistoryStorageReady(await call(() => inspect(executor)))
}

export {
  consistentHistoryRead,
  initializePostgresHistory,
  inspectPostgresHistoryOwnership,
  postgresHistoryStorage,
  schema as postgresHistorySchema,
  relation as postgresHistoryTableName,
}

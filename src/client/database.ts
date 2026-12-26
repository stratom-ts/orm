import type { MigrationExecuteOptions } from '@/ddl'
import type { Dialect, DialectQueryResolution } from '@/dialects'
import { resolveDialect } from '@/dialects'
import { validateApplicationId } from '@/migrations'
import { OperationCoordinator, withOperationCleanupFailure } from '@/operations'
import type {
  ExecutableQuery,
  Executor,
  QueryTracing,
  TracingOptions,
  ValueMapper,
} from '@/query'
import {
  assertCompiledQuery,
  createQueryTracing,
  createValueMapper,
  restoreResultNames,
} from '@/query'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import { resolveColumnNames } from '@/schemas/physicalColumn'
import { createSqlTag } from '@/sql'
import type { TableHandle } from '@/types'
import type { AnyTable } from '@/types/tableHandle'
import { QueryError, attempt } from '@/utils'

import {
  assertClientOpen,
  closeClient,
  createClientExecutor,
  createDatabaseLifecycle,
  pingClient,
} from './execution'
import { createScopedMigrationMethods } from './migrations'
import { createQueryMethods } from './queries'
import { assertHandles, createRegistrationCheck } from './registration'
import { runClientTransaction } from './transactions'
import type { TransactionScope } from './transactionScope'
import type { CreateDatabaseConfig, Db } from './types'

type DatabaseClientContext<TSchemas extends readonly AnyTable[]> = {
  tracing: QueryTracing | undefined
  config: CreateDatabaseConfig<TSchemas>
  dialect: Dialect
  schemas: TSchemas
  columnNames: ResolvedColumnNames
  query: DialectQueryResolution
  mapper: ValueMapper
  coordinator: OperationCoordinator
  ensureOpen: () => void
  close: () => Promise<void>
  isRegistered: (handle: AnyTable) => boolean
  rootExecutor: Executor
}

/**
 * Resolves the connector's dialect, registered handles, and value mapping once.
 *
 * @param config - Connector, registered schemas, and client options.
 *
 * @returns The connector's dialect, registered handles, and value mapping once.
 */
function createDatabaseContext<TSchemas extends readonly AnyTable[]>(
  config: CreateDatabaseConfig<TSchemas>,
): DatabaseClientContext<TSchemas> {
  assertHandles(config)

  if (config.applicationId !== undefined) validateApplicationId(config.applicationId)

  const dialect = resolveDialect(config.connector.dialect)
  const schemas = config.schemas
  const columnNames = resolveColumnNames(schemas, dialect, config.naming?.columns)
  const isRegistered = createRegistrationCheck(schemas)
  const query = dialect.query.resolve(schemas, {
    columnNames,
    ...(config.defaultNamespace === undefined
      ? {}
      : { registrationDefault: config.defaultNamespace }),
  })

  const mapper = createValueMapper(dialect, config.map, schemas, query)
  const operationSessionProvider =
    config.operationSessionProvider ??
    dialect.operations.createSessionProvider(config.connector, dialect.id)

  const coordinator = new OperationCoordinator(
    operationSessionProvider,
    dialect.classifyDriverError,
  )

  const { ensureOpen, rootExecutor, close } = createDatabaseLifecycle(
    coordinator,
    dialect,
  )

  return {
    tracing: undefined,
    config,
    dialect,
    schemas,
    columnNames,
    query,
    mapper,
    coordinator,
    ensureOpen,
    close,
    isRegistered,
    rootExecutor,
  }
}

/**
 * Builds a database client bound to its executor and transaction scope.
 *
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 * @param executor - Executor that owns the physical session used for SQL calls.
 * @param transactionScope - Owning transaction queue and nested-scope lifecycle state.
 * @param createClient - Factory for a client bound to a supplied transaction executor.
 *
 * @returns A database client bound to its executor and transaction scope.
 */
function createScopedClient<TSchemas extends readonly AnyTable[]>(
  context: DatabaseClientContext<TSchemas>,
  executor: Executor,
  transactionScope: TransactionScope | undefined,
  createClient: (executor: Executor, transactionScope?: TransactionScope) => Db<TSchemas>,
): Db<TSchemas> {
  const { ensureOpen, dialect, close, schemas } = context

  /** Asserts that this root or transaction-scoped client remains open. */
  const ensureClientOpen = () => assertClientOpen(ensureOpen, transactionScope)

  const clientExecutor = createClientExecutor(
    executor,
    transactionScope,
    ensureClientOpen,
    dialect,
  )

  /** Executes SQL through the current scope without repeating value mapping. */
  const execute = async (compiled: ExecutableQuery): Promise<unknown[]> => {
    ensureClientOpen()
    assertCompiledQuery(compiled)
    return restoreResultNames(compiled, await clientExecutor.execute(compiled))
  }

  const scopedContext = { ...context, executor: clientExecutor, ensureClientOpen }

  /** Closes the root client; rejects transaction-scoped closure. */
  const closeScopedClient = () => closeClient(ensureClientOpen, close, transactionScope)

  return {
    schemas,
    ping: () =>
      pingClient(clientExecutor, dialect.operations, dialect.id, ensureClientOpen),
    sql: createSqlTag(dialect.query.rawSql, execute),
    execute,
    ...createQueryMethods(scopedContext),
    ...createScopedMigrationMethods(scopedContext, transactionScope),
    transaction: (fn, options) =>
      runClientTransaction(
        scopedContext,
        transactionScope,
        (scope) => fn(createClient(scope.operation.executor, scope)),
        options,
      ),
    close: closeScopedClient,
    [Symbol.asyncDispose]: closeScopedClient,
  }
}

const tracingFactories = new WeakMap<object, (tracing: QueryTracing) => object>()
const tracedClients = new WeakSet()

/** Returns an isolated tracing view sharing the client's sessions and close lifecycle. */
function withTracing<TSchemas extends readonly AnyTable[]>(
  db: Db<TSchemas>,
  options: TracingOptions = {},
): Db<TSchemas> {
  if (tracedClients.has(db)) return db

  const tracing = createQueryTracing(options)

  if (!tracing) return db

  const factory = tracingFactories.get(db)

  if (!factory)
    throw new QueryError({ message: 'withTracing expects a Stratom database client' })

  return factory(tracing) as Db<TSchemas>
}

function createTracedClient<TSchemas extends readonly AnyTable[]>(
  context: DatabaseClientContext<TSchemas>,
  executor: Executor,
  transactionScope: TransactionScope | undefined,
  tracing: QueryTracing,
): Db<TSchemas> {
  const tracedContext = { ...context, tracing }
  const createClient = (executor: Executor, scope?: TransactionScope): Db<TSchemas> => {
    const tracedExecutor: Executor = {
      openCursor: executor.openCursor?.bind(executor),
      openStreamCursor:
        executor.openStreamCursor &&
        ((query, signal) => executor.openStreamCursor!(query, signal, tracing)),
      execute: (query, options) =>
        executor.execute(query, { source: 'query', ...options, tracing }),
      run: (query, options) =>
        executor.run(query, { source: 'query', ...options, tracing }),
    }

    const client = createScopedClient(tracedContext, tracedExecutor, scope, createClient)
    tracedClients.add(client)
    return client
  }

  return createClient(executor, transactionScope)
}

/**
 * Creates a Stratom client from a db0 connector and table handles.
 *
 * @example
 *   import postgresql from 'db0/connectors/postgresql'
 *
 *   const db = createDatabase({
 *     connector: postgresql({ url: process.env.DATABASE_URL! }),
 *     schemas: [User],
 *   })
 *   await db.transaction(async (trx) => {
 *     await trx.insert(User).values({ name: 'Alice' }).execute()
 *   })
 *   await db.close()
 *
 * @param config - Connector and registered schemas.
 *
 * @returns Client with `schemas`, `execute`, `from`, `insert`, `update`, `delete`, `migrate`,
 *   `transaction`, `ping`, and `close`
 *
 * @throws {SchemaError} Configuration, registered handles, or namespace intent is
 *   invalid.
 * @throws {QueryError} The connector or session provider lacks required capabilities.
 */
function createDatabase<
  const TSchemas extends readonly AnyTable[] = readonly TableHandle[],
>(config: CreateDatabaseConfig<TSchemas>): Db<TSchemas> {
  const context = createDatabaseContext(config)

  /**
   * Creates a root or transaction-scoped database client.
   *
   * @param executor - Executor backing the client.
   * @param transactionScope - Optional transaction scope for the client.
   */
  const createClient = (
    executor: Executor,
    transactionScope?: TransactionScope,
  ): Db<TSchemas> => {
    const client = createScopedClient(context, executor, transactionScope, createClient)
    tracingFactories.set(client, (tracing) =>
      createTracedClient(context, executor, transactionScope, tracing),
    )

    return client
  }

  return createClient(context.rootExecutor)
}

/**
 * Creates a client and returns it after one expand-only migration succeeds.
 * Even additive changes can fail, for example when existing rows violate a new
 * constraint. On failure, startup closes the client before rejecting.
 *
 * @param config - The same connector, schemas and client options as `createDatabase`.
 * @param options - Cancellation signal and lock timeout. The timeout applies only
 *   to lock acquisition.
 *
 * @returns A ready client that the caller owns and closes.
 */
async function createMigratedDatabase<
  const TSchemas extends readonly AnyTable[] = readonly TableHandle[],
>(
  config: CreateDatabaseConfig<TSchemas>,
  options?: Pick<MigrationExecuteOptions, 'signal' | 'lockTimeoutMs'>,
): Promise<Db<TSchemas>> {
  const db = createDatabase(config)
  const migration = await attempt(() =>
    db.migrate().policy('expand-only').execute({
      signal: options?.signal,
      lockTimeoutMs: options?.lockTimeoutMs,
    }),
  )

  if (migration.ok) return db

  const closed = await attempt(() => db.close())

  if (!closed.ok) throw withOperationCleanupFailure(migration.error, closed.error)

  throw migration.error
}

export { createDatabase, createMigratedDatabase, withTracing }

import type { Connector } from 'db0'
import { AsyncLocalStorage } from 'node:async_hooks'

import type { MigrateBuilder, MigrationExecuteOptions } from '@/ddl'
import { createMigrateBuilder } from '@/ddl'
import { bindDesiredSchema } from '@/ddl/desiredSchema'
import { isTableHandle } from '@/defineTable'
import type {
  CompiledQuery as DialectCompiledQuery,
  DialectOperations,
  DialectQueryResolution,
  OperationCommand,
} from '@/dialects'
import { resolveDialect } from '@/dialects'
import type {
  NamespaceIdentifierInput,
  RelationIdentityInput,
} from '@/migrations/canonicalRelationIdentity'
import { validateApplicationId } from '@/migrations/coordinationScope'
import type { MigrationOwnershipDeclaration } from '@/migrations/migrationOwnership'
import type { ColumnNamingFunction } from '@/naming'
import { withOperationCleanupFailure } from '@/operations/cleanup'
import type { OperationContext } from '@/operations/coordinator'
import { OperationCoordinator } from '@/operations/coordinator'
import {
  contextualOperationError,
  operationCommandErrorMessage,
} from '@/operations/errorContext'
import type { OperationSessionProvider } from '@/operations/operationSession'
import type {
  DeleteBuilder,
  Executor,
  InsertBuilder,
  InsertValuesBuilder,
  QueryBuilder,
  UpdateBuilder,
  UpdateSetBuilder,
  ValueMapConfig,
} from '@/query'
import {
  createDeleteBuilder,
  createInsertBuilder,
  createTableBuilder,
  createUpdateBuilder,
  createValueMapper,
  validateInsertRow,
} from '@/query'
import type { CompiledQuery as ExecutableQuery } from '@/query/compiled'
import { assertCompiledQuery, restoreResultNames } from '@/query/compiled'
import type { CteMethods } from '@/query/cte'
import { createCteMethods, cteAttachments, cteBase, cteDefinitions } from '@/query/cte'
import type { StreamCursor } from '@/query/cursor'
import { assertFetchCount, withCursorCleanupFailure } from '@/query/cursor'
import type { QueryTracing, TracingOptions } from '@/query/observation'
import { createQueryTracing } from '@/query/observation'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import { resolveColumnNames } from '@/schemas/physicalColumn'
import type { TableHandle } from '@/types'
import type { CteHandle } from '@/types/cte'
import type { ReadSource } from '@/types/tableHandle'
import type { InferSelect } from '@/types/views'
import type { Attempt } from '@/utils/error'
import {
  MigrationError,
  QueryError,
  SchemaError,
  attempt,
  isErrorTag,
} from '@/utils/error'

import { prepareUpdatePatch } from './query/arithmetic'
import type { SqlTag } from './sql'
import { createSqlTag } from './sql'

/** Options established before a root transaction runs its first query. */
type TransactionOptions =
  | Readonly<{ isolationLevel: 'serializable'; behavior?: never }>
  | Readonly<{ behavior: 'immediate'; isolationLevel?: never }>

type TransactionContext = {
  nextCursorId: number
  nextSavepointId: number
  poisoned: boolean
}

type TransactionScope = {
  active: boolean
  context: TransactionContext
  operation: OperationContext
  parent: TransactionScope | undefined
  cursors: Set<ScopeCursor>
  cursorCleanupFailures: unknown[]
  sqlFailure?: { cause: unknown }
  queue: Promise<void>
}

type TransactionScopeFrame = {
  readonly scope: TransactionScope
  readonly parent: TransactionScopeFrame | undefined
}

let activeTransactionScope: AsyncLocalStorage<TransactionScopeFrame> | undefined

/** Creates the shared async context only when server operations need it. */
function getActiveTransactionScope(): AsyncLocalStorage<TransactionScopeFrame> {
  return (activeTransactionScope ??= new AsyncLocalStorage<TransactionScopeFrame>())
}

/**
 * Checks whether one transaction scope is nested beneath another.
 *
 * @param candidate - Scope that may be a descendant.
 * @param ancestor - Potential ancestor scope.
 */
function isDescendantScope(
  candidate: TransactionScope,
  ancestor: TransactionScope,
): boolean {
  let scope: TransactionScope | undefined = candidate.parent

  while (scope) {
    if (scope === ancestor) return true

    scope = scope.parent
  }

  return false
}

/** Creates the error reported after failed savepoint cleanup poisons a transaction. */
function transactionPoisonedError(): QueryError {
  return new QueryError({
    message: 'Transaction is no longer usable after savepoint cleanup failed',
  })
}

/**
 * Queues work on a transaction scope while enforcing scope ownership.
 *
 * @param scope - Transaction scope that owns the operation.
 * @param operation - Asynchronous work to schedule.
 */
function scheduleTransactionScope<T>(
  scope: TransactionScope,
  operation: () => Promise<T>,
): Promise<T> {
  const ownershipError = transactionScopeOwnershipError(scope)

  if (ownershipError) return Promise.reject(ownershipError)

  if (!scope.active) {
    return Promise.reject(
      new QueryError({ message: 'Transaction client is no longer active' }),
    )
  }

  const previous = scope.queue
  let finish!: () => void
  scope.queue = new Promise<void>((resolve) => {
    finish = resolve
  })

  return (async () => {
    await previous

    try {
      if (!scope.active) {
        throw new QueryError({ message: 'Transaction client is no longer active' })
      }

      if (scope.context.poisoned) throw transactionPoisonedError()

      return await operation()
    } finally {
      finish()
    }
  })()
}

/**
 * Waits until all work queued on a transaction scope has settled.
 *
 * @param scope - Transaction scope to drain.
 */
async function drainTransactionScope(scope: TransactionScope): Promise<void> {
  for (;;) {
    const tail = scope.queue
    await tail

    if (scope.queue === tail) return
  }
}

/** Options for {@link createDatabase}. */
type CreateDatabaseConfig<
  TSchemas extends readonly TableHandle[] = readonly TableHandle[],
> = {
  /** Db0 connector (e.g. postgresql from `db0/connectors/postgresql`). */
  connector: Connector
  /** Physical names for columns without an explicit column name. Resolved once per client. */
  naming?: { columns?: ColumnNamingFunction }
  /** Registered table handles; may be empty. */
  schemas: TSchemas
  /** Explicit default namespace for migration registrations with omitted namespaces. */
  defaultNamespace?: readonly NamespaceIdentifierInput[]
  /** Explicit provider for a custom connector. It owns its sessions and shutdown. */
  operationSessionProvider?: OperationSessionProvider
  /** Stable application identity for migration coordination and history. */
  applicationId?: string
  /** Optional explicit migration authority beyond exact complete registered relations. */
  migrationOwnership?: readonly MigrationOwnershipDeclaration[]
  /** Record acknowledged migrations and allow reads of this application's history. */
  migrationHistory?: boolean
  /**
   * Global JS↔SQL value mapping overrides (applied after column metadata,
   * before dialect defaults when column overrides are absent).
   */
  map?: ValueMapConfig
}

/**
 * Stratom client: owns the db0 database lifecycle and table registry.
 * Transaction clients (`trx`) share the same query and execution surface.
 */
type Db<TSchemas extends readonly TableHandle[] = readonly TableHandle[]> = CteMethods & {
  with(...sources: readonly CteHandle<unknown>[]): {
    from<T extends ReadSource>(source: T): QueryBuilder<T>
  }
  /** Registered table handles from `createDatabase`. */
  readonly schemas: TSchemas
  /**
   * Trivial connectivity check (`SELECT 1` via the owned db0 instance).
   *
   * @throws {QueryError} The client or transaction scope is closed.
   * @throws {DriverError} The connectivity SQL fails below Stratom.
   */
  ping(): Promise<void>
  /**
   * Executes compiled SQL with ordered, driver-ready parameters.
   * Returns provider rows without table-specific result mapping.
   *
   * @throws {QueryError} The client, transaction scope, or session guard is invalid.
   * @throws {DriverError} The SQL fails below Stratom.
   */
  execute(compiled: ExecutableQuery): Promise<unknown[]>
  /** Executes a SQL template immediately, binding each interpolated value. */
  readonly sql: SqlTag
  /** Start a query rooted on a registered table handle. */
  from<THandle extends CteHandle<unknown>>(handle: THandle): QueryBuilder<THandle>
  from<THandle extends TableHandle>(handle: THandle): QueryBuilder<THandle>
  /**
   * Insert rows into a registered table.
   *
   * @example
   *   await db.insert(User).values({ name: 'Alice' }).executeTakeFirstOrThrow()
   */
  insert<THandle extends TableHandle>(handle: THandle): InsertValuesBuilder<THandle>
  /**
   * Update rows in a registered table.
   *
   * @example
   *   await db.update(User).set({ name: 'Bob' }).where(User.id, 'eq', 1).execute()
   */
  update<THandle extends TableHandle>(handle: THandle): UpdateSetBuilder<THandle>
  /**
   * Delete rows from a registered table.
   * Returns all deleted rows by default.
   *
   * @example
   *   const deleted = await db
   *     .delete(User)
   *     .where(User.id, 'eq', 1)
   *     .executeTakeFirstOrThrow()
   */
  delete<THandle extends TableHandle>(
    handle: THandle,
  ): DeleteBuilder<THandle, InferSelect<THandle>>
  /** Desired-state migrations for registered table handles. */
  migrate(): MigrateBuilder
  /**
   * Executes migrations with the default permissions and policy.
   * Equivalent to `migrate().execute(options)`. The caller still closes the client.
   *
   * @param options - Cancellation signal and execution deadlines passed to the builder.
   */
  runMigrations(options?: MigrationExecuteOptions): Promise<void>
  /**
   * Callback transaction: commits on success, rolls back on error.
   * Nested calls use SAVEPOINT / ROLLBACK TO / RELEASE.
   *
   * @throws {QueryError} The client or transaction scope is invalid.
   * @throws {DriverError} A transaction command fails below Stratom.
   * @throws {Error} The callback's thrown value propagates unchanged, including tagged
   *   errors and defects.
   */
  transaction<T>(
    fn: (trx: Db<TSchemas>) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>
  /**
   * Releases underlying connection resources. Idempotent after first call.
   *
   * @throws {QueryError} Closure is attempted from an active callback or transaction
   *   client.
   * @throws {Error} The session provider's shutdown rejection propagates unchanged.
   */
  close(): Promise<void>
  /**
   * Closes the database client when its asynchronous disposal scope exits.
   *
   * @throws {QueryError} Closure is attempted from an active callback or transaction
   *   client.
   * @throws {Error} The session provider's shutdown rejection propagates unchanged.
   */
  [Symbol.asyncDispose](): Promise<void>
}

/**
 * Formats a structured authored relation for diagnostics.
 *
 * @param relation - Structured authored relation intent.
 */
function formatAuthoredRelation(relation: RelationIdentityInput): string {
  const segments =
    relation.namespace?.map(
      ({ role, spelling }) => `${role}:${JSON.stringify(spelling)}`,
    ) ?? []

  segments.push(`relation:${JSON.stringify(relation.relation)}`)
  return `[${segments.join(', ')}]`
}

/** Exact authored relation key used before dialect/session resolution. */
function authoredRelationKey(info: ReturnType<TableHandle['getTableMetadata']>): string {
  return JSON.stringify([
    info.relation.namespace?.map((segment) => [segment.role, segment.spelling]),
    info.relation.relation,
  ])
}

/**
 * Asserts that all schemas are valid table handles with unique keys.
 *
 * @example
 *   assertHandles([User, Post])
 *
 * @param schemas - Array of table handles to validate.
 *
 * @throws SchemaError - When a value is not a table handle or keys are duplicated.
 */
function assertHandles(schemas: readonly TableHandle[]): void {
  const seen = new Set<string>()

  for (const schema of schemas) {
    if (!isTableHandle(schema)) {
      throw new SchemaError({
        message: 'createDatabase schemas must be table handles from defineTable()',
      })
    }

    const info = schema.getTableMetadata()
    const key = authoredRelationKey(info)

    if (seen.has(key)) {
      throw new SchemaError({
        message: `duplicate table registration for ${formatAuthoredRelation(info.relation)}`,
      })
    }

    seen.add(key)
  }
}

/** Runs a known session lifecycle command with context from its structured command. */
async function runOperationCommand(
  executor: Executor,
  operations: DialectOperations,
  command: OperationCommand,
  dialectId: string,
  tracing?: QueryTracing,
): Promise<void> {
  const compiled = operations.compile(command)

  try {
    await executor.run(compiled, { source: 'lifecycle', tracing })
  } catch (cause) {
    throw contextualOperationError(
      cause,
      operationCommandErrorMessage(dialectId, command),
    )
  }
}

function createRootTransactionScope(operation: OperationContext): TransactionScope {
  return {
    active: true,
    context: { nextCursorId: 1, nextSavepointId: 1, poisoned: false },
    operation,
    parent: undefined,
    cursors: new Set(),
    cursorCleanupFailures: [],
    queue: Promise.resolve(),
  }
}

/** Runs a root transaction and retains the callback failure during rollback. */
async function runRootTransactionCallback<T>(
  scope: TransactionScope,
  inheritedTransactionFrame: TransactionScopeFrame | undefined,
  fn: (scope: TransactionScope) => Promise<T>,
): Promise<T> {
  const callback = await attempt(() =>
    getActiveTransactionScope().run({ scope, parent: inheritedTransactionFrame }, () =>
      fn(scope),
    ),
  )

  return finishTransactionScope(scope, callback)
}

/** Runs a root transaction and retains the callback failure during rollback. */
async function runRootTransaction<T>(
  coordinator: OperationCoordinator,
  dialectId: string,
  operations: DialectOperations,
  inheritedTransactionFrame: TransactionScopeFrame | undefined,
  fn: (scope: TransactionScope) => Promise<T>,
  tracing?: QueryTracing,
  options?: TransactionOptions,
): Promise<T> {
  return coordinator.run(async (operation) => {
    await runOperationCommand(
      operation.executor,
      operations,
      { kind: 'begin', ...options },
      dialectId,
    )

    const scope = createRootTransactionScope(operation)

    try {
      const result = await runRootTransactionCallback(
        scope,
        inheritedTransactionFrame,
        fn,
      )

      await runOperationCommand(
        operation.executor,
        operations,
        { kind: 'commit' },
        dialectId,
      )

      return result
    } catch (error) {
      const rollback = await attempt(() =>
        runOperationCommand(
          operation.executor,
          operations,
          { kind: 'rollback' },
          dialectId,
        ),
      )

      if (!rollback.ok) operation.discard()

      throw error
    }
  }, tracing)
}

/** Runs a nested transaction with savepoint cleanup and queue ownership. */
async function runNestedTransactionCallback<T>(
  transactionScope: TransactionScope,
  nestedScope: TransactionScope,
  dialectId: string,
  operations: DialectOperations,
  savepointId: number,
  inheritedTransactionFrame: TransactionScopeFrame | undefined,
  fn: (scope: TransactionScope) => Promise<T>,
  tracing?: QueryTracing,
): Promise<T> {
  const callback = await attempt(() =>
    getActiveTransactionScope().run(
      { scope: nestedScope, parent: inheritedTransactionFrame },
      () => fn(nestedScope),
    ),
  )

  const finalized = await attempt(() => finishTransactionScope(nestedScope, callback))

  if (!finalized.ok)
    return rollbackNestedTransaction(
      transactionScope,
      dialectId,
      operations,
      savepointId,
      finalized.error,
      tracing,
    )

  await executeSavepoint(
    transactionScope,
    dialectId,
    operations,
    'releaseSavepoint',
    savepointId,
    tracing,
  )

  return finalized.value
}

/** Runs a nested transaction with savepoint cleanup and queue ownership. */
async function runNestedTransaction<T>(
  transactionScope: TransactionScope,
  dialectId: string,
  operations: DialectOperations,
  inheritedTransactionFrame: TransactionScopeFrame | undefined,
  fn: (scope: TransactionScope) => Promise<T>,
  tracing?: QueryTracing,
): Promise<T> {
  return scheduleTransactionScope(transactionScope, async () => {
    const savepointId = transactionScope.context.nextSavepointId++

    await executeSavepoint(
      transactionScope,
      dialectId,
      operations,
      'createSavepoint',
      savepointId,
      tracing,
    )

    const nestedScope: TransactionScope = {
      active: true,
      context: transactionScope.context,
      operation: transactionScope.operation,
      parent: transactionScope,
      cursors: new Set(),
      cursorCleanupFailures: [],
      queue: Promise.resolve(),
    }

    return runNestedTransactionCallback(
      transactionScope,
      nestedScope,
      dialectId,
      operations,
      savepointId,
      inheritedTransactionFrame,
      fn,
      tracing,
    )
  })
}

type ClientQueryContext = Omit<Parameters<typeof createTableBuilder>[0], 'handle'> & {
  query: DialectQueryResolution
  ensureClientOpen: () => void
  isRegistered: (handle: TableHandle) => boolean
}

/** Creates the query and insert entry points for a database client. */
function createReadInsertMethods(context: ClientQueryContext) {
  const with_ = (...sources: readonly CteHandle<unknown>[]) => {
    context.ensureClientOpen()
    const query = { ...context.query }
    cteAttachments.set(query, sources)
    return {
      from: <T extends ReadSource>(source: T) => queryFrom(source, { ...context, query }),
    }
  }

  return {
    ...createCteMethods(context.executor, context.query, context.ensureClientOpen),
    with: with_,
    /** Starts a read query for a registered table handle. */
    from: <THandle extends ReadSource>(handle: THandle) => queryFrom(handle, context),
    /** Starts an insert operation for a registered table handle. */
    insert: <THandle extends TableHandle>(handle: THandle) => insertInto(handle, context),
  }
}

/** Creates the update and delete entry points for a database client. */
function createUpdateDeleteMethods(context: ClientQueryContext) {
  return {
    /** Starts an update operation for a registered table handle. */
    update: <THandle extends TableHandle>(handle: THandle) =>
      updateTable(handle, context),
    /** Starts a delete operation for a registered table handle. */
    delete: <THandle extends TableHandle>(handle: THandle) => deleteFrom(handle, context),
  }
}

/** Binds executor calls to the transaction queue when the client owns a scope. */
function createClientExecutor(
  executor: Executor,
  scope: TransactionScope | undefined,
  ensureClientOpen: () => void,
  operations: DialectOperations,
): Executor {
  return scope
    ? {
        openCursor: (query, signal) =>
          openTransactionCursor(scope, executor, operations, query, signal),
        /**
         * Executes a row-returning query in the transaction queue.
         *
         * @param compiled - Compiled SQL, bound parameters, and optional session
         *   preconditions.
         */
        execute(compiled, options) {
          ensureClientOpen()
          return scheduleTransactionScope(scope, () => {
            compiled.assertSession?.(scope.operation.identity)
            return runCursorScopeSql(scope, () => executor.execute(compiled, options))
          })
        },
        /**
         * Runs a statement in the transaction queue.
         *
         * @param compiled - Compiled SQL, bound parameters, and optional session
         *   preconditions.
         */
        run(compiled, options) {
          ensureClientOpen()
          return scheduleTransactionScope(scope, () => {
            compiled.assertSession?.(scope.operation.identity)
            return runCursorScopeSql(scope, () => executor.run(compiled, options))
          })
        },
      }
    : {
        openStreamCursor: executor.openStreamCursor?.bind(executor),
        execute(compiled, options) {
          ensureClientOpen()
          return executor.execute(compiled, options)
        },
        run(compiled, options) {
          ensureClientOpen()
          return executor.run(compiled, options)
        },
      }
}

/**
 * Checks database connectivity with a trivial query.
 *
 * @example
 *   await db.ping()
 */
async function pingClient(
  clientExecutor: Executor,
  operations: DialectOperations,
  dialectId: string,
  ensureClientOpen: () => void,
): Promise<void> {
  ensureClientOpen()

  const compiled = operations.compile({ kind: 'ping' })
  try {
    await clientExecutor.execute(compiled, { source: 'lifecycle' })
  } catch (cause) {
    throw contextualOperationError(
      cause,
      operationCommandErrorMessage(dialectId, { kind: 'ping' }),
    )
  }
}

/** Checks registration by exact authored relation identity. */
function createRegistrationCheck(schemas: readonly TableHandle[]) {
  const registry = new Map<string, TableHandle>()

  for (const handle of schemas) {
    const info = handle.getTableMetadata()
    registry.set(authoredRelationKey(info), handle)
  }

  /**
   * Checks whether a table handle's authored relation is registered.
   *
   * @param handle - Table handle to check.
   */
  const isRegistered = (handle: TableHandle): boolean => {
    const info = handle.getTableMetadata()
    return registry.has(authoredRelationKey(info))
  }

  return isRegistered
}

/**
 * Creates a desired-state migration builder for the registered tables.
 *
 * @example
 *   const plan = await db.migrate().plan()
 *   const preview = await db.migrate().dryRun()
 */
function createClientMigration(
  config: CreateDatabaseConfig,
  dialect: ReturnType<typeof resolveDialect>,
  coordinator: OperationCoordinator,
  clientExecutor: Executor,
  ensureClientOpen: () => void,
  ensureOpen: () => void,
  transactionScope?: TransactionScope,
  tracing?: QueryTracing,
  columnNames?: ResolvedColumnNames,
): MigrateBuilder {
  ensureClientOpen()
  return createMigrateBuilder({
    schemas: config.schemas,
    ...(config.migrationHistory === true
      ? { historyDialect: dialect, inTransaction: !!transactionScope }
      : {}),
    migration: clientMigrationAdapter(dialect, config.map, columnNames),
    runOperation: createMigrationRunner(
      coordinator,
      clientExecutor,
      ensureClientOpen,
      ensureOpen,
      transactionScope,
      tracing,
    ),
    ...(config.applicationId === undefined
      ? {}
      : { applicationId: config.applicationId }),
    ...(config.defaultNamespace === undefined
      ? {}
      : { defaultNamespace: config.defaultNamespace }),
    ...(config.migrationOwnership === undefined
      ? {}
      : { migrationOwnership: config.migrationOwnership }),
    /** Prevents migration execution from inside a transaction client. */
    assertCanExecute() {
      if (transactionScope) {
        throw new MigrationError({
          message: 'Cannot execute migrations inside a transaction',
        })
      }
    },
  })
}

/** Binds the client's explicit result contract without changing shared dialect policies. */
function clientMigrationAdapter(
  dialect: ReturnType<typeof resolveDialect>,
  map?: ValueMapConfig,
  columnNames?: ResolvedColumnNames,
) {
  const schema = dialect.migration.planning.schema
  return {
    ...dialect.migration,
    planning: {
      ...dialect.migration.planning,
      columnNames,
      schema: bindDesiredSchema(schema, map),
    },
  }
}

/** Owns root client execution and shutdown through the operation coordinator. */
function createDatabaseLifecycle(
  coordinator: OperationCoordinator,
  dialectId: string,
  operations: DialectOperations,
) {
  let closed = false
  let closePromise: Promise<void> | undefined

  /** Asserts that the root database client remains open. */
  const ensureOpen = () => {
    if (closed) {
      throw new QueryError({ message: 'Database has been closed' })
    }
  }

  const rootExecutor = createRootExecutor(coordinator, ensureOpen, dialectId, operations)

  /** Closes the root database client and its operation coordinator. */
  const close = (): Promise<void> => {
    if (coordinator.currentToken()) {
      return Promise.reject(
        new QueryError({
          message:
            'Cannot close the root database client inside an active operation callback',
        }),
      )
    }

    if (closePromise) return closePromise

    closed = true
    return (closePromise = coordinator.close())
  }

  return { ensureOpen, rootExecutor, close }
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
  const TSchemas extends readonly TableHandle[] = readonly TableHandle[],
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

const tracingFactories = new WeakMap<object, (tracing: QueryTracing) => object>()
const tracedClients = new WeakSet()

/** Returns an isolated tracing view sharing the client's sessions and close lifecycle. */
function withTracing<TSchemas extends readonly TableHandle[]>(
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

function createTracedClient<TSchemas extends readonly TableHandle[]>(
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

/** Rejects work after client closure or transaction-scope expiration. */
function assertClientOpen(
  ensureOpen: () => void,
  transactionScope: TransactionScope | undefined,
): void {
  if (transactionScope) {
    if (!transactionScope.active) {
      throw new QueryError({ message: 'Transaction client is no longer active' })
    }
  } else {
    ensureOpen()
  }
}

/**
 * Closes a root client and rejects attempts to close transaction clients.
 *
 * @example
 *   await db.close()
 */

function closeClient(
  ensureClientOpen: () => void,
  close: () => Promise<void>,
  transactionScope: TransactionScope | undefined,
): Promise<void> {
  if (transactionScope) {
    try {
      ensureClientOpen()
    } catch (cause) {
      return Promise.reject(cause)
    }

    return Promise.reject(
      new QueryError({ message: 'Transaction clients cannot close the database' }),
    )
  }

  return close()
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
function createScopedClient<TSchemas extends readonly TableHandle[]>(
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
    dialect.operations,
  )

  /** Executes SQL through the current scope without repeating value mapping. */
  const execute = async (compiled: ExecutableQuery): Promise<unknown[]> => {
    ensureClientOpen()
    assertCompiledQuery(compiled)
    return restoreResultNames(compiled, await clientExecutor.execute(compiled))
  }

  const queryContext = { ...context, executor: clientExecutor, ensureClientOpen }
  const readMethods = createReadInsertMethods(queryContext)

  const { update, delete: delete_ } = createUpdateDeleteMethods(queryContext)

  /** Closes the root client; rejects transaction-scoped closure. */
  const closeScopedClient = () => closeClient(ensureClientOpen, close, transactionScope)

  return {
    schemas,
    ping: () =>
      pingClient(clientExecutor, dialect.operations, dialect.id, ensureClientOpen),
    sql: createSqlTag(dialect.query.rawSql, execute),
    execute,
    ...readMethods,
    update,
    delete: delete_,
    ...createScopedMigrationMethods(queryContext, transactionScope),
    transaction: (fn, options) =>
      runClientTransaction(
        fn,
        context,
        transactionScope,
        ensureClientOpen,
        createClient,
        options,
      ),
    close: closeScopedClient,
    [Symbol.asyncDispose]: closeScopedClient,
  }
}

/**
 * Resolves the connector's dialect, registered handles, and value mapping once.
 *
 * @param config - Connector, registered schemas, and client options.
 *
 * @returns The connector's dialect, registered handles, and value mapping once.
 */
function createDatabaseContext<TSchemas extends readonly TableHandle[]>(
  config: CreateDatabaseConfig<TSchemas>,
) {
  assertHandles(config.schemas)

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
    dialect.id,
    dialect.operations,
  )

  return {
    tracing: undefined as QueryTracing | undefined,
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

type DatabaseClientContext<TSchemas extends readonly TableHandle[]> = ReturnType<
  typeof createDatabaseContext<TSchemas>
>

/** Validates and copies caller-owned transaction options before work enters the queue. */
function resolveTransactionOptions(options: unknown): TransactionOptions | undefined {
  if (options === undefined) return undefined

  if (
    options !== null &&
    typeof options === 'object' &&
    Reflect.ownKeys(options).every(
      (key) => key === 'isolationLevel' || key === 'behavior',
    )
  ) {
    const isolationLevel =
      'isolationLevel' in options ? options.isolationLevel : undefined

    const behavior = 'behavior' in options ? options.behavior : undefined

    if (isolationLevel === 'serializable' && behavior === undefined) {
      return { isolationLevel: 'serializable' }
    }

    if (behavior === 'immediate' && isolationLevel === undefined) {
      return { behavior: 'immediate' }
    }
  }

  throw new QueryError({
    message:
      'Unsupported transaction options; use isolationLevel: serializable or behavior: immediate',
  })
}

/**
 * Selects a root transaction or nested savepoint while preserving scope ownership.
 *
 * @param fn - Work to run inside the transaction.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 * @param transactionScope - Owning transaction queue and nested-scope lifecycle state.
 * @param ensureClientOpen - Guard that rejects closed or expired client scopes.
 * @param createClient - Factory for a client bound to a supplied transaction executor.
 *
 * @returns The callback value after its root transaction or nested savepoint completes.
 */
async function runClientTransaction<TSchemas extends readonly TableHandle[], T>(
  fn: (trx: Db<TSchemas>) => Promise<T>,
  context: DatabaseClientContext<TSchemas>,
  transactionScope: TransactionScope | undefined,
  ensureClientOpen: () => void,
  createClient: (executor: Executor, transactionScope?: TransactionScope) => Db<TSchemas>,
  options?: TransactionOptions,
): Promise<T> {
  const { coordinator, dialect } = context
  ensureClientOpen()

  if (transactionScope) {
    const ownershipError = transactionScopeOwnershipError(transactionScope)

    if (ownershipError) throw ownershipError

    if (options !== undefined) {
      throw new QueryError({
        message: 'Transaction options cannot be set inside a nested transaction',
      })
    }
  }

  const resolvedOptions = resolveTransactionOptions(options)
  const inheritedTransactionFrame = getActiveTransactionScope().getStore()

  if (!transactionScope) {
    return runRootTransaction(
      coordinator,
      dialect.id,
      dialect.operations,
      inheritedTransactionFrame,
      (scope) => fn(createClient(scope.operation.executor, scope)),
      context.tracing,
      resolvedOptions,
    )
  }

  return runNestedTransaction(
    transactionScope,
    dialect.id,
    dialect.operations,
    inheritedTransactionFrame,
    (scope) => fn(createClient(scope.operation.executor, scope)),
    context.tracing,
  )
}

/**
 * Creates a read builder after checking the handle's registration.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns A table query builder with the client's execution and value-mapping context.
 */
function queryFrom<THandle extends ReadSource>(
  handle: THandle,
  context: ClientQueryContext,
): QueryBuilder<THandle> {
  const {
    dialect,
    query,
    mapper,
    executor: clientExecutor,
    ensureClientOpen,
    isRegistered,
  } = context

  ensureClientOpen()

  const cte = cteDefinitions.get(cteBase(handle))

  if (cte) {
    if (cte.owner !== clientExecutor)
      throw new QueryError({ message: 'CTEs must share the same client scope' })

    return createTableBuilder<THandle>({
      handle,
      dialect,
      query,
      executor: clientExecutor,
      mapper,
    })
  }

  if (!isTableHandle(handle)) {
    throw new SchemaError({
      message: 'db.from() expects a table handle from defineTable()',
    })
  }

  const info = handle.getTableMetadata()

  if (!isRegistered(handle)) {
    throw new SchemaError({
      message: `table ${formatAuthoredRelation(info.relation)} is not registered on this client; pass it in createDatabase({ schemas })`,
    })
  }

  return createTableBuilder<THandle>({
    handle,
    dialect,
    query,
    executor: clientExecutor,
    mapper,
  })
}

/**
 * Creates an insert entry point with schema validation and value mapping.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns An insert entry point using the registered handle's validation and value
 *   mapping.
 */
function insertInto<THandle extends TableHandle>(
  handle: THandle,
  context: ClientQueryContext,
): InsertValuesBuilder<THandle> {
  const {
    dialect,
    query,
    mapper,
    executor: clientExecutor,
    ensureClientOpen,
    isRegistered,
  } = context

  ensureClientOpen()

  const info = assertRegisteredHandle(handle, 'insert', isRegistered)

  return {
    /**
     * Supplies one or more rows for the insert.
     *
     * @example
     *   const rows = [{ name: 'Alice' }, { name: 'Bob' }]
     *   await db.insert(User).values(rows).execute()
     *
     * @param rowOrRows - Insert row or non-empty array of rows.
     */
    values: (rowOrRows) => {
      const list = Array.isArray(rowOrRows) ? rowOrRows : [rowOrRows]

      if (list.length === 0) {
        throw new QueryError({
          message: `insert into "${info.name}" requires at least one row`,
        })
      }

      const validated = list.map((row) => validateInsertRow(handle, row))
      return createInsertBuilder({
        handle,
        dialect,
        query,
        executor: clientExecutor,
        mapper,
        rows: validated,
        returning: { kind: 'all' },
      }) as InsertBuilder<THandle, InferSelect<THandle>>
    },
  }
}

/**
 * Rejects operations on handles absent from the client's registration.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param method - Public client method named in invalid-handle diagnostics.
 * @param isRegistered - Predicate checking whether the table handle belongs to this
 *   client.
 *
 * @returns The registered table's column entries; invalid or unregistered handles throw.
 */
function assertRegisteredHandle(
  handle: TableHandle,
  method: string,
  isRegistered: ClientQueryContext['isRegistered'],
) {
  if (!isTableHandle(handle)) {
    throw new SchemaError({
      message: `db.${method}() expects a table handle from defineTable()`,
    })
  }

  const info = handle.getTableMetadata()

  if (!isRegistered(handle)) {
    throw new SchemaError({
      message: `table ${formatAuthoredRelation(info.relation)} is not registered on this client; pass it in createDatabase({ schemas })`,
    })
  }

  return info
}

/**
 * Creates an update entry point with patch validation and value mapping.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns An update entry point using the registered handle's writable-column
 *   validation.
 */
function updateTable<THandle extends TableHandle>(
  handle: THandle,
  context: ClientQueryContext,
): UpdateSetBuilder<THandle> {
  const {
    dialect,
    query,
    mapper,
    executor: clientExecutor,
    ensureClientOpen,
    isRegistered,
  } = context

  ensureClientOpen()
  assertRegisteredHandle(handle, 'update', isRegistered)
  return {
    /**
     * Supplies the column patch for the update.
     *
     * @example
     *   await db.update(User).set({ name: 'Bob' }).where(User.id, 'eq', 1).execute()
     *
     * @param patch - Non-empty patch of updatable columns.
     */
    set: (patch) => {
      const validated = prepareUpdatePatch(handle, patch, mapper)
      return createUpdateBuilder({
        handle,
        dialect,
        query,
        executor: clientExecutor,
        mapper,
        patch: validated,
        allowAll: false,
        returning: { kind: 'all' },
      }) as UpdateBuilder<THandle, InferSelect<THandle>>
    },
  }
}

/**
 * Creates a delete entry point for a registered handle.
 *
 * @param handle - Table handle whose schema and relation metadata are required.
 * @param context - Resolved namespace, client, or session dependencies used by this
 *   operation.
 *
 * @returns A delete builder bound to the registered handle and client executor.
 */
function deleteFrom<THandle extends TableHandle>(
  handle: THandle,
  context: ClientQueryContext,
): DeleteBuilder<THandle, InferSelect<THandle>> {
  const {
    dialect,
    query,
    mapper,
    executor: clientExecutor,
    ensureClientOpen,
    isRegistered,
  } = context

  ensureClientOpen()
  assertRegisteredHandle(handle, 'delete', isRegistered)
  return createDeleteBuilder({
    handle,
    dialect,
    query,
    executor: clientExecutor,
    mapper,
    allowAll: false,
    returning: { kind: 'all' },
  }) as DeleteBuilder<THandle, InferSelect<THandle>>
}

/**
 * Rolls back a savepoint while retaining the callback's primary failure.
 *
 * @param transactionScope - Owning transaction queue and nested-scope lifecycle state.
 * @param operations - Session lifecycle operations used for transaction and savepoint
 *   boundaries.
 * @param savepointId - Savepoint sequence number used to identify nested transaction
 *   commands.
 * @param callbackError - Original callback rejection retained during transaction cleanup.
 */
async function rollbackNestedTransaction(
  transactionScope: TransactionScope,
  dialectId: string,
  operations: DialectOperations,
  savepointId: number,
  callbackError: unknown,
  tracing?: QueryTracing,
): Promise<never> {
  const rawExecutor = transactionScope.operation.executor

  if (transactionScope.context.poisoned) throw callbackError

  try {
    await runOperationCommand(
      rawExecutor,
      operations,
      { kind: 'rollbackToSavepoint', id: savepointId },
      dialectId,
      tracing,
    )
  } catch {
    transactionScope.context.poisoned = true
    transactionScope.operation.discard()
    throw callbackError
  }

  try {
    await runOperationCommand(
      rawExecutor,
      operations,
      { kind: 'releaseSavepoint', id: savepointId },
      dialectId,
      tracing,
    )
  } catch {
    transactionScope.context.poisoned = true
    transactionScope.operation.discard()
    throw callbackError
  }

  throw callbackError
}

/**
 * Queues a savepoint lifecycle command on its owning transaction scope.
 *
 * @param transactionScope - Owning transaction queue and nested-scope lifecycle state.
 * @param operations - Session lifecycle operations used for transaction and savepoint
 *   boundaries.
 * @param kind - Native relation or query kind used to select fixture evidence.
 * @param savepointId - Savepoint sequence number used to identify nested transaction
 *   commands.
 */
async function executeSavepoint(
  transactionScope: TransactionScope,
  dialectId: string,
  operations: DialectOperations,
  kind: 'createSavepoint' | 'releaseSavepoint',
  savepointId: number,
  tracing?: QueryTracing,
): Promise<void> {
  const rawExecutor = transactionScope.operation.executor
  try {
    await runOperationCommand(
      rawExecutor,
      operations,
      { kind, id: savepointId },
      dialectId,
      tracing,
    )
  } catch (error) {
    transactionScope.context.poisoned = true
    transactionScope.operation.discard()
    throw error
  }
}

/**
 * Routes query and statement execution through exclusive operation sessions.
 *
 * @param coordinator - Coordinator that serializes root operations and session release.
 * @param ensureOpen - Guard that rejects work after root client shutdown.
 *
 * @returns An executor routing SQL through exclusive root operation sessions.
 */
function createRootExecutor(
  coordinator: OperationCoordinator,
  ensureOpen: () => void,
  dialectId: string,
  operations: DialectOperations,
): Executor {
  return {
    openStreamCursor(query, signal, tracing) {
      ensureOpen()

      if (!operations.cursor)
        throw new QueryError({
          message: 'This dialect does not support PostgreSQL streams',
        })

      return new RootStreamCursor(
        coordinator,
        dialectId,
        operations,
        signal,
        tracing,
      ).open(query)
    },
    /**
     * Executes a row-returning query through the operation coordinator.
     *
     * @param compiled - Compiled SQL, bound parameters, and optional session
     *   preconditions.
     */
    execute(compiled, options) {
      ensureOpen()
      return coordinator.run(({ executor, identity }) => {
        compiled.assertSession?.(identity)
        return executor.execute(compiled, options)
      }, options?.tracing)
    },
    /**
     * Runs a statement through the operation coordinator.
     *
     * @param compiled - Compiled SQL, bound parameters, and optional session
     *   preconditions.
     */
    run(compiled, options) {
      ensureOpen()
      return coordinator.run(({ executor, identity }) => {
        compiled.assertSession?.(identity)
        return executor.run(compiled, options)
      }, options?.tracing)
    },
  }
}

/**
 * Runs migration work on the active transaction or a new operation session.
 *
 * @param coordinator - Coordinator that serializes root operations and session release.
 * @param clientExecutor - Executor bound to the current database client or transaction
 *   scope.
 * @param ensureClientOpen - Guard that rejects closed or expired client scopes.
 * @param ensureOpen - Guard that rejects work after root client shutdown.
 * @param transactionScope - Owning transaction queue and nested-scope lifecycle state.
 *
 * @returns The callback value after the operation and required cleanup complete.
 */
function createMigrationRunner(
  coordinator: OperationCoordinator,
  clientExecutor: Executor,
  ensureClientOpen: () => void,
  ensureOpen: () => void,
  transactionScope: TransactionScope | undefined,
  tracing?: QueryTracing,
): Parameters<typeof createMigrateBuilder>[0]['runOperation'] {
  return async (operation) => {
    if (transactionScope) {
      ensureClientOpen()
      return operation(
        clientExecutor,
        transactionScope.operation.identity.database,
        transactionScope.operation.discard,
        transactionScope.operation.cancel,
        transactionScope.operation.identity.namespaceContext,
      )
    }

    ensureOpen()
    return coordinator.run(
      ({ executor, identity, discard, cancel }) =>
        operation(
          executor,
          identity.database,
          discard,
          cancel,
          identity.namespaceContext,
        ),
      tracing,
    )
  }
}

/**
 * Describes work attempted from the wrong nested transaction scope.
 *
 * @param scope - Requested catalog or coordination scope for this scenario.
 *
 * @returns An error describing access outside the owning transaction scope.
 */
function transactionScopeOwnershipError(scope: TransactionScope): QueryError | undefined {
  let frame = getActiveTransactionScope().getStore()
  while (frame) {
    if (
      frame.scope.active &&
      frame.scope !== scope &&
      isDescendantScope(frame.scope, scope)
    ) {
      return new QueryError({
        message:
          'Cannot use an ancestor transaction client inside a nested transaction callback; use the nested callback client instead',
      })
    }

    frame = frame.parent
  }

  return undefined
}

/**
 * Binds desired-state migration to the current client and transaction scope.
 *
 * @param context - Client dependencies, scoped executor, and lifecycle guard.
 * @param transactionScope - Active transaction scope, when present.
 *
 * @returns Migration methods using this scope's executor and lifecycle guards.
 */
function createScopedMigrationMethods<TSchemas extends readonly TableHandle[]>(
  context: DatabaseClientContext<TSchemas> & {
    executor: Executor
    ensureClientOpen: () => void
  },
  transactionScope: TransactionScope | undefined,
): Pick<Db<TSchemas>, 'migrate' | 'runMigrations'> {
  /** Creates a migration builder with this client's scope and lifecycle guards. */
  const migrate = () =>
    createClientMigration(
      context.config,
      context.dialect,
      context.coordinator,
      context.executor,
      context.ensureClientOpen,
      context.ensureOpen,
      transactionScope,
      context.tracing,
      context.columnNames,
    )

  return { migrate, runMigrations: (options) => migrate().execute(options) }
}

type ScopeCursor = { finish(success: boolean): Promise<void> }

/** Native failures with open cursors require rollback instead of CLOSE. */
async function runCursorScopeSql<T>(
  scope: TransactionScope,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (scope.cursors.size && isErrorTag(error, 'DriverError'))
      scope.sqlFailure ??= { cause: error }

    throw error
  }
}

/** Combines callback and owned cleanup failures once, before commit or savepoint release. */
async function finishTransactionScope<T>(
  scope: TransactionScope,
  callback: Attempt<T>,
): Promise<T> {
  await drainTransactionScope(scope)
  scope.active = false
  let outcome = callback

  if (outcome.ok && scope.sqlFailure)
    outcome = { ok: false, error: scope.sqlFailure.cause }

  for (const cursor of scope.cursors) {
    const cleanup = await attempt(() =>
      cursor.finish(outcome.ok && !scope.context.poisoned),
    )

    if (!cleanup.ok && !scope.cursorCleanupFailures.includes(cleanup.error))
      scope.cursorCleanupFailures.push(cleanup.error)
  }

  for (const failure of scope.cursorCleanupFailures) {
    outcome = {
      ok: false,
      error: outcome.ok ? failure : withCursorCleanupFailure(outcome.error, failure),
    }
  }

  if (!outcome.ok) throw outcome.error
  if (scope.context.poisoned) throw transactionPoisonedError()

  return outcome.value
}

/** Owns one server cursor; only physical calls occupy a transaction queue slot. */
class TransactionCursor implements StreamCursor<unknown>, ScopeCursor {
  private closed = false
  private exhausted = false
  private physicalOpen = false
  private activeCall = false
  private cancellation: Promise<void> | undefined
  private cancellationFailure: { cause: unknown } | undefined
  private closePromise: Promise<void> | undefined

  constructor(
    private readonly scope: TransactionScope,
    private readonly executor: Executor,
    private readonly commands: NonNullable<DialectOperations['cursor']>,
    private readonly name: string,
    private readonly signal?: AbortSignal,
  ) {}

  assertActive(): void {
    this.signal?.throwIfAborted()
    const ownership = transactionScopeOwnershipError(this.scope)

    if (ownership) throw ownership

    if (this.closed || !this.scope.active)
      throw new QueryError({ message: 'Cursor is closed' })

    if (this.scope.context.poisoned) throw transactionPoisonedError()
  }

  private readonly abort = () => {
    if (!this.activeCall) return

    this.scope.context.poisoned = true
    this.scope.operation.discard()
    this.cancellation = this.scope.operation.cancel().catch((cause: unknown) => {
      this.cancellationFailure = { cause }
      this.scope.operation.discard()
    })
  }

  private async physical<T>(call: () => Promise<T>): Promise<T> {
    this.signal?.throwIfAborted()
    this.activeCall = true

    try {
      const value = await call()
      this.signal?.throwIfAborted()
      return value
    } catch (error) {
      this.signal?.throwIfAborted()
      throw error
    } finally {
      this.activeCall = false
      await this.finishCancellation()
    }
  }

  private async finishCancellation(): Promise<void> {
    await this.cancellation

    if (this.cancellationFailure)
      throw withOperationCleanupFailure(
        this.signal?.reason,
        this.cancellationFailure.cause,
      )
  }

  async open(query: DialectCompiledQuery): Promise<this> {
    this.signal?.addEventListener('abort', this.abort, { once: true })

    try {
      await scheduleTransactionScope(this.scope, () =>
        this.physical(async () => {
          query.assertSession?.(this.scope.operation.identity)

          await runCursorScopeSql(this.scope, () =>
            this.executor.run(this.commands.declare(this.name, query)),
          )

          this.physicalOpen = true
          this.scope.cursors.add(this)
        }),
      )

      return this
    } catch (error) {
      this.signal?.removeEventListener('abort', this.abort)

      if (isErrorTag(error, 'DriverError')) this.scope.sqlFailure ??= { cause: error }

      throw error
    }
  }

  private async closePhysical(): Promise<void> {
    if (!this.physicalOpen) return

    this.physicalOpen = false

    if (this.scope.sqlFailure) return

    try {
      await this.executor.run(this.commands.close(this.name))
    } catch (error) {
      this.scope.cursorCleanupFailures.push(error)
      this.scope.context.poisoned = true
      this.scope.operation.discard()
      throw error
    }
  }

  async finish(success: boolean): Promise<void> {
    this.closed = true
    this.signal?.removeEventListener('abort', this.abort)
    this.scope.cursors.delete(this)

    if (success) await this.closePhysical()
  }

  fetch(count: number): Promise<unknown[]> {
    try {
      assertFetchCount(count)
      this.signal?.throwIfAborted()
    } catch (error) {
      return Promise.reject(error)
    }

    if (this.closed)
      return Promise.reject(new QueryError({ message: 'Cursor is closed' }))

    return scheduleTransactionScope(this.scope, () => this.fetchRows(count))
  }

  private async fetchRows(count: number): Promise<unknown[]> {
    this.signal?.throwIfAborted()

    if (this.exhausted) return []

    const rows = await this.physical(() =>
      runCursorScopeSql(this.scope, () =>
        this.executor.execute(this.commands.fetch(this.name, count)),
      ),
    )

    if (rows.length < count) {
      this.exhausted = true
      await this.closePhysical()
      this.signal?.removeEventListener('abort', this.abort)
    }

    return rows
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    if (this.closed) return Promise.resolve()

    const ownership = transactionScopeOwnershipError(this.scope)

    if (ownership) return Promise.reject(ownership)

    this.closed = true

    if (this.scope.context.poisoned)
      return (this.closePromise = this.scope.queue.then(() => this.finish(false)))

    let started = false
    this.closePromise = scheduleTransactionScope(this.scope, () => {
      started = true
      return this.finish(!this.scope.context.poisoned)
    }).catch(async (error: unknown) => {
      if (started || !this.scope.context.poisoned) throw error

      await this.finish(false)
    })
    return this.closePromise
  }
}

/** Owns a root stream independently of the consumer's suspended iterator. */
class RootStreamCursor implements StreamCursor<unknown> {
  private cursor: StreamCursor<unknown> | undefined
  private stopped: Attempt<void> | undefined
  private running!: Promise<void>
  private resolveReady!: (cursor: StreamCursor<unknown>) => void
  private rejectReady!: (error: unknown) => void
  private readonly ready = new Promise<StreamCursor<unknown>>((resolve, reject) => {
    this.resolveReady = resolve
    this.rejectReady = reject
  })
  private resolveEnd!: (outcome: Attempt<void>) => void
  private readonly end = new Promise<Attempt<void>>((resolve) => {
    this.resolveEnd = resolve
  })
  private readonly shutdownError = new QueryError({
    message: 'Stream was stopped because the database closed',
  })

  constructor(
    private readonly coordinator: OperationCoordinator,
    private readonly dialectId: string,
    private readonly operations: DialectOperations,
    private readonly signal?: AbortSignal,
    private readonly tracing?: QueryTracing,
  ) {}

  private readonly abort = () => this.stop({ ok: false, error: this.signal?.reason })

  open(query: DialectCompiledQuery): Promise<StreamCursor<unknown>> {
    this.signal?.throwIfAborted()
    this.signal?.addEventListener('abort', this.abort, { once: true })
    this.running = this.coordinator.runStream(
      (operation) => this.run(operation, query),
      async () => {
        this.stop({ ok: false, error: this.shutdownError })
        await this.running
      },
      this.tracing,
    )
    void this.running
      .then(
        () =>
          this.rejectReady(
            this.stopped && !this.stopped.ok
              ? this.stopped.error
              : new QueryError({ message: 'Stream is closed' }),
          ),
        this.rejectReady,
      )
      .finally(() => this.signal?.removeEventListener('abort', this.abort))
    return this.ready
  }

  private stop(outcome: Attempt<void>): void {
    if (this.stopped) return

    this.stopped = outcome
    this.resolveEnd(outcome)
  }

  private async run(
    operation: OperationContext,
    query: DialectCompiledQuery,
  ): Promise<void> {
    if (this.stopped) {
      if (!this.stopped.ok && this.stopped.error !== this.shutdownError)
        throw this.stopped.error

      return
    }

    const begun = await attempt(() =>
      this.command(operation, { kind: 'begin', readOnly: true }),
    )

    if (!begun.ok) {
      operation.discard()
      throw begun.error
    }

    const scope = createRootTransactionScope(operation)
    const opened = await attempt(() =>
      openTransactionCursor(
        scope,
        operation.executor,
        this.operations,
        query,
        this.signal,
      ),
    )

    if (opened.ok) {
      this.cursor = opened.value
      this.resolveReady(this)
    }

    const outcome = opened.ok ? await this.end : opened
    const finalized = await attempt(() => finishTransactionScope(scope, outcome))
    await this.finishTransaction(operation, finalized)
  }

  private command(operation: OperationContext, command: OperationCommand): Promise<void> {
    return runOperationCommand(
      operation.executor,
      this.operations,
      command,
      this.dialectId,
      this.tracing,
    )
  }

  private async finishTransaction(
    operation: OperationContext,
    outcome: Attempt<void>,
  ): Promise<void> {
    if (outcome.ok) {
      const commit = await attempt(() => this.command(operation, { kind: 'commit' }))

      if (commit.ok) return

      outcome = commit
    }

    const rollback = await attempt(() => this.command(operation, { kind: 'rollback' }))
    let error = outcome.error

    if (!rollback.ok) {
      operation.discard()
      error = withCursorCleanupFailure(error, rollback.error)
    }

    if (error !== this.shutdownError) throw error
  }

  assertActive(): void {
    if (this.stopped)
      throw this.stopped.ok
        ? new QueryError({ message: 'Stream is closed' })
        : this.stopped.error

    this.cursor!.assertActive()
  }

  async fetch(count: number): Promise<unknown[]> {
    try {
      return await this.cursor!.fetch(count)
    } catch (error) {
      this.stop({ ok: false, error })
      const finalized = await attempt(() => this.running)
      throw finalized.ok ? error : withCursorCleanupFailure(error, finalized.error)
    }
  }

  async close(failure?: { cause: unknown }): Promise<void> {
    if (!this.stopped) {
      const cleanup = await attempt(() => this.cursor!.close())
      const outcome: Attempt<void> = cleanup.ok
        ? failure
          ? { ok: false, error: failure.cause }
          : { ok: true, value: undefined }
        : {
            ok: false,
            error: failure
              ? withCursorCleanupFailure(failure.cause, cleanup.error)
              : cleanup.error,
          }

      this.stop(outcome)
    }

    return this.running
  }
}

async function openTransactionCursor(
  scope: TransactionScope,
  executor: Executor,
  operations: DialectOperations,
  query: DialectCompiledQuery,
  signal?: AbortSignal,
): Promise<StreamCursor<unknown>> {
  if (!operations.cursor)
    throw new QueryError({ message: 'This dialect does not support PostgreSQL cursors' })

  const name = `stratom_cursor_${scope.context.nextCursorId++}`
  return new TransactionCursor(scope, executor, operations.cursor, name, signal).open(
    query,
  )
}

export type { ValueMapConfig } from '@/query'

export type { TableHandle } from '@/types'

export { QUERY_CHANNEL } from '@/query/observation'

export type { QueryEvent, TracingOptions, QuerySource } from '@/query/observation'

export type { TransactionOptions, CreateDatabaseConfig, Db }

export { createDatabase, withTracing }

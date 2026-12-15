import type { Connector } from 'db0'

import type { MigrateBuilder, MigrationExecuteOptions } from '@/ddl'
import type { NamespaceIdentifierInput } from '@/migrations/canonicalRelationIdentity'
import type { MigrationOwnershipDeclaration } from '@/migrations/migrationOwnership'
import type { ColumnNamingFunction } from '@/naming'
import type { OperationSessionProvider } from '@/operations/operationSession'
import type {
  DeleteBuilder,
  InsertValuesBuilder,
  QueryBuilder,
  UpdateSetBuilder,
  ValueMapConfig,
} from '@/query'
import type { CompiledQuery as ExecutableQuery } from '@/query/compiled'
import type { CteMethods } from '@/query/cte'
import type { SqlTag } from '@/sql'
import type { TableHandle } from '@/types'
import type { CteHandle } from '@/types/cte'
import type { ReadSource } from '@/types/tableHandle'
import type { InferSelect } from '@/types/views'

/** Options established before a root transaction runs its first query. */
type TransactionOptions =
  | Readonly<{ isolationLevel: 'serializable'; behavior?: never }>
  | Readonly<{ behavior: 'immediate'; isolationLevel?: never }>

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

export type { TransactionOptions, CreateDatabaseConfig, Db }

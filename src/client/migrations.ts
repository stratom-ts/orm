import type { MigrateBuilder } from '@/ddl'
import { bindDesiredSchema } from '@/ddl/desiredSchema'
import { createMigrateBuilder } from '@/ddl/migrate'
import type { Dialect } from '@/dialects'
import type { OperationCoordinator } from '@/operations'
import type { Executor, QueryTracing, ValueMapConfig } from '@/query'
import type { ResolvedColumnNames } from '@/schemas/physicalColumn'
import type { AnyTable } from '@/types/tableHandle'
import { MigrationError } from '@/utils'

import type { TransactionScope } from './transactionScope'
import type { CreateDatabaseConfig, Db } from './types'

type MigrationContext = {
  config: CreateDatabaseConfig<readonly AnyTable[]>
  dialect: Dialect
  columnNames: ResolvedColumnNames
  coordinator: OperationCoordinator
  executor: Executor
  ensureClientOpen: () => void
  ensureOpen: () => void
  tracing?: QueryTracing
}

/** Binds the client's explicit result contract without changing shared dialect policies. */
function clientMigrationAdapter(
  dialect: Dialect,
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

/** Runs migration work on the active transaction or a new operation session. */
function createMigrationRunner(
  context: MigrationContext,
  transactionScope: TransactionScope | undefined,
): Parameters<typeof createMigrateBuilder>[0]['runOperation'] {
  const {
    coordinator,
    executor: clientExecutor,
    ensureClientOpen,
    ensureOpen,
    tracing,
  } = context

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
 * Creates a desired-state migration builder for the registered tables.
 *
 * @example
 *   const plan = await db.migrate().plan()
 *   const preview = await db.migrate().dryRun()
 */
function createClientMigration(
  context: MigrationContext,
  transactionScope: TransactionScope | undefined,
): MigrateBuilder {
  const { config, dialect, columnNames } = context
  context.ensureClientOpen()

  return createMigrateBuilder({
    schemas: config.schemas,
    ...(config.migrationHistory === true
      ? { historyDialect: dialect, inTransaction: !!transactionScope }
      : {}),
    migration: clientMigrationAdapter(dialect, config.map, columnNames),
    runOperation: createMigrationRunner(context, transactionScope),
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

function createScopedMigrationMethods(
  context: MigrationContext,
  transactionScope: TransactionScope | undefined,
): Pick<Db, 'migrate' | 'runMigrations'> {
  const migrate = () => createClientMigration(context, transactionScope)

  return { migrate, runMigrations: (options) => migrate().execute(options) }
}

export { createScopedMigrationMethods }

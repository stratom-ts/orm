import type { CreateDatabaseConfig, Db } from '@/client'
import { createDatabase } from '@/client'
import type { MigrationExecuteOptions } from '@/ddl'
import { withOperationCleanupFailure } from '@/operations/cleanup'
import type { TableHandle } from '@/types'
import { attempt } from '@/utils/error'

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
export async function createMigratedDatabase<
  const TSchemas extends readonly TableHandle[] = readonly TableHandle[],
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

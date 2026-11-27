import nodeSqliteConnector from 'db0/connectors/node-sqlite'
import postgresql from 'db0/connectors/postgresql'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { nullable, string } from 'valibot'

import type { CatalogExecutor } from '@/dialects/catalog'
import type { Dialect } from '@/dialects/types'
import type { Db, TableHandle } from '@/index'
import {
  createDatabase,
  defineTable,
  postgresDialect,
  reference,
  sqliteDialect,
} from '@/index'
import type { NamespaceIdentifierInput } from '@/migrations/canonicalRelationIdentity'

type MigrationFixture = {
  db: Db
  executor: CatalogExecutor
  dialect: Dialect
  registrationDefault?: readonly NamespaceIdentifierInput[]
  close: () => Promise<void>
}

const cleanup: (() => Promise<void>)[] = []

/** Defers asynchronous cleanup because Tinybench 2 does not await its teardown hook. */
export function queueCleanup(close: () => Promise<void>): void {
  cleanup.push(close)
}

/** Releases the prior cycle before another starts, including after the final benchmark. */
export async function drainCleanup(): Promise<void> {
  for (const close of cleanup.splice(0)) await close()
}

/** Eight columns, two indexes, and a foreign key per non-root table. */
export function schemaGraph(count: number) {
  const root = defineTable('bench_0', { id: string() }, { primaryKey: 'id' })
  return [
    root,
    ...Array.from({ length: count - 1 }, (_, index) =>
      defineTable(
        `bench_${index + 1}`,
        {
          id: string(),
          parent: reference(root, 'id'),
          a: string(),
          b: string(),
          c: nullable(string()),
          d: nullable(string()),
          e: nullable(string()),
          f: nullable(string()),
        },
        { primaryKey: 'id', indexes: [{ columns: ['a'] }, { columns: ['b', 'c'] }] },
      ),
    ),
  ]
}

/** Opens a real in-memory connection, excluding disk durability from these measurements. */
export async function sqliteFixture(
  schemas: readonly TableHandle[],
): Promise<MigrationFixture> {
  const connector = nodeSqliteConnector({ name: ':memory:' })
  const db = createDatabase({ connector, schemas })
  const native = await connector.getInstance()
  return {
    db,
    dialect: sqliteDialect,
    executor: {
      async execute({ sql, params }) {
        const bindings = params.map((param) => {
          assert.equal(typeof param, 'string')
          return String(param)
        })

        return native.prepare(sql).all(...bindings)
      },
    },
    close: () => db.close(),
  }
}

/** Owns a unique PostgreSQL schema and removes only that schema on cleanup. */
export async function postgresFixture(
  schemas: readonly TableHandle[],
): Promise<MigrationFixture> {
  assert.ok(process.env.POSTGRESQL_URL, 'POSTGRESQL_URL is required')
  const schema = `stratom_bench_${randomUUID().replaceAll('-', '')}`
  const admin = new Client({
    connectionString: process.env.POSTGRESQL_URL,
    connectionTimeoutMillis: 5_000,
  })

  await admin.connect()
  const connector = postgresql({ url: process.env.POSTGRESQL_URL })
  const registrationDefault = [{ role: 'schema' as const, spelling: schema }]
  const db = createDatabase({ connector, schemas, defaultNamespace: registrationDefault })
  try {
    await admin.query(`create schema "${schema}"`)
    await admin.query(`set search_path to "${schema}"`)
  } catch (cause) {
    await db.close()
    await admin.end()
    throw cause
  }

  return {
    db,
    registrationDefault,
    dialect: postgresDialect,
    executor: {
      async execute({ sql, params }) {
        return (await admin.query<Record<string, unknown>>(sql, [...params])).rows
      },
    },
    async close() {
      try {
        await db.close()
      } finally {
        try {
          await admin.query(`drop schema "${schema}" cascade`)
        } finally {
          await admin.end()
        }
      }
    },
  }
}

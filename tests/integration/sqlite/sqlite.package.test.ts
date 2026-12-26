import { spawnSync } from 'node:child_process'
import { copyFile, rm, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { integer, nullable, number, pipe, string } from 'valibot'
import { expect, it, onTestFinished } from 'vitest'

import type { createDatabase, defineTable, generateMigrationReview } from '@/index'
import type { snakeCase } from '@/naming'

import { assertGuardedReview } from '../support/migrationReviewContract'

import { withSqliteDatabase } from './sqliteIntegration'

it('should infer selected rows across the built schema, naming and main entries', async () => {
  // Keep the consumer out of source checks until the integration build exists.
  const fixture = new URL('./packageConsumer.ts.fixture', import.meta.url)
  const consumer = new URL('../../../dist/packageConsumer.ts', import.meta.url)
  await copyFile(fixture, consumer)
  onTestFinished(() => unlink(consumer))
  const declaration = new URL('./packageConsumer.d.ts', consumer)
  onTestFinished(() => rm(declaration, { force: true }))

  // Compile separately from the repository tsconfig so only package exports resolve.
  const tsc = new URL('./bin/tsc', import.meta.resolve('typescript/package.json'))
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(tsc),
      '--ignoreConfig',
      '--strict',
      // Exported handles and aliases must not expose private symbols.
      '--declaration',
      '--emitDeclarationOnly',
      '--rootDir',
      '.',
      // db0 also declares optional drivers that the SQLite profile doesn't install.
      '--skipLibCheck',
      '--module',
      'NodeNext',
      '--types',
      'node',
      fileURLToPath(consumer),
    ],
    { encoding: 'utf8' },
  )

  if (result.error) throw result.error

  expect(result.status, result.stdout + result.stderr).toBe(0)
})

it('should create a table and round-trip a row through the built package', async () => {
  // A variable specifier keeps typecheck independent of a prior build.
  const packageName = '@stratom/orm'
  const schemaSubpath = '@stratom/orm/schema'
  const library = (await import(packageName)) as { createDatabase: typeof createDatabase }
  const schema = (await import(schemaSubpath)) as { defineTable: typeof defineTable }

  const Records = schema.defineTable(
    'package_records',
    { id: pipe(number(), integer()), label: string() },
    { primaryKey: 'id' },
  )

  await withSqliteDatabase(
    [Records],
    async ({ db }) => {
      await db.migrate().execute()
      await db.insert(Records).values({ id: 1, label: 'package value' }).execute()

      expect(await db.from(Records).where({ id: 1 }).execute()).toEqual([
        { id: 1, label: 'package value' },
      ])
    },
    { library },
  )
})

it('should keep SQLite data guards after reviewing a removal through the built package', async () => {
  const packageName = '@stratom/orm'
  const library = (await import(packageName)) as {
    createDatabase: typeof createDatabase
    defineTable: typeof defineTable
    generateMigrationReview: typeof generateMigrationReview
  }

  const id = pipe(number(), integer())
  const Before = library.defineTable(
    'records',
    { id, removed: nullable(string()) },
    { primaryKey: 'id' },
  )

  const After = library.defineTable('records', { id }, { primaryKey: 'id' })
  const migrationOwnership = [{ kind: 'completeNamespace' }] as const

  await withSqliteDatabase(
    [After],
    async ({ db, native }) => {
      native.exec(`create table records (id INTEGER primary key, removed TEXT);
                   insert into records values (1, 'retained')`)

      await assertGuardedReview(
        library.generateMigrationReview,
        Before,
        {
          dialect: 'sqlite',
          schemas: [After],
          namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
          migrationOwnership,
        },
        db.migrate(),
      )

      expect(native.prepare('select removed from records').get()).toEqual({
        removed: 'retained',
      })
    },
    { library, migrationOwnership },
  )
})

it('should expose snakeCase only through the naming subpath and use it from the built package', async () => {
  const packageName = '@stratom/orm'
  const namingSubpath = '@stratom/orm/naming'
  const library = (await import(packageName)) as {
    createDatabase: typeof createDatabase
    defineTable: typeof defineTable
  }

  const naming = (await import(namingSubpath)) as { snakeCase: typeof snakeCase }

  expect(library).not.toHaveProperty('snakeCase')

  expect(naming.snakeCase({ column: 'homeAddress2', table: 'users' })).toBe(
    'home_address_2',
  )

  const Records = library.defineTable(
    'package_naming',
    { userId: number(), fullName: string() },
    { primaryKey: 'userId' },
  )

  await withSqliteDatabase(
    [Records],
    async ({ db, native }) => {
      await db.migrate().execute()
      await db.insert(Records).values({ userId: 1, fullName: 'Ada' }).execute()

      expect(await db.from(Records).where('fullName', 'eq', 'Ada').execute()).toEqual([
        { userId: 1, fullName: 'Ada' },
      ])

      expect(
        native.prepare('select user_id, full_name from package_naming').all(),
      ).toEqual([{ user_id: 1, full_name: 'Ada' }])
    },
    { library, naming: { columns: naming.snakeCase } },
  )
})

import nodeSqliteConnector from 'db0/connectors/node-sqlite'
import { string } from 'valibot'
import { afterEach, expect, it } from 'vitest'

import { sqliteHistoryTableName as name } from '@/dialects/sqlite/migration/history'
import type { TableHandle } from '@/index'
import { createDatabase, defineTable } from '@/index'

import { createSqliteFileScope } from './sqliteNativeLifetime'

const files = createSqliteFileScope()
afterEach(files.cleanup)

function client(
  path: string,
  migrationHistory: boolean,
  schemas: readonly TableHandle[] = [],
) {
  const connector = nodeSqliteConnector({ path })
  const db = createDatabase({
    connector,
    schemas,
    migrationHistory,
    migrationOwnership: [{ kind: 'completeNamespace' }],
  })

  return { db, connector }
}

it('should protect verified STRICT storage under sync after opting out', async () => {
  const path = files.filePath()
  const enabled = client(path, true)
  try {
    await enabled.db.migrate().policy('sync').execute()
    expect(await enabled.db.migrate().plan()).toEqual({ steps: [] })
    expect(await enabled.db.migrate().dryRun()).toMatchObject({ actions: [] })
  } finally {
    await enabled.db.close()
  }

  const { db, connector } = client(path, false)
  try {
    const native = await connector.getInstance()
    native.exec('create table obsolete(id integer primary key)')

    expect(await db.migrate().plan()).toMatchObject({
      steps: [
        {
          kind: 'drop_table',
          target: { relation: { relation: { spelling: 'obsolete' } } },
        },
      ],
    })

    await db.migrate().policy('sync').execute()

    expect(native.prepare(`select count(*) as count from main."${name}"`).get()).toEqual({
      count: 1,
    })

    expect(await db.migrate().plan()).toEqual({ steps: [] })
    native.exec(`alter table main."${name}" add column unexpected text`)
    await expect(db.migrate().policy('sync').execute()).rejects.toThrow(/history storage/)

    expect(native.prepare(`select count(*) as count from main."${name}"`).get()).toEqual({
      count: 1,
    })
  } finally {
    await db.close()
  }
})

it('should retain explicit application registrations and reject ambiguous implicit drops', async () => {
  const path = files.filePath()
  const table = defineTable(name.toUpperCase(), { id: string() }, { primaryKey: 'id' })
  const ordinary = client(path, false, [table])
  try {
    await ordinary.db.runMigrations()
    expect(await ordinary.db.migrate().plan()).toEqual({ steps: [] })
  } finally {
    await ordinary.db.close()
  }

  for (const enabled of [false, true]) {
    const { db, connector } = client(path, enabled)
    try {
      await expect(db.migrate().policy('sync').execute()).rejects.toThrow(
        /history storage/,
      )

      const native = await connector.getInstance()
      expect(native.prepare(`select * from "${name}"`).all()).toEqual([])
    } finally {
      await db.close()
    }
  }
})

it('should reject an explicit history target before bootstrap and after opting out', async () => {
  const path = files.filePath()
  const claimed = defineTable(name.toUpperCase(), { id: string() }, { primaryKey: 'id' })
  const enabled = client(path, true, [claimed])
  try {
    await expect(enabled.db.runMigrations()).rejects.toThrow(/history storage/)
    const native = await enabled.connector.getInstance()
    expect(native.prepare('select * from main.sqlite_schema').all()).toEqual([])
  } finally {
    await enabled.db.close()
  }

  const owner = client(path, true)
  try {
    await owner.db.runMigrations()
  } finally {
    await owner.db.close()
  }

  const disabled = client(path, false, [claimed])
  try {
    await expect(disabled.db.migrate().plan()).rejects.toThrow(/history storage/)
  } finally {
    await disabled.db.close()
  }
})

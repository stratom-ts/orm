import postgresql from 'db0/connectors/postgresql'
import { string } from 'valibot'
import { expect, it } from 'vitest'

import type { TableHandle } from '@/index'
import { createDatabase, defineTable } from '@/index'

import { useHistoryDatabase } from './postgresHistoryDatabase'

const fixture = useHistoryDatabase()
const namespace = [{ role: 'schema', spelling: '_stratom_history' }] as const
const claimed = defineTable('runs', { id: string() }, { primaryKey: 'id', namespace })

function client(migrationHistory: boolean, schemas: readonly TableHandle[] = []) {
  return createDatabase({
    connector: postgresql({ url: fixture.url() }),
    schemas,
    migrationHistory,
    migrationOwnership: [{ kind: 'completeNamespace', namespace }],
  })
}

it('should preserve verified storage under sync and still reconcile unrelated tables', async () => {
  const enabled = client(true)
  try {
    expect(await enabled.migrate().plan()).toEqual({ steps: [] })
    await enabled.migrate().policy('sync').execute()
    expect(await enabled.migrate().dryRun()).toMatchObject({ actions: [] })
  } finally {
    await enabled.close()
  }

  const db = client(false)
  const admin = fixture.first()
  try {
    await admin.query('create table _stratom_history.obsolete (id integer primary key)')

    expect(await db.migrate().plan()).toMatchObject({
      steps: [
        {
          kind: 'drop_table',
          target: { relation: { relation: { spelling: 'obsolete' } } },
        },
      ],
    })

    await db.migrate().policy('sync').execute()

    expect((await admin.query('select * from _stratom_history.runs')).rows).toHaveLength(
      1,
    )

    expect(await db.migrate().plan()).toEqual({ steps: [] })
    await admin.query('alter table _stratom_history.runs add column unexpected text')
    await expect(db.migrate().policy('sync').execute()).rejects.toThrow(/history storage/)

    expect((await admin.query('select * from _stratom_history.runs')).rows).toHaveLength(
      1,
    )
  } finally {
    await db.close()
  }
})

it('should preserve explicit user tables and reject ambiguous implicit drops', async () => {
  const ordinary = client(false, [claimed])
  try {
    await ordinary.runMigrations()
    expect(await ordinary.migrate().plan()).toEqual({ steps: [] })
  } finally {
    await ordinary.close()
  }

  for (const enabled of [false, true]) {
    const db = client(enabled)
    try {
      await expect(db.migrate().policy('sync').execute()).rejects.toThrow(
        /history storage/,
      )

      expect(
        (await fixture.first().query('select id from _stratom_history.runs')).rows,
      ).toEqual([])
    } finally {
      await db.close()
    }
  }
})

it('should reject a conflicting declaration before bootstrap and after opting out', async () => {
  const enabled = client(true, [claimed])
  try {
    await expect(enabled.runMigrations()).rejects.toThrow(/history storage/)
    const result = await fixture
      .first()
      .query("select to_regnamespace('_stratom_history') as found")

    expect(result.rows).toEqual([{ found: null }])
  } finally {
    await enabled.close()
  }

  const owner = client(true)
  try {
    await owner.runMigrations()
  } finally {
    await owner.close()
  }

  const disabled = client(false, [claimed])
  try {
    await expect(disabled.migrate().plan()).rejects.toThrow(/history storage/)
  } finally {
    await disabled.close()
  }
})

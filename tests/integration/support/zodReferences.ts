import { expect, expectTypeOf } from 'vitest'
import { z } from 'zod'

import type { Db } from '@/index'
import { QueryError, ValidationError, alias } from '@/index'
import type { ReferenceTarget } from '@/zod'
import { column, defineTable, reference } from '@/zod'

import type { DialectIntegrationAdapter } from './dialectIntegrationContract'

const key = { id: z.string() }
type Target = ReferenceTarget<typeof key>

const tables = {
  People: defineTable(
    'zod_people',
    {
      id: column(z.string(), {
        name: 'person_key',
        physicalType: { postgresql: 'varchar(30)', sqlite: 'VARCHAR(30)' },
      }),
      name: z.string(),
      team: reference(z.string(), (): Target => tables.Teams, 'id', {
        onDelete: 'set null',
      }).nullable(),
    },
    { primaryKey: 'id' },
  ),
  Teams: defineTable(
    'zod_teams',
    {
      ...key,
      owner: column(
        reference(z.string().min(3), (): Target => tables.People, 'id', {
          onUpdate: 'cascade',
        }),
        {
          name: 'owner_key',
          databaseDefault: { kind: 'literal', value: 'ada' },
        },
      ),
    },
    { primaryKey: 'id' },
  ),
}

const { People, Teams } = tables

const codeMapping = { mapParam: String, mapResult: Number }

const Notes = defineTable(
  'zod_notes',
  {
    ...key,
    author: column(reference(People, 'id', { onUpdate: 'cascade' }).nullable(), {
      name: 'author_key',
    }),
    code: column(z.string().transform(Number).nullable(), {
      unique: true,
      physicalType: { postgresql: 'varchar(30)', sqlite: 'VARCHAR(30)' },
      ...codeMapping,
    }),
  },
  { primaryKey: 'id' },
)

const Labels = defineTable(
  'zod_labels',
  { ...key, note: column(reference(Notes, 'code'), codeMapping) },
  { primaryKey: 'id' },
)

const schemas = [Labels, Notes, Teams, People] as const

async function checkMappedReference(db: Db<typeof schemas>) {
  await expect(
    db.insert(Labels).values({ id: 'label', note: '42' }).returningAll().execute(),
  ).resolves.toEqual([{ id: 'label', note: 42 }])

  await expect(
    db.insert(Labels).values({ id: 'bad', note: '43' }).execute(),
  ).rejects.toMatchObject({ kind: 'foreignKeyViolation' })
}

async function checkJoins(db: Db<typeof schemas>) {
  expect(() => db.from(Teams).innerJoin(People)).toThrow(QueryError)
  const author = alias(People, 'author')
  const note = alias(Notes, 'note')
  const rows = await db
    .from(note)
    .leftJoin(author)
    .select([note.id, author.name])
    .orderBy(note.id)
    .execute()

  expectTypeOf(rows).toEqualTypeOf<{ id: string; name: string | null }[]>()

  expect(rows).toEqual([
    { id: 'a', name: 'Ada' },
    { id: 'b', name: null },
  ])
}

/** Exercise both sides of a table cycle and a separate unambiguous inferred join. */
export async function assertZodReferences(
  adapter: DialectIntegrationAdapter,
): Promise<void> {
  await adapter.withDatabase(schemas, async ({ db, nativeSql, readColumnTypes }) => {
    if (adapter.dialectId === 'sqlite') await nativeSql('pragma foreign_keys = on')

    await db.migrate().execute()
    const inherited = adapter.dialectId === 'sqlite' ? 'VARCHAR(30)' : 'character varying'

    expect(await readColumnTypes('zod_people')).toMatchObject({ person_key: inherited })
    expect(await readColumnTypes('zod_teams')).toMatchObject({ owner_key: inherited })
    expect(await readColumnTypes('zod_notes')).toMatchObject({ author_key: inherited })
    expect(await readColumnTypes('zod_labels')).toMatchObject({ note: inherited })

    await db.insert(People).values({ id: 'ada', name: 'Ada', team: null }).execute()

    expect(() => db.insert(Teams).values({ id: 'team', owner: 'a' })).toThrow(
      ValidationError,
    )

    await expect(
      db.insert(Teams).values({ id: 'bad', owner: 'missing' }).execute(),
    ).rejects.toMatchObject({ kind: 'foreignKeyViolation' })

    await expect(
      db.insert(Teams).values({ id: 'team' }).returningAll().execute(),
    ).resolves.toEqual([{ id: 'team', owner: 'ada' }])

    await db.update(People).set({ team: 'team' }).where({ id: 'ada' }).execute()

    await db
      .insert(Notes)
      .values([
        { id: 'a', author: 'ada', code: '42' },
        { id: 'b', author: null, code: '44' },
      ])
      .execute()

    await db.update(People).set({ id: 'new' }).where({ id: 'ada' }).execute()

    expect(await db.from(Teams).where({ owner: 'new' }).execute()).toEqual([
      { id: 'team', owner: 'new' },
    ])

    await checkMappedReference(db)
    await checkJoins(db)

    await db.delete(Teams).where({ id: 'team' }).execute()

    expect(await db.from(People).where({ id: 'new' }).execute()).toEqual([
      { id: 'new', name: 'Ada', team: null },
    ])

    expect(await db.migrate().plan()).toEqual({ steps: [] })
  })
}

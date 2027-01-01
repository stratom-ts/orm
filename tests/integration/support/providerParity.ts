import { expect, expectTypeOf } from 'vitest'

import type { Db } from '@/index'
import { alias } from '@/index'

import { note, parsedNote, valibotTables, zodTables } from '../../helpers/providerParity'

type Tables = typeof valibotTables | typeof zodTables

async function readNotes(db: Db<Tables>) {
  const author =
    db.schemas[0] === valibotTables[0]
      ? alias(valibotTables[0], 'author')
      : alias(zodTables[0], 'author')

  const n =
    db.schemas[1] === valibotTables[1]
      ? alias(valibotTables[1], 'n')
      : alias(zodTables[1], 'n')

  const records = db.cte(
    'records',
    db.from(n).leftJoin(author).select([n.id, author.label, n.enabled, n.code, n.score]),
  )

  const rows = await db.with(records).from(records).orderBy(records.id).execute()
  expectTypeOf(rows).toEqualTypeOf<
    { id: string; label: string | null; enabled: boolean; code: string; score: number }[]
  >()

  expect(rows).toEqual([
    { id: 'a', label: 'Ada', enabled: true, code: 'secret', score: 42 },
    { id: 'b', label: null, enabled: true, code: 'secret', score: 42 },
  ])
}

async function checkPlans(valibot: Db<Tables>, zod: Db<Tables>) {
  const plan = await valibot.migrate().plan()
  expect(await zod.migrate().plan()).toStrictEqual(plan)

  const creates = plan.steps.filter((step) => step.kind === 'create_table')
  expect(creates).toHaveLength(2)

  expect(creates.map((step) => step.target.kind)).toEqual(['relation', 'relation'])

  expect(creates.map((step) => step.target.relation.relation.spelling).sort()).toEqual([
    'notes',
    'people',
  ])

  await zod.migrate().execute()
  for (const db of [valibot, zod])
    expect(await db.migrate().plan()).toEqual({ steps: [] })
}

/** Each schema plans against the same empty catalog and reads the other client's writes. */
export async function assertProviderParity(
  valibot: Db<typeof valibotTables>,
  zod: Db<typeof zodTables>,
  checkStorage: () => Promise<void>,
): Promise<void> {
  await checkPlans(valibot, zod)

  await valibot.insert(valibotTables[0]).values({ id: 'ada', label: 'Ada' }).execute()

  for (const db of [valibot, zod]) {
    const Notes = db.schemas[1]
    const identity = db === valibot ? {} : { id: 'b', author: null, ticket: 'T2' }
    await expect(
      db
        .insert(Notes)
        .values({ ...note, ...identity })
        .returningAll()
        .execute(),
    ).resolves.toEqual([{ ...parsedNote, ...identity, enabled: true }])
  }

  await checkStorage()

  for (const db of [valibot, zod]) {
    const Notes = db.schemas[1]
    await readNotes(db)

    await expect(
      db.from(Notes).where({ code: 'secret' }).orderBy(Notes.id).execute(),
    ).resolves.toEqual([
      { ...parsedNote, enabled: true },
      { ...parsedNote, id: 'b', author: null, ticket: 'T2', enabled: true },
    ])
  }

  for (const db of [valibot, zod]) {
    const Notes = db.schemas[1]
    const id = db === valibot ? 'b' : 'a'
    await expect(
      db
        .update(Notes)
        .set({ score: '7', enabled: false })
        .where({ id })
        .returning([Notes.enabled, Notes.score])
        .execute(),
    ).resolves.toEqual([{ enabled: false, score: 7 }])

    await expect(
      db.delete(Notes).where({ id }).returning([Notes.code, Notes.at]).execute(),
    ).resolves.toEqual([{ code: 'secret', at: note.at }])
  }
}

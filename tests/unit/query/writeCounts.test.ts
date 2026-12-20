import { number, string } from 'valibot'
import { expect, expectTypeOf, it } from 'vitest'

import type { WriteResult } from '@/index'
import { InvariantError, createDatabase, defineTable } from '@/index'

import {
  createControllableProvider,
  customConnector,
} from '../helpers/operationSessionFixtures'

const Records = defineTable(
  'records',
  { id: number(), label: string() },
  { primaryKey: 'id' },
)

/** Creates a client whose custom provider supplies the selected native count. */
function countDatabase(rowCount?: number) {
  return createDatabase({
    connector: customConnector('postgresql'),
    schemas: [Records],
    operationSessionProvider: createControllableProvider({ rowCount }).provider,
  })
}

it('should preserve counts and write-result types through every terminal', async () => {
  const db = countDatabase(7)
  try {
    const insert = db.insert(Records).values({ id: 1, label: 'one' }).returningNone()

    const update = db
      .update(Records)
      .set({ label: 'changed' })
      .returningNone()
      .where({ id: 1 })

    const remove = db.delete(Records).returningNone().where({ id: 1 })

    expectTypeOf<ReturnType<typeof insert.execute>>().toEqualTypeOf<
      Promise<WriteResult>
    >()

    expectTypeOf<ReturnType<typeof update.execute>>().toEqualTypeOf<
      Promise<WriteResult>
    >()

    expectTypeOf<ReturnType<typeof remove.execute>>().toEqualTypeOf<
      Promise<WriteResult>
    >()

    expectTypeOf<ReturnType<typeof insert.executeTakeFirst>>().toEqualTypeOf<
      Promise<WriteResult>
    >()

    expectTypeOf<ReturnType<typeof update.executeTakeFirstOrThrow>>().toEqualTypeOf<
      Promise<WriteResult>
    >()

    await expect(insert.execute()).resolves.toEqual({ rowCount: 7 })
    await expect(update.executeTakeFirst()).resolves.toEqual({ rowCount: 7 })
    await expect(remove.executeTakeFirstOrThrow()).resolves.toEqual({ rowCount: 7 })
  } finally {
    await db.close()
  }
})

it('should distinguish a projected rowCount column from the affected count', async () => {
  const Totals = defineTable(
    'totals',
    { id: number(), rowCount: number() },
    { primaryKey: 'id' },
  )

  const db = createDatabase({
    connector: customConnector('postgresql'),
    schemas: [Totals],
    operationSessionProvider: createControllableProvider({
      rowCount: 1,
      queryRows: () => [{ rowCount: 42 }],
    }).provider,
  })

  try {
    const root = db.from(Totals)
    const projected = root.select([Totals.rowCount])
    const write = db.insert(Totals).values({ id: 2, rowCount: 42 })
    const returning = write.returning([Totals.rowCount])
    const count = write.returningNone()

    expectTypeOf<ReturnType<typeof root.execute>>().toEqualTypeOf<
      Promise<{ id: number; rowCount: number }[]>
    >()

    expectTypeOf<ReturnType<typeof projected.execute>>().toEqualTypeOf<
      Promise<{ rowCount: number }[]>
    >()

    expectTypeOf<
      Awaited<ReturnType<typeof projected.executeTakeFirstOrThrow>>
    >().not.toHaveProperty('id')

    expectTypeOf<ReturnType<typeof returning.execute>>().toEqualTypeOf<
      ReturnType<typeof projected.execute>
    >()

    expectTypeOf<ReturnType<typeof count.execute>>().not.toEqualTypeOf<
      ReturnType<typeof returning.execute>
    >()

    await expect(projected.execute()).resolves.toEqual([{ rowCount: 42 }])
    await expect(returning.execute()).resolves.toEqual([{ rowCount: 42 }])
    await expect(returning.executeTakeFirstOrThrow()).resolves.toEqual({ rowCount: 42 })
    await expect(count.execute()).resolves.toEqual({ rowCount: 1 })
  } finally {
    await db.close()
  }
})

it('should clear returning immutably and preserve conflict and filter chains', async () => {
  const db = countDatabase(0)
  try {
    const insert = db.insert(Records).values({ id: 1, label: 'one' }).returningAll()

    const update = db
      .update(Records)
      .set({ label: 'changed' })
      .where({ id: 1 })
      .returning([Records.id])

    const remove = db.delete(Records).where({ id: 1 }).returningAll()

    for (const builder of [insert, update, remove]) {
      expect(builder.compile().sql).toMatch(/returning/i)
      expect(builder.returningNone().compile().sql).not.toMatch(/returning/i)
      expect(builder.compile().sql).toMatch(/returning/i)
    }

    expect(update.returningNone().compile().sql).toMatch(/where/i)
    expect(remove.returningNone().compile().sql).toMatch(/where/i)
    const upsert = insert.returningNone().onConflict([Records.id]).doNothing()
    expect(upsert.compile().sql).toMatch(/on conflict/i)
    await expect(upsert.execute()).resolves.toEqual({ rowCount: 0 })
    expect(upsert.returningAll().compile().sql).toMatch(/returning/i)
  } finally {
    await db.close()
  }
})

it.each([undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'should reject missing or invalid provider count %s as an invariant defect',
  async (rowCount) => {
    const db = countDatabase(rowCount)
    try {
      const writes = [
        db.insert(Records).values({ id: 1, label: 'one' }).returningNone(),
        db.update(Records).set({ label: 'changed' }).where({ id: 1 }).returningNone(),
        db.delete(Records).where({ id: 1 }).returningNone(),
        db
          .insert(Records)
          .values({ id: 1, label: 'one' })
          .onConflict([Records.id])
          .doNothing()
          .returningNone(),
      ]

      for (const write of writes) {
        const failure = await write.execute().catch((cause: unknown) => cause)
        expect(failure).toBeInstanceOf(InvariantError)

        expect(failure).toMatchObject({
          message:
            'Write execution requires a nonnegative safe integer affected-row count',
        })
      }
    } finally {
      await db.close()
    }
  },
)

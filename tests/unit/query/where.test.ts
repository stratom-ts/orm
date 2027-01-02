import { array, integer, number, object, pipe, string } from 'valibot'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  and,
  createDatabase,
  defineTable,
  eq,
  exists,
  inQuery,
  not,
  or,
  scalar,
} from '@/index'
import { column, defineTable as zodTable } from '@/zod'

import {
  createControllableProvider,
  customConnector,
} from '../helpers/operationSessionFixtures'

const Events = defineTable(
  'events',
  {
    id: pipe(number(), integer()),
    kind: string(),
    left: object({ kind: string(), column: string() }),
    values: array(number()),
    column: string(),
    op: string(),
    value: number(),
    pred: object({ kind: string() }),
    preds: array(object({ kind: string() })),
  },
  { primaryKey: 'id' },
)

for (const dialect of ['postgresql', 'sqlite'] as const) {
  const db = createDatabase({
    connector: customConnector(dialect),
    operationSessionProvider: createControllableProvider().provider,
    schemas: [Events],
  })

  it.each(['cmp', 'and', 'or', 'not', 'exists', 'inList', 'inQuery', 'exprCmp'])(
    `should ${dialect}: bind kind = %s as column data`,
    (kind) => {
      const query = db.from(Events)
      const compiled = query.where({ kind }).compile()
      expect(compiled).toEqual(query.where(Events.kind, 'eq', kind).compile())
      expect(compiled.params).toEqual([kind])
    },
  )

  it(`should ${dialect}: retain every object filter on reads and writes`, () => {
    const filter = { kind: 'and', id: 7 }
    const select = db.from(Events)
    const update = db.update(Events).set({ kind: 'changed' })
    const remove = db.delete(Events)
    for (const query of [select, update, remove]) {
      const compiled = query.where(filter).compile()
      expect(compiled).toEqual(
        query.where(and(eq(Events.kind, 'and'), eq(Events.id, 7))).compile(),
      )

      expect(compiled.params).toEqual(
        query === update ? ['changed', 'and', 7] : ['and', 7],
      )
    }
  })

  it(`should ${dialect}: preserve object filters shaped like IN predicates`, () => {
    const filter = { kind: 'inList', left: { kind: 'column', column: 'id' }, values: [7] }
    const predicate = and(
      eq(Events.kind, filter.kind),
      eq(Events.left, filter.left),
      eq(Events.values, filter.values),
    )

    for (const query of [
      db.from(Events),
      db.update(Events).set({ kind: 'changed' }),
      db.delete(Events),
    ]) {
      expect(query.where(filter).compile()).toEqual(query.where(predicate).compile())
    }
  })

  it(`should ${dialect}: preserve comparison-like column data`, () => {
    const filter = { kind: 'cmp', column: 'id', op: 'ordinary', value: 7 }
    const remove = db.delete(Events)
    expect(remove.where(filter).compile().params).toEqual(['cmp', 'id', 'ordinary', 7])

    expect(remove.where({ ...filter, op: 'eq', id: 1 }).compile().params).toEqual([
      'cmp',
      'id',
      'eq',
      7,
      1,
    ])
  })

  it(`should ${dialect}: bind JSON columns that resemble boolean predicates`, () => {
    const pred = { kind: 'ordinary' }
    const remove = db.delete(Events)
    expect(remove.where({ kind: 'not', pred }).compile().params).toEqual([
      'not',
      JSON.stringify(pred),
    ])

    expect(remove.where({ kind: 'and', preds: [pred] }).compile().params).toEqual([
      'and',
      JSON.stringify([pred]),
    ])

    expect(remove.where({ kind: 'and', preds: [] }).compile().params).toEqual([
      'and',
      '[]',
    ])
  })

  it(`should ${dialect}: keep each JSON array in an IN list as one value`, () => {
    const first = [{ kind: 'first' }]
    const second = [{ kind: 'second' }, { kind: 'third' }]
    const filters = [first, second]

    const update = db
      .update(Events)
      .set({ kind: 'matched' })
      .where(Events.preds, 'in', filters)

    filters.pop()

    const query = update.compile()

    expect(query.params).toEqual([
      'matched',
      JSON.stringify(first),
      JSON.stringify(second),
    ])

    expect(db.from(Events).where(Events.preds, 'eq', first).compile().params).toEqual([
      JSON.stringify(first),
    ])
  })

  it(`should ${dialect}: encode each IN value once using the column output type`, () => {
    const encode = vi.fn<(n: number) => string>((n) => 'k' + n)
    const decode = vi.fn<(s: string) => number>((s) => Number(s.slice(1)))
    const key = z.codec(z.string(), z.int(), { encode, decode })
    const Items = zodTable(
      'items',
      {
        id: z.string(),
        key: column(key.nullable(), { name: 'item_key' }),
      },
      { primaryKey: 'id' },
    )

    const client = createDatabase({
      connector: customConnector(dialect),
      operationSessionProvider: createControllableProvider().provider,
      schemas: [Items],
    })

    const filtered = client
      .from(Items)
      .where({ id: 'a' })
      .where(Items.key, 'in', [7, null, 9] as const)
      .compile()

    expect(filtered.params).toEqual(['a', 'k7', null, 'k9'])
    const bindings = dialect === 'postgresql' ? '$2, $3, $4' : '?, ?, ?'
    expect(filtered.sql).toContain(`"item_key" in (${bindings})`)
    expect(encode.mock.calls).toHaveLength(2)
    expect(decode).not.toHaveBeenCalled()

    expect(client.delete(Items).where(Items.key, 'in', []).compile().sql).toContain(
      'where 1 = 0',
    )

    expect(encode.mock.calls).toHaveLength(2)

    // @ts-expect-error Filters use decoded numbers, not the encoded keys.
    client.from(Items).where(Items.key, 'in', ['k7'])

    // @ts-expect-error IN requires an array even for a single key.
    expect(() => client.delete(Items).where(Items.key, 'in', 7)).toThrow(/array/)
  })

  it(`should ${dialect}: accept direct predicates and callbacks`, () => {
    const events = db.from(Events)
    const ids = events.select([Events.id]).where({ id: 7 })
    const same = eq(Events.id, Events.id)

    for (const predicate of [
      same,
      and(same, eq(Events.id, 7)),
      or(same, eq(Events.id, 7)),
      not(same),
      exists(ids),
      inQuery(Events.id, ids),
      eq(Events.id, scalar(ids)),
    ]) {
      expect(events.where(predicate).compile()).toEqual(
        events.where(() => predicate).compile(),
      )
    }
  })
}

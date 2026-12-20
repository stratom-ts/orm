import { array, integer, number, object, pipe, string } from 'valibot'
import { expect, it } from 'vitest'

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

import {
  createControllableProvider,
  customConnector,
} from '../helpers/operationSessionFixtures'

const Events = defineTable(
  'events',
  {
    id: pipe(number(), integer()),
    kind: string(),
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

  it.each(['cmp', 'and', 'or', 'not', 'exists', 'inQuery', 'exprCmp'])(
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

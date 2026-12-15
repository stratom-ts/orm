import { number } from 'valibot'
import { expect, expectTypeOf, it } from 'vitest'

import type { StreamOptions, ValueMapConfig } from '@/index'
import { QueryError, createDatabase, defineTable } from '@/index'
import { operationCleanupFailures, operationPrimaryFailure } from '@/operations/cleanup'

import { deferred } from '../helpers/deferredPromise'

import {
  createControllableProvider,
  customConnector,
  withDeadline,
} from './helpers/operationSessionFixtures'

const Items = defineTable('stream_items', { id: number() }, { primaryKey: 'id' })

function fixture(
  options?: Parameters<typeof createControllableProvider>[0],
  dialect: 'postgresql' | 'sqlite' = 'postgresql',
  map?: ValueMapConfig,
) {
  const controls = createControllableProvider(options)
  const db = createDatabase({
    connector: customConnector(dialect),
    operationSessionProvider: controls.provider,
    schemas: [Items],
    map,
  })

  return { db, controls }
}

it('should preserve successful result mapping and keep streaming off write builders', async () => {
  const { db } = fixture({ queryRows: () => [{ id: 1 }] }, 'postgresql', {
    mapResultValue: (_type, value) => Number(value) + 10,
  })

  const query = db.from(Items)
  const expected = await query.execute()
  const iterator = query.stream()
  const first = await iterator.next()
  expect(first.value).toEqual(expected[0])
  expect(first.value).toEqual({ id: 11 })
  expectTypeOf(db.insert(Items)).not.toHaveProperty('stream')
  expectTypeOf(db.update(Items)).not.toHaveProperty('stream')
  expectTypeOf(db.delete(Items)).not.toHaveProperty('stream')
  await iterator.return?.()
  await db.close()
})

it('should release the reservation when provider acquisition fails', async () => {
  const failure = new Error('provider open')
  const { db, controls } = fixture({ openFailure: { session: 1, value: failure } })
  await expect(db.from(Items).stream().next()).rejects.toBe(failure)
  await db.ping()
  expect(controls.openCount).toBe(2)
  await db.close()
})

it('should lazily reserve one root session and reject conflicting operations until return', async () => {
  const { db, controls } = fixture({ queryRows: () => [{ id: 1 }, { id: 2 }] })
  const unused = db.from(Items).stream()
  await unused.return?.()
  expect(controls.openCount).toBe(0)
  const iterator = db.from(Items).stream({ batchSize: 2 })
  expectTypeOf(iterator).toEqualTypeOf<AsyncIterableIterator<{ id: number }>>()
  expect(controls.openCount).toBe(0)
  expect((await iterator.next()).value).toEqual({ id: 1 })

  for (const operation of [
    () => db.ping(),
    () => db.from(Items).execute(),
    () => db.transaction(async () => undefined),
    () => db.from(Items).stream().next(),
  ]) {
    await expect(withDeadline(Promise.resolve(operation()))).rejects.toBeInstanceOf(
      QueryError,
    )
  }

  expect((await iterator.next()).value).toEqual({ id: 2 })
  expect(controls.calls.filter(({ sql }) => sql.startsWith('FETCH'))).toHaveLength(1)
  await iterator.return?.()

  expect(controls.calls.map(({ sql }) => sql.split(' ')[0])).toEqual([
    'begin',
    'DECLARE',
    'FETCH',
    'CLOSE',
    'commit',
  ])

  expect(controls.calls[0]?.sql).toBe('begin read only')
  expect(new Set(controls.calls.map(({ session }) => session)).size).toBe(1)
  await db.ping()
  await db.close()
})

it.each([0, 1, 2, 3, 4])(
  'should yield %s rows once with bounded fetches and exhaustion cleanup',
  async (count) => {
    let offset = 0
    const rows = Array.from({ length: count }, (_, id) => ({ id }))
    const { db, controls } = fixture({
      queryRows: () => {
        const batch = rows.slice(offset, offset + 2)
        offset += batch.length
        return batch
      },
    })

    const received = []
    const iterator = db.from(Items).stream({ batchSize: 2 })
    for await (const row of iterator) received.push(row)
    expect(received).toEqual(rows)
    expect(await iterator.next()).toMatchObject({ done: true })

    expect(
      controls.calls
        .filter(({ sql }) => sql.startsWith('FETCH'))
        .every(({ sql }) => sql.startsWith('FETCH FORWARD 2 ')),
    ).toBe(true)

    expect(controls.events).toContain('release-finished:1:reuse')
    await db.close()
  },
)

it('should use a default batch of 100 without fetching the next batch before demand', async () => {
  const { db, controls } = fixture({
    queryRows: () => Array.from({ length: 100 }, (_, id) => ({ id })),
  })

  const iterator = db.from(Items).stream()
  for (let id = 0; id < 100; id++) expect((await iterator.next()).value).toEqual({ id })
  expect(controls.calls.filter(({ sql }) => sql.startsWith('FETCH'))).toHaveLength(1)

  expect(controls.calls.some(({ sql }) => sql.startsWith('FETCH FORWARD 100 '))).toBe(
    true,
  )

  await iterator.return?.()
  await db.close()
})

it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'should reject invalid batch size %s before opening a session',
  async (batchSize) => {
    const { db, controls } = fixture()
    await expect(db.from(Items).stream({ batchSize }).next()).rejects.toBeInstanceOf(
      QueryError,
    )

    expect(controls.openCount).toBe(0)
    await db.close()
  },
)

it('should close suspended root streams without waiting for consumers or yielding retained rows', async () => {
  const { db, controls } = fixture({ queryRows: () => [{ id: 1 }, { id: 2 }] })
  const iterator = db.from(Items).stream({ batchSize: 2 })
  await iterator.next()
  await withDeadline(db.close())
  await expect(iterator.next()).rejects.toBeInstanceOf(QueryError)
  expect(controls.calls.at(-1)?.sql).toBe('rollback')
  expect(controls.events.at(-1)).toBe('provider-closed')
  expect(controls.events).toContain('release-finished:1:reuse')
})

it.each(['DECLARE', 'FETCH'])(
  'should drain an active %s call before database shutdown releases the lease',
  async (command) => {
    const entered = deferred()
    const release = deferred()
    const { db, controls } = fixture({
      queryRows: () => [{ id: 1 }],
      beforeCall: async (_, sql) => {
        if (sql.startsWith(command)) {
          entered.resolve()
          await release.promise
        }
      },
    })

    const iterator = db.from(Items).stream({ batchSize: 1 })
    const reading = iterator.next()
    const rejection = reading.catch((error: unknown) => error)
    await entered.promise
    const closing = db.close()
    expect(controls.closeCount).toBe(0)
    release.resolve()
    await withDeadline(Promise.all([closing, rejection]))
    expect(await rejection).toBeInstanceOf(QueryError)
    expect(controls.maxActiveCalls).toBe(1)
    expect(controls.calls.at(-1)?.sql).toBe('rollback')
    expect(controls.events.at(-1)).toBe('provider-closed')
  },
)

it('should stop a stream queued behind an earlier root operation during shutdown', async () => {
  const entered = deferred()
  const release = deferred()
  const { db, controls } = fixture({
    beforeCall: async (_, sql) => {
      if (sql === 'select 1') {
        entered.resolve()
        await release.promise
      }
    },
  })

  const ping = db.ping()
  await entered.promise
  const reading = db.from(Items).stream().next()
  const rejection = reading.catch((error: unknown) => error)
  const closing = db.close()
  release.resolve()
  await withDeadline(Promise.all([ping, rejection, closing]))
  expect(await rejection).toBeInstanceOf(QueryError)
  expect(controls.calls.map(({ sql }) => sql)).toEqual(['select 1'])
  expect(controls.events.at(-1)).toBe('provider-closed')
})

it('should allow transaction queries between rows and invalidate buffered rows after scope exit', async () => {
  const { db, controls } = fixture({ queryRows: () => [{ id: 1 }, { id: 2 }] })
  let escaped!: AsyncIterableIterator<{ id: number }>
  await db.transaction(async (tx) => {
    escaped = tx.from(Items).stream({ batchSize: 3 })
    expect((await escaped.next()).value).toEqual({ id: 1 })
    await tx.ping()
  })

  await expect(escaped.next()).rejects.toBeInstanceOf(QueryError)
  expect(controls.calls[0]?.sql).toBe('begin')
  expect(controls.calls.at(-1)?.sql).toBe('commit')
  await db.close()
})

it('should guard buffered ancestor rows inside nested callbacks and child rows after savepoint exit', async () => {
  const { db } = fixture({ queryRows: () => [{ id: 1 }, { id: 2 }] })
  await db.transaction(async (tx) => {
    const ancestor = tx.from(Items).stream({ batchSize: 3 })
    await ancestor.next()
    let childStream!: AsyncIterableIterator<{ id: number }>
    await tx.transaction(async (child) => {
      await expect(ancestor.next()).rejects.toThrow(/nested transaction callback/)
      childStream = child.from(Items).stream({ batchSize: 3 })
      await childStream.next()
    })

    await expect(childStream.next()).rejects.toBeInstanceOf(QueryError)
    await tx.ping()
  })

  await db.close()
})

it('should reject SQLite streams without opening root sessions or harming caller transactions', async () => {
  const { db, controls } = fixture(undefined, 'sqlite')
  const rootRead = db.from(Items).stream().next()
  await expect(rootRead).rejects.toBeInstanceOf(QueryError)
  await expect(rootRead).rejects.toThrow('"sqlite" dialect does not support streams')
  expect(controls.openCount).toBe(0)

  await db.transaction(async (tx) => {
    const read = tx.from(Items).stream().next()
    await expect(read).rejects.toBeInstanceOf(QueryError)
    await expect(read).rejects.toThrow('"sqlite" dialect does not support cursors')
    await tx.ping()
  })

  await db.close()
})

it('should reject already-aborted streams before session acquisition', async () => {
  const abort = new AbortController()
  const reason = Object.freeze(new Error('aborted'))
  abort.abort(reason)
  const { db, controls } = fixture()
  await expect(db.from(Items).stream({ signal: abort.signal }).next()).rejects.toBe(
    reason,
  )

  expect(controls.openCount).toBe(0)
  await db.close()
})

it('should release idle aborted root streams and reject buffered reads with the abort reason', async () => {
  const released = deferred()
  const abort = new AbortController()
  const reason = new Error('aborted idle stream')
  const { db, controls } = fixture({
    queryRows: () => [{ id: 1 }, { id: 2 }],
    beforeRelease: async () => {
      released.resolve()
    },
  })

  const options: StreamOptions = { signal: abort.signal, batchSize: 2 }
  const iterator = db.from(Items).stream(options)
  await iterator.next()
  abort.abort(reason)
  await withDeadline(released.promise)
  await expect(iterator.next()).rejects.toBe(reason)
  expect(controls.events).not.toContain('cancel-requested:1')
  expect(controls.calls.at(-1)?.sql).toBe('rollback')
  await db.ping()
  await db.close()
})

it('should cancel an active root fetch, discard its session, and preserve abort identity', async () => {
  const entered = deferred()
  const release = deferred()
  const abort = new AbortController()
  const reason = new Error('active abort')
  const { db, controls } = fixture({
    beforeCall: async (_, sql) => {
      if (sql.startsWith('FETCH')) {
        entered.resolve()
        await release.promise
      }
    },
    beforeCancel: async () => {
      release.resolve()
    },
  })

  const reading = db.from(Items).stream({ signal: abort.signal }).next()
  const rejected = reading.catch((error: unknown) => error)
  await entered.promise
  abort.abort(reason)
  expect(await withDeadline(rejected)).toBe(reason)
  expect(controls.events).toContain('cancel-requested:1')
  expect(controls.events).toContain('release-finished:1:discard')
  await db.ping()
  await db.close()
})

it('should retain cancellation and finalization failures after an active root abort', async () => {
  const entered = deferred()
  const release = deferred()
  const abort = new AbortController()
  const reason = Object.freeze(new Error('active abort'))
  const cancellation = new Error('cancellation failed')
  const rollback = new Error('rollback failed')
  const sessionRelease = new Error('release failed')
  const { db, controls } = fixture({
    beforeCall: async (_, sql) => {
      if (sql.startsWith('FETCH')) {
        entered.resolve()
        await release.promise
      }

      if (sql === 'rollback') throw rollback
    },
    beforeCancel: async () => {
      release.resolve()
      throw cancellation
    },
    beforeRelease: async () => {
      throw sessionRelease
    },
  })

  const reading = db.from(Items).stream({ signal: abort.signal }).next()
  const rejected = reading.catch((error: unknown) => error)
  await entered.promise
  abort.abort(reason)
  const failure = await withDeadline(rejected)
  expect(operationPrimaryFailure(failure)).toBe(reason)

  expect(operationCleanupFailures(failure).map(({ cause }) => cause)).toEqual([
    cancellation,
    rollback,
    sessionRelease,
  ])

  expect(controls.events).toContain('release-started:1:discard')
  await db.close()
})

it.each(['begin read only', 'DECLARE', 'FETCH', 'CLOSE', 'commit'])(
  'should release and recover after %s fails',
  async (command) => {
    const failure = Object.freeze(new Error(`${command} failure`))
    let failed = false
    const { db, controls } = fixture({
      queryRows: () => [{ id: 1 }],
      beforeCall: async (_, sql) => {
        if (!failed && sql.startsWith(command)) {
          failed = true
          throw failure
        }
      },
    })

    const iterator = db.from(Items).stream({ batchSize: 1 })
    const result = await (async () => {
      await iterator.next()
      await iterator.return?.()
    })().catch((error: unknown) => error)

    expect(operationPrimaryFailure(result)).toBe(failure)

    expect(controls.events.some((event) => event.startsWith('release-finished:1:'))).toBe(
      true,
    )

    await db.ping()
    await db.close()
  },
)

it('should retain mapping defects and one close failure across all root cleanup boundaries', async () => {
  const primary = Object.freeze(new Error('mapping'))
  const cleanup = new Error('close')
  const { db } = fixture(
    {
      queryRows: () => [{ id: 1 }],
      beforeCall: async (_, sql) => {
        if (sql.startsWith('CLOSE')) throw cleanup
      },
    },
    'postgresql',
    {
      mapResultValue: () => {
        throw primary
      },
    },
  )

  const failure = await db
    .from(Items)
    .stream({ batchSize: 1 })
    .next()
    .catch((error: unknown) => error)

  expect(operationPrimaryFailure(failure)).toBe(primary)
  expect(operationCleanupFailures(failure).map(({ cause }) => cause)).toEqual([cleanup])
  await db.close()
})

it('should preserve explicit iterator throw and rollback/release cleanup failures', async () => {
  const primary = Object.freeze(new Error('iterator throw'))
  const rollback = new Error('rollback')
  const release = new Error('release')
  const { db } = fixture({
    queryRows: () => [{ id: 1 }],
    beforeCall: async (_, sql) => {
      if (sql === 'rollback') throw rollback
    },
    beforeRelease: async () => {
      throw release
    },
  })

  const iterator = db.from(Items).stream({ batchSize: 1 })
  await iterator.next()
  const failure = await iterator.throw?.(primary).catch((error: unknown) => error)
  expect(operationPrimaryFailure(failure)).toBe(primary)

  expect(operationCleanupFailures(failure).map(({ cause }) => cause)).toEqual([
    rollback,
    release,
  ])

  await db.close()
})

import { expect } from 'vitest'

import type { HistoryReservation, HistoryStorage } from '@/migrations/history/storage'
import { historyScopeKey } from '@/migrations/history/storage'
import type { Executor } from '@/query'

function stored(
  reservation: HistoryReservation,
  request: string,
  completion: string | null,
  progress: string | null = null,
) {
  const { ordinal, runId } = reservation
  return { ordinal, runId, request, progress, completion }
}

/** Both engines must keep late acknowledgements bound to their original reservation. */
export async function exerciseHistoryStorage(
  storage: HistoryStorage,
  executor: Executor,
) {
  const database = { dialect: 'test', database: 'shared' }
  const scope = historyScopeKey(database)
  const other = historyScopeKey({ ...database, applicationId: 'other' })

  expect(await storage.read(executor, scope)).toEqual({ state: 'ready', runs: [] })
  const first = await storage.reserve(executor, scope, "first's request")
  const independent = await storage.reserve(executor, other, 'independent')
  expect(await storage.isCurrent(executor, first)).toBe(true)
  expect(await storage.isCurrent(executor, independent)).toBe(true)

  await storage.recordProgress(executor, first, 'phase 1')
  await storage.recordProgress(executor, first, 'phases 1 and 2')
  const second = await storage.reserve(executor, scope, 'second')
  expect(await storage.isCurrent(executor, first)).toBe(false)
  expect(await storage.isCurrent(executor, second)).toBe(true)
  expect(BigInt(second.ordinal)).toBeGreaterThan(BigInt(first.ordinal))
  expect(first.runId).not.toBe(second.runId)

  await storage.complete(executor, second, 'acknowledged')
  expect(await storage.isCurrent(executor, second)).toBe(false)
  expect(await storage.isCurrent(executor, first)).toBe(false)
  await storage.complete(executor, first, 'late')
  await expect(storage.complete(executor, first, 'overwrite')).rejects.toThrow(/pending/)

  await expect(storage.recordProgress(executor, second, 'late')).rejects.toThrow(
    /pending/,
  )

  await expect(
    storage.complete(executor, { ...independent, scope }, 'wrong scope'),
  ).rejects.toThrow(/pending/)

  expect(await storage.read(executor, scope)).toEqual({
    state: 'ready',
    runs: [
      stored(first, "first's request", 'late', 'phases 1 and 2'),
      stored(second, 'second', 'acknowledged'),
    ],
  })

  expect(await storage.read(executor, other)).toEqual({
    state: 'ready',
    runs: [stored(independent, 'independent', null)],
  })
}

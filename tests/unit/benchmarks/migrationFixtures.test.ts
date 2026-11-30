import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  drainCleanup,
  postgresFixture,
  queueCleanup,
} from '../../benchmarks/migrationFixtures'

const fixture = vi.hoisted(() => ({
  connect: vi.fn<() => Promise<void>>(),
  end: vi.fn<() => Promise<void>>(),
  createDatabase: vi.fn<() => never>(),
}))

vi.mock('pg', () => ({
  Client: class {
    connect = fixture.connect
    end = fixture.end
  },
}))

vi.mock('@/index', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createDatabase: fixture.createDatabase,
}))

describe('migration benchmark cleanup', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('POSTGRESQL_URL', 'postgres://fixture:fixture@localhost/fixture')
    fixture.connect.mockResolvedValue(undefined)
    fixture.end.mockResolvedValue(undefined)
  })

  afterEach(() => vi.unstubAllEnvs())

  it('should attempt every queued close and report failures in queue order', async () => {
    const first = new Error('first close')
    const second = new Error('second close')
    const closed: string[] = []
    queueCleanup(() => {
      closed.push('first')
      throw first
    })

    queueCleanup(async () => {
      closed.push('second')
      throw second
    })

    queueCleanup(async () => {
      closed.push('third')
    })

    await expect(drainCleanup()).rejects.toMatchObject({ errors: [first, second] })
    expect(closed).toEqual(['first', 'second', 'third'])
    await expect(drainCleanup()).resolves.toBeUndefined()
    expect(closed).toEqual(['first', 'second', 'third'])
  })

  it('should release the connected admin when database construction fails', async () => {
    const failure = new Error('invalid database configuration')
    fixture.createDatabase.mockImplementation(() => {
      throw failure
    })

    await expect(postgresFixture([])).rejects.toBe(failure)
    expect(fixture.connect).toHaveBeenCalledOnce()
    expect(fixture.end).toHaveBeenCalledOnce()
  })
})

import { resolve } from 'node:path'
import { BenchmarkRunner } from 'vitest'

import type { drainCleanup } from './migrationFixtures'

/** Awaits the final fixture cleanup, which Tinybench's teardown hook does not await. */
export default class MigrationBenchmarkRunner extends BenchmarkRunner {
  async onAfterRunFiles(): Promise<void> {
    const fixtures = (await this.importFile(
      resolve('tests/benchmarks/migrationFixtures.ts'),
      'collect',
    )) as { drainCleanup: typeof drainCleanup }

    await fixtures.drainCleanup()
  }
}

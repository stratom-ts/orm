import { defineConfig, mergeConfig } from 'vitest/config'

import baseConfig from './vite.config.ts'

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      runner: './tests/benchmarks/runner.ts',
      benchmark: { include: ['tests/benchmarks/**/*.bench.ts'] },
      fileParallelism: false,
      hookTimeout: 60_000,
    },
  }),
)

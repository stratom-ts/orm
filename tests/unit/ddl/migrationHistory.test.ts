import { createHash } from 'node:crypto'
import { nullable, string } from 'valibot'
import { expect, it } from 'vitest'

import { selectMigrationBaseline } from '@/ddl/migrationHistory'
import type { MigrationHistoryCompletion, MigrationHistoryRun } from '@/index'
import { createDesiredSchemaSnapshot, defineTable, desiredSchemaChecksum } from '@/index'

import { columnIdentifiers, columnTarget, indexTarget } from '../helpers/planTargets'

const Users = defineTable(
  'users',
  { id: string(), email: nullable(string()) },
  { primaryKey: 'id', indexes: [{ name: 'email_idx', columns: ['email'] }] },
)

const options = {
  dialect: 'postgresql',
  namespaceContext: {
    writableDefault: [
      { role: 'database', spelling: 'test' },
      { role: 'schema', spelling: 'public' },
    ],
  },
  schemas: [Users],
} as const

const current = createDesiredSchemaSnapshot(options)
const additive = createDesiredSchemaSnapshot({
  ...options,
  migrationOwnership: [{ kind: 'relation', relation: Users, shape: 'additive' }],
})

// A transactional column addition can commit before concurrent index creation fails.
const plan = {
  steps: [
    {
      kind: 'add_column',
      target: columnTarget('public', 'users', 'email'),
      dataType: 'text',
      notNull: false,
    },
    {
      kind: 'create_index',
      target: indexTarget('public', 'users', 'email_idx'),
      columns: columnIdentifiers('email'),
      unique: false,
    },
  ],
} as const

function run(
  ordinal: number,
  completion: MigrationHistoryCompletion | null,
  snapshot = current,
): MigrationHistoryRun {
  return {
    ordinal: String(ordinal),
    runId: `run-${ordinal}`,
    request: {
      formatVersion: 1,
      startedAt: `2026-01-0${ordinal}T00:00:00.000Z`,
      policy: 'default',
      concurrentIndexes: true,
      allowPartialApplication: true,
      snapshot,
      desiredChecksum: desiredSchemaChecksum(snapshot),
      plan,
      planChecksum: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
      atomicity: 'non-atomic',
      actions: [
        { sourceStepIndexes: [0], transaction: 'required' },
        { sourceStepIndexes: [1], transaction: 'forbidden' },
      ],
    },
    progress: null,
    completion: completion && {
      ...completion,
      finishedAt: `2026-01-0${ordinal}T00:00:01.000Z`,
    },
  }
}

const verified = { verified: true, outcome: 'applied', completedActions: [0, 1] } as const
const rollback = {
  verified: false,
  stage: 'ddl',
  outcome: 'rolledBack',
  rolledBackActions: [0],
} as const

const first = run(1, verified)
const partial = run(2, {
  verified: false,
  stage: 'ddl',
  outcome: 'partial',
  completedActions: [0],
  actionIndex: 1,
})

const unknown = run(2, {
  verified: false,
  stage: 'commit',
  outcome: 'unknown',
})

const incompatible = run(2, verified, additive)
const missingCompletion = {
  ...run(2, null),
  progress: { recordedAt: '2026-01-02T00:00:01.000Z', completedActions: [0, 1] },
}

it.each([
  [
    'verified → rollback',
    [first, run(2, rollback)],
    {
      state: 'verified',
      baseline: { runId: 'run-1' },
      intervening: [{ runId: 'run-2' }],
    },
  ],
  [
    'verified → all actions acknowledged without completion',
    [first, missingCompletion],
    {
      state: 'uncertain',
      baseline: { runId: 'run-1' },
      intervening: [{ runId: 'run-2' }],
    },
  ],
  [
    'verified → partial',
    [first, partial],
    {
      state: 'uncertain',
      baseline: { runId: 'run-1' },
      intervening: [{ runId: 'run-2' }],
    },
  ],
  [
    'verified → unknown → rollback',
    [first, unknown, run(3, rollback)],
    {
      state: 'uncertain',
      baseline: { runId: 'run-1' },
      intervening: [{ runId: 'run-2' }, { runId: 'run-3' }],
    },
  ],
  [
    'verified → incompatible success → rollback',
    [first, incompatible, run(3, rollback)],
    {
      state: 'incompatible',
      reason: 'scope',
      runId: 'run-2',
      intervening: [{ runId: 'run-3' }],
    },
  ],
  [
    'verified → partial → fresh verification',
    [first, partial, run(3, verified)],
    { state: 'verified', baseline: { runId: 'run-3' }, intervening: [] },
  ],
] as const)('should select the baseline for %s', (_, runs, expected) => {
  const result = selectMigrationBaseline({ state: 'ready', runs }, current)

  expect(result.state).toBe(expected.state)
  expect(result).toMatchObject(expected)
})

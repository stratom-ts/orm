import { expect } from 'vitest'

import type {
  DesiredSchemaSnapshotOptions,
  MigrateBuilder,
  TableHandle,
  generateMigrationReview,
} from '@/index'

/** Even an unchanged declaration can still require a guarded live migration. */
export async function assertGuardedReview(
  generate: typeof generateMigrationReview,
  before: TableHandle,
  current: DesiredSchemaSnapshotOptions,
  migration: MigrateBuilder,
) {
  const pending = await migration.plan()
  expect(pending.steps).toMatchObject([
    { kind: 'drop_column', target: { column: { spelling: 'removed' } } },
  ])

  const initial = generate({
    current: { ...current, schemas: [before] },
    baseline: { kind: 'initial' },
  })

  if (initial.kind !== 'generated') throw new Error('Expected an initial declaration')

  const removal = generate({
    current,
    baseline: { kind: 'previous', entries: [initial.entry] },
  })

  if (removal.kind !== 'generated') throw new Error('Expected a declared removal')

  expect(JSON.parse(removal.entry.artifact)).toMatchObject({
    differences: [{ property: 'column', kind: 'removed' }],
  })

  const unchanged = generate({
    current,
    baseline: {
      kind: 'previous',
      entries: [initial.entry, removal.entry],
      expectedHead: removal.checksum,
    },
  })

  expect(unchanged).toEqual({ kind: 'unchanged', checksum: removal.checksum })
  expect(await migration.plan()).toEqual(pending)

  await expect(migration.execute()).rejects.toMatchObject({
    stage: 'precondition',
    preconditionFailure: { reason: 'contains_non_null_values' },
  })
}

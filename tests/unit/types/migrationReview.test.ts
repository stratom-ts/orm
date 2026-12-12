import { expectTypeOf, it } from 'vitest'

import type {
  DesiredSchemaRename,
  DesiredSchemaSnapshotOptions,
  MigrationReviewEntry,
  MigrationReviewInput,
  MigrationReviewResult,
} from '@/index'
import { generateMigrationReview } from '@/index'

it('should require an explicit generation baseline and accept only offline inputs', () => {
  expectTypeOf(generateMigrationReview).toEqualTypeOf<
    (input: MigrationReviewInput) => MigrationReviewResult
  >()

  expectTypeOf<keyof MigrationReviewInput>().toEqualTypeOf<
    'baseline' | 'current' | 'renames'
  >()

  expectTypeOf<
    MigrationReviewInput['current']
  >().toEqualTypeOf<DesiredSchemaSnapshotOptions>()

  expectTypeOf<MigrationReviewInput['renames']>().toEqualTypeOf<
    readonly DesiredSchemaRename[] | undefined
  >()

  type Baseline = MigrationReviewInput['baseline']
  expectTypeOf<Baseline['kind']>().toEqualTypeOf<'initial' | 'previous'>()

  expectTypeOf<Extract<Baseline, { kind: 'previous' }>>().toExtend<{
    entries: readonly MigrationReviewEntry[]
    expectedHead?: string
  }>()
})

it('should expose review files only for a generated revision', () => {
  type Generated = Extract<MigrationReviewResult, { kind: 'generated' }>
  type Unchanged = Extract<MigrationReviewResult, { kind: 'unchanged' }>

  expectTypeOf<MigrationReviewEntry>().toEqualTypeOf<
    Readonly<{ artifact: string; snapshot: string }>
  >()

  expectTypeOf<MigrationReviewResult['checksum']>().toBeString()
  expectTypeOf<Generated['entry']>().toEqualTypeOf<MigrationReviewEntry>()
  expectTypeOf<Generated['sequence']>().toBeNumber()
  expectTypeOf<Unchanged>().not.toHaveProperty('entry')
})

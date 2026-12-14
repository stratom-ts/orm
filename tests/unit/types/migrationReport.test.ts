import { expectTypeOf, it } from 'vitest'

import type {
  DesiredSchemaComparison,
  DriftDifference,
  DriftIssue,
  MigrateBuilder,
  MigrationBaseline,
  MigrationReport,
  MigrationTarget,
  SchemaDrift,
} from '@/index'

it('should require a report status check before reading both comparisons', () => {
  type Missing = Extract<MigrationReport, { status: 'unavailable' }>
  type Compared = Exclude<MigrationReport, Missing>

  expectTypeOf<MigrateBuilder['report']>().toEqualTypeOf<() => Promise<MigrationReport>>()
  expectTypeOf<MigrationReport['baseline']>().toEqualTypeOf<MigrationBaseline>()
  expectTypeOf<Missing['declared']>().toBeNull()
  expectTypeOf<Missing['drift']>().toBeNull()
  expectTypeOf<Compared['declared']>().toEqualTypeOf<DesiredSchemaComparison>()
  expectTypeOf<Compared['drift']>().toEqualTypeOf<SchemaDrift>()
  expectTypeOf<SchemaDrift['differences']>().not.toHaveProperty('push')
  expectTypeOf<DriftDifference['target']>().toEqualTypeOf<MigrationTarget>()
  expectTypeOf<DriftIssue['target']>().toEqualTypeOf<MigrationTarget>()
  expectTypeOf<keyof DriftDifference>().toEqualTypeOf<'target' | 'property' | 'kind'>()
})

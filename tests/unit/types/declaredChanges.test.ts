import { expectTypeOf, it } from 'vitest'

import type {
  CanonicalRelationIdentity,
  DesiredSchemaComparison,
  DesiredSchemaComparisonOptions,
  DesiredSchemaDifference,
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotTable,
  MigrationColumnTarget,
  MigrationTarget,
} from '@/index'
import { compareDesiredSchemas } from '@/index'

it('should expose a synchronous comparison with only explicit physical rename intent', () => {
  expectTypeOf(compareDesiredSchemas).toEqualTypeOf<
    (
      previous: DesiredSchemaSnapshot,
      current: DesiredSchemaSnapshot,
      options?: DesiredSchemaComparisonOptions,
    ) => DesiredSchemaComparison
  >()

  expectTypeOf<DesiredSchemaComparisonOptions>().toEqualTypeOf<{
    readonly renames?: readonly Readonly<{
      relation: CanonicalRelationIdentity
      from: string
      to: string
    }>[]
  }>()

  expectTypeOf<DesiredSchemaComparison['status']>().toEqualTypeOf<
    'complete' | 'incomplete' | 'unavailable'
  >()

  expectTypeOf<DesiredSchemaComparison['differences']>().not.toHaveProperty('push')
  expectTypeOf<DesiredSchemaDifference['target']>().toEqualTypeOf<MigrationTarget>()
})

it('should narrow a difference to the addressed snapshot member', () => {
  type Added = Extract<DesiredSchemaDifference, { property: 'relation'; kind: 'added' }>
  type TypeChange = Extract<DesiredSchemaDifference, { property: 'dataType' }>

  expectTypeOf<Added['after']>().toEqualTypeOf<DesiredSchemaSnapshotTable>()
  expectTypeOf<Added['before']>().toBeNull()
  expectTypeOf<TypeChange['target']>().toEqualTypeOf<MigrationColumnTarget>()
  expectTypeOf<TypeChange['after']>().toBeString()
})

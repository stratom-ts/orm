import { expectTypeOf, it } from 'vitest'

import type {
  DesiredSchemaCompatibility,
  DesiredSchemaCompatibilityReason,
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotOptions,
  NamespaceContext,
} from '@/index'
import {
  checkDesiredSchemaCompatibility,
  createDesiredSchemaSnapshot,
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  serializeDesiredSchemaSnapshot,
} from '@/index'

it('should require an explicit offline context and exclude migration run inputs', () => {
  expectTypeOf(createDesiredSchemaSnapshot).toEqualTypeOf<
    (options: DesiredSchemaSnapshotOptions) => DesiredSchemaSnapshot
  >()

  expectTypeOf<DesiredSchemaSnapshotOptions>().toExtend<{
    dialect: string
    namespaceContext: NamespaceContext
  }>()

  expectTypeOf<
    Extract<
      keyof DesiredSchemaSnapshotOptions,
      'connector' | 'allow' | 'renames' | 'policy'
    >
  >().toBeNever()

  expectTypeOf<DesiredSchemaSnapshot['formatVersion']>().toEqualTypeOf<1>()
  expectTypeOf<DesiredSchemaSnapshot['tables']>().not.toHaveProperty('push')
})

it('should expose synchronous storage and comparison contracts', () => {
  expectTypeOf(parseDesiredSchemaSnapshot).toEqualTypeOf<
    (text: string) => DesiredSchemaSnapshot
  >()

  expectTypeOf(serializeDesiredSchemaSnapshot).toEqualTypeOf<
    (snapshot: DesiredSchemaSnapshot) => string
  >()

  expectTypeOf(desiredSchemaChecksum).toEqualTypeOf(serializeDesiredSchemaSnapshot)

  expectTypeOf(checkDesiredSchemaCompatibility).toEqualTypeOf<
    (
      previous: DesiredSchemaSnapshot,
      current: DesiredSchemaSnapshot,
    ) => DesiredSchemaCompatibility
  >()

  expectTypeOf<DesiredSchemaCompatibility>().toEqualTypeOf<
    Readonly<{
      declaredChangesCompatible: boolean
      baselineScopeCompatible: boolean
      comparison: 'available' | 'unavailable'
      reasons: readonly DesiredSchemaCompatibilityReason[]
    }>
  >()
})

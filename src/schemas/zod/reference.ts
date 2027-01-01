import { z } from 'zod'

import { isTableHandle } from '@/defineTable'
import type { ReferenceOptions } from '@/schemas'
import {
  pinReferenceTarget,
  referenceActions,
  referenceMetadata,
} from '@/schemas/actions/referenceIdentity'
import { SchemaError } from '@/utils'
import type { Field, ReferenceTarget } from '@/zod'

import { referenceValidator, withReference } from './tableColumns'

function readTarget(table: ReferenceTarget, key: string) {
  if (!isTableHandle(table) || !(table.getSchema() instanceof z.ZodObject))
    throw new SchemaError({ message: 'Reference target must be a defined Zod table' })

  const { shape } = table.getSchema()

  if (!Object.hasOwn(shape, key))
    throw new SchemaError({
      message: 'Zod reference targets missing application column ' + JSON.stringify(key),
    })

  return { relation: table.getTableMetadata().relation, field: shape[key] }
}

export function eagerReference(
  table: ReferenceTarget,
  key: string,
  options?: ReferenceOptions,
): Field {
  const { field, relation } = readTarget(table, key)
  return withReference(
    referenceValidator(field, key),
    referenceMetadata(pinReferenceTarget(key)(relation), options),
  )
}

export function deferredReference(
  field: Field,
  target: () => ReferenceTarget,
  key: string,
  options?: ReferenceOptions,
): Field {
  const pin = pinReferenceTarget(key)
  const intent = referenceActions(options)
  let selected: Field | undefined

  return withReference(field, {
    kind: 'lazy-reference',
    declaration: intent,
    ...intent,
    resolve() {
      const { field: column, relation } = readTarget(target(), key)
      const identity = pin(relation)

      if (selected && selected !== column)
        throw new SchemaError({
          message: 'Lazy reference target column changed after resolution',
        })

      selected = column
      return {
        metadata: referenceMetadata(identity, intent),
        matchesDeclaration(handle) {
          const schema = handle.getSchema()
          return schema instanceof z.ZodObject && schema.shape[key] === column
        },
      }
    },
  })
}

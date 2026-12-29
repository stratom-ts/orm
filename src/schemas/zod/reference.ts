import { z } from 'zod'

import { isTableHandle } from '@/defineTable'
import type { ReferenceOptions } from '@/schemas'
import { pinReferenceTarget } from '@/schemas/actions/referenceIdentity'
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

function actions(options?: ReferenceOptions) {
  return {
    ...(options?.onDelete === undefined ? {} : { onDelete: options.onDelete }),
    ...(options?.onUpdate === undefined ? {} : { onUpdate: options.onUpdate }),
  }
}

export function eagerReference(
  table: ReferenceTarget,
  key: string,
  options?: ReferenceOptions,
): Field {
  const { field, relation } = readTarget(table, key)
  return withReference(referenceValidator(field, key), {
    kind: 'reference',
    target: pinReferenceTarget(key)(relation),
    ...actions(options),
  })
}

export function deferredReference(
  field: Field,
  target: () => ReferenceTarget,
  key: string,
  options?: ReferenceOptions,
): Field {
  const pin = pinReferenceTarget(key)
  const intent = actions(options)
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
        metadata: Object.freeze({ kind: 'reference', target: identity, ...intent }),
        matchesDeclaration(handle) {
          const schema = handle.getSchema()
          return schema instanceof z.ZodObject && schema.shape[key] === column
        },
      }
    },
  })
}

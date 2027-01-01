import { SchemaError } from '@/utils'

import type { RelationIdentityInput } from './relation'
import { createRelationInput, sameRelationInput } from './relation'
import type { ReferenceMetadata } from './types'

type ReferenceOptions = Pick<ReferenceMetadata, 'onDelete' | 'onUpdate'>

function referenceActions(options?: ReferenceOptions): ReferenceOptions {
  return {
    ...(options?.onDelete === undefined ? {} : { onDelete: options.onDelete }),
    ...(options?.onUpdate === undefined ? {} : { onUpdate: options.onUpdate }),
  }
}

/** Preserve only the declared relation, key and referential actions. */
function referenceMetadata(
  target: ReferenceMetadata['target'],
  options?: ReferenceOptions,
): ReferenceMetadata {
  return Object.freeze({ kind: 'reference', target, ...referenceActions(options) })
}

/** A deferred declaration can be reused across graphs but cannot switch relations. */
function pinReferenceTarget(
  column: string,
): (relation: RelationIdentityInput) => ReferenceMetadata['target'] {
  let pinned: ReferenceMetadata['target'] | undefined
  return (relation: RelationIdentityInput) => {
    const snapshot = createRelationInput(relation.relation, relation.namespace)

    if (pinned) {
      if (!sameRelationInput(pinned.relation, snapshot))
        throw new SchemaError({
          message: 'Lazy reference target identity changed after resolution',
        })

      return pinned
    }

    if (snapshot.namespace) {
      for (const segment of snapshot.namespace) Object.freeze(segment)
      Object.freeze(snapshot.namespace)
    }

    pinned = Object.freeze({ relation: Object.freeze(snapshot), column })
    return pinned
  }
}

export type { ReferenceOptions }
export { referenceActions, referenceMetadata, pinReferenceTarget }

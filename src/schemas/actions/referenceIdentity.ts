import { SchemaError } from '@/utils'

import type { RelationIdentityInput } from './relation'
import { createRelationInput, sameRelationInput } from './relation'
import type { ReferenceMetadata } from './types'

/** A deferred declaration can be reused across graphs but cannot switch relations. */
export function pinReferenceTarget(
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

import { z } from 'zod'

import type { StorageFacts } from '@/storage'
import { compositeOutput, emptyOutput } from '@/storage/compositeFacts'
import type { OutputFacts } from '@/storage/facts'

import { jsonOutputFingerprint } from './jsonOutput'

function structuredFacts(
  schema: z.core.SomeType,
  bypassesChecks: boolean,
  encoded: boolean,
): OutputFacts | undefined {
  if (schema instanceof z.ZodNull)
    return {
      ...emptyOutput(),
      outputState: 'known',
      nullable: true,
      nullOnly: true,
      jsonOutputCompatible: true,
      finiteValues: [null],
    }

  const array = schema instanceof z.ZodArray || schema instanceof z.ZodTuple

  if (!array && !(schema instanceof z.ZodObject || schema instanceof z.ZodRecord))
    return undefined

  const fingerprint = jsonOutputFingerprint(schema, bypassesChecks, encoded)

  // Standalone unsafe JSON must also require both effective mapping directions.
  if (!fingerprint) return emptyOutput()

  const shape = array ? 'array' : 'object'
  return {
    ...emptyOutput(),
    outputKind: 'json',
    checkJsonParameter: true,
    outputState: 'known',
    jsonOutputCompatible: true,
    jsonShape: shape,
    defaultJsonShape: shape,
    jsonOutputFingerprint: fingerprint,
  }
}

/** Native structural proof supplements the shared branch constraints. */
function compositeFacts(
  schema: z.ZodUnion | z.ZodIntersection,
  branches: StorageFacts[],
  bypassesChecks: boolean,
  encoded: boolean,
): OutputFacts {
  const result = compositeOutput(branches, schema instanceof z.ZodIntersection)

  if (result.outputKind === 'json') {
    result.checkJsonParameter = true
    result.jsonOutputFingerprint = jsonOutputFingerprint(schema, bypassesChecks, encoded)
  }

  return result
}

export { structuredFacts, compositeFacts }

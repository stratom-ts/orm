import { z } from 'zod'

import type { StorageFacts } from '@/storage'
import { mergeSameKindFacts } from '@/storage/scalarConstraints'

import { jsonOutputFingerprint } from './jsonOutput'
import type { OutputFacts } from './scalarFacts'

function emptyOutput(): OutputFacts {
  return {
    outputKind: undefined,
    outputState: 'unsupported',
    stringConstraints: {},
    stringFormats: [],
    numberConstraints: {},
    bigintConstraints: {},
    nullable: false,
    nullOnly: false,
    jsonOutputCompatible: false,
  }
}

function structuredFacts(
  schema: z.core.SomeType,
  bypassesChecks: boolean,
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

  const fingerprint = jsonOutputFingerprint(schema, bypassesChecks)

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

function commonConstraints(
  result: OutputFacts,
  members: StorageFacts[],
  intersection: boolean,
) {
  if (intersection) {
    for (const member of members) mergeSameKindFacts(member, result)
    return
  }

  if (result.outputKind === 'string') {
    const formats = members[0].stringFormats

    if (
      members.every(
        (m) =>
          m.stringFormats.length === formats.length &&
          formats.every((f) => m.stringFormats.includes(f)),
      )
    )
      result.stringFormats = formats
  }

  if (result.outputKind === 'number') {
    const constraints = members.map((m) => m.numberConstraints)
    result.numberConstraints = {
      ...(constraints.every((c) => c.isInteger) ? { isInteger: true } : {}),
      ...(constraints.every((c) => c.isSafeInteger) ? { isSafeInteger: true } : {}),
      ...(constraints.every((c) => c.minValue !== undefined)
        ? { minValue: Math.min(...constraints.map((c) => c.minValue!)) }
        : {}),
      ...(constraints.every((c) => c.maxValue !== undefined)
        ? { maxValue: Math.max(...constraints.map((c) => c.maxValue!)) }
        : {}),
    }
  }
}

/** Preserve each storage alternative so the selected dialect decides compatibility. */
function compositeFacts(
  schema: z.ZodUnion | z.ZodIntersection,
  branches: StorageFacts[],
  bypassesChecks: boolean,
): OutputFacts {
  const intersection = schema instanceof z.ZodIntersection
  const members = branches.filter((b) => !b.nullOnly)
  const first = members.at(0)
  const outputKind =
    first && members.every((b) => b.outputKind === first.outputKind)
      ? first.outputKind
      : undefined

  const nullOnly = branches.length > 0 && !members.length
  const result: OutputFacts = {
    ...emptyOutput(),
    outputKind,
    nullOnly,
    outputState: outputKind || nullOnly ? 'known' : 'unsupported',
    composite: { kind: intersection ? 'intersection' : 'alternatives', branches },
    nullable: branches[intersection ? 'every' : 'some']((b) => b.nullable),
    jsonOutputCompatible: branches.every((branch) => branch.jsonOutputCompatible),
  }

  if (!outputKind || !first) return result

  if (outputKind === 'json') {
    result.checkJsonParameter = true
    result.jsonShape = members.every((b) => b.jsonShape === first.jsonShape)
      ? first.jsonShape
      : 'mixed'

    if (result.jsonShape !== 'mixed') result.defaultJsonShape = result.jsonShape

    result.jsonOutputFingerprint = jsonOutputFingerprint(schema, bypassesChecks)
  }

  if (!intersection && members.every((b) => b.finiteValues))
    result.finiteValues = members.flatMap((b) => b.finiteValues!)

  commonConstraints(result, members, intersection)
  return result
}

export { emptyOutput, structuredFacts, compositeFacts }

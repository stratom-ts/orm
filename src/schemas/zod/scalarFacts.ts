import { z } from 'zod'

import type { StorageFacts, StorageStringFormat } from '@/storage'
import { mergeSameKindFacts, narrowFiniteValues } from '@/storage/scalarConstraints'
import { SchemaError } from '@/utils'

type Text = z.ZodString | z.ZodStringFormat

// Zod's built-in length checks share this predicate. A user-supplied condition
// can skip validation, and an overwrite may change the length after validation.
const lengthGuard = z.maxLength(1)._zod.def.when

function stringConstraints(field: Text): StorageFacts['stringConstraints'] {
  for (const check of field.def.checks ?? []) {
    const { check: kind, when } = check._zod.def

    if (
      ['min_length', 'max_length', 'length_equals'].includes(kind) &&
      when !== lengthGuard
    )
      return {}
  }

  const { minLength, maxLength } = field
  return {
    ...(minLength !== null && minLength > 0 && Number.isSafeInteger(minLength)
      ? { minLength }
      : {}),
    ...(maxLength !== null && maxLength > 0 && Number.isSafeInteger(maxLength)
      ? { maxLength }
      : {}),
  }
}

function numberConstraints(field: z.ZodNumber): StorageFacts['numberConstraints'] {
  if (
    (field instanceof z.ZodNumberFormat && field._zod.def.when) ||
    field.def.checks?.some((check) => check._zod.def.when)
  )
    return {}

  const integer = ['safeint', 'int32', 'uint32'].includes(field.format ?? '')
  const { minValue, maxValue } = field
  return {
    ...(integer ? { isInteger: true, isSafeInteger: true } : {}),
    ...(minValue !== null && Number.isFinite(minValue) ? { minValue } : {}),
    ...(maxValue !== null && Number.isFinite(maxValue) ? { maxValue } : {}),
  }
}

function bigintConstraints(field: z.ZodBigInt): StorageFacts['bigintConstraints'] {
  if (
    (field instanceof z.ZodBigIntFormat && field._zod.def.when) ||
    field.def.checks?.some((check) => check._zod.def.when)
  )
    return {}

  const { minValue, maxValue } = field
  return {
    ...(minValue !== null ? { minValue } : {}),
    ...(maxValue !== null ? { maxValue } : {}),
  }
}

// A custom format can reuse a built-in name, and even built-ins can override
// their pattern. Require both the native check and the native validation rule.
function stringFormat(check: z.ZodStringFormat): StorageStringFormat | undefined {
  const { pattern, when } = check._zod.def

  if (when || !pattern) return undefined

  const matches = (expected: RegExp) =>
    pattern.source === expected.source && pattern.flags === expected.flags

  if (check instanceof z.ZodUUID) {
    const { version } = check._zod.def

    if (matches(z.regexes.uuid(version ? Number(version.slice(1)) : undefined)))
      return 'uuid'
  }

  if (check instanceof z.ZodGUID && matches(z.regexes.guid)) return 'uuid'
  if (check instanceof z.ZodIPv4 && matches(z.regexes.ipv4)) return 'ipv4'
  if (check instanceof z.ZodIPv6 && matches(z.regexes.ipv6)) return 'ipv6'
  if (check instanceof z.ZodMAC && matches(z.regexes.mac())) return 'mac48'
  if (check instanceof z.ZodISODate && matches(z.regexes.date)) return 'iso_date'

  // Variable fractions and datetime zone policies cannot be represented by
  // the shared minute/second or offset-preserving formats without losing data.
  if (check instanceof z.ZodISOTime) {
    if (matches(z.regexes.time({ precision: -1 }))) return 'iso_time'
    if (matches(z.regexes.time({ precision: 0 }))) return 'iso_time_second'
  }

  return undefined
}

function stringFormats(field: Text): StorageStringFormat[] {
  const formats = new Set<StorageStringFormat>()
  for (const check of [field, ...(field.def.checks ?? [])]) {
    if (!(check instanceof z.ZodStringFormat)) continue

    const format = stringFormat(check)

    if (format) formats.add(format)
  }

  return [...formats]
}

type OutputFacts = Omit<
  StorageFacts,
  'schemaDefault' | 'allowsUndefined' | 'outputMayBeUndefined' | 'omitOnInsert'
>

function finiteFacts(
  schema: z.ZodEnum | z.ZodLiteral,
  name: string,
  bypassesChecks: boolean,
) {
  // Zod's accepted values exclude numeric enum reverse mappings.
  const values = [...schema._zod.values]

  if (values.includes(undefined))
    throw new SchemaError({
      message: 'unsupported undefined literal in Zod column "' + name + '"',
    })

  const finiteValues = values.filter((value) => value !== null)
  const kind = typeof finiteValues[0]
  const outputKind =
    (kind === 'string' || kind === 'number' || kind === 'bigint' || kind === 'boolean') &&
    finiteValues.every((value) => typeof value === kind)
      ? kind
      : undefined

  const singleton = schema instanceof z.ZodLiteral && values.length === 1
  const nullOnly = singleton && values[0] === null

  const family = {
    outputKind,
    outputState: outputKind || nullOnly ? 'known' : 'unsupported',
    nullable: values.includes(null),
    nullOnly,
    jsonOutputCompatible: values.every((value) => typeof value !== 'bigint'),
  } satisfies Partial<OutputFacts>

  // Defaults and overwrites may return a different member of the scalar family.
  if (bypassesChecks) return family

  return {
    ...family,
    finiteValues,
    ...(singleton
      ? { finiteEvidence: 'singleton', singletonValue: values[0], inputSingleton: true }
      : { finiteEvidence: 'choice', finiteSourceValues: finiteValues }),
  } satisfies Partial<OutputFacts>
}

function scalarFacts(
  schema: z.core.SomeType,
  name: string,
  bypassesChecks: boolean,
): OutputFacts | undefined {
  const common = {
    stringConstraints: {},
    stringFormats: [],
    numberConstraints: {},
    bigintConstraints: {},
    nullOnly: false,
    nullable: false,
  }

  if (schema instanceof z.ZodLiteral || schema instanceof z.ZodEnum) {
    const finite = finiteFacts(schema, name, bypassesChecks)
    return { ...common, ...finite }
  }

  if (
    !(
      schema instanceof z.ZodString ||
      schema instanceof z.ZodStringFormat ||
      schema instanceof z.ZodBoolean ||
      schema instanceof z.ZodNumber ||
      schema instanceof z.ZodBigInt ||
      schema instanceof z.ZodDate
    ) ||
    schema.def.coerce
  )
    return undefined

  const facts: OutputFacts = {
    ...common,
    outputKind: schema.type,
    outputState: 'known',
    jsonOutputCompatible: schema.type !== 'bigint' && schema.type !== 'date',
  }

  if (bypassesChecks) return facts

  if (schema instanceof z.ZodString || schema instanceof z.ZodStringFormat) {
    facts.stringConstraints = stringConstraints(schema)
    facts.stringFormats = stringFormats(schema)
  } else if (schema instanceof z.ZodNumber)
    facts.numberConstraints = numberConstraints(schema)
  else if (schema instanceof z.ZodBigInt)
    facts.bigintConstraints = bigintConstraints(schema)

  return facts
}

/** Combine consecutive validators only when both prove the same output family. */
function retainScalarFacts(
  previous: OutputFacts | undefined,
  current: OutputFacts,
): OutputFacts {
  if (!previous?.outputKind || previous.outputKind !== current.outputKind) return current

  mergeSameKindFacts(previous, current)

  if (previous.composite) {
    const { kind, branches } = previous.composite

    const narrowed = branches
      .filter((b) => !b.nullOnly)
      .map((branch) => ({
        ...branch,
        ...retainScalarFacts(branch, { ...current }),
      }))
      .filter((branch) => !branch.finiteValues || branch.finiteValues.length > 0)

    current.composite = { kind, branches: narrowed }

    if (narrowed.every((b) => b.finiteValues))
      current.finiteValues = narrowed.flatMap((b) => b.finiteValues!)

    return current
  }

  if (!previous.finiteValues && !current.finiteValues) return current

  const values =
    previous.finiteValues && current.finiteValues
      ? previous.finiteValues.filter((value) => current.finiteValues!.includes(value))
      : (previous.finiteValues ?? current.finiteValues)

  const finite = current.finiteEvidence ? current : previous
  return {
    ...current,
    inputSingleton: previous.inputSingleton,
    finiteEvidence: finite.finiteEvidence,
    singletonValue: finite.singletonValue,
    finiteSourceValues: finite.finiteSourceValues,
    finiteValues: narrowFiniteValues(values, current),
  }
}

export type { OutputFacts }
export { scalarFacts, retainScalarFacts }

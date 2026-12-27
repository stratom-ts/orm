import type { NumberConstraints } from '@/types'

import type { StorageFacts } from './facts'

type Constraints = Pick<
  StorageFacts,
  | 'outputKind'
  | 'stringConstraints'
  | 'stringFormats'
  | 'numberConstraints'
  | 'bigintConstraints'
>

/** Adds enclosing numeric constraints while retaining branch-specific facts. */
function withNumberConstraints(
  analysis: Constraints,
  outer: NumberConstraints,
): Constraints {
  const numberConstraints = { ...analysis.numberConstraints }

  if (outer.minValue !== undefined)
    numberConstraints.minValue = Math.max(
      numberConstraints.minValue ?? -Infinity,
      outer.minValue,
    )

  if (outer.maxValue !== undefined)
    numberConstraints.maxValue = Math.min(
      numberConstraints.maxValue ?? Infinity,
      outer.maxValue,
    )

  if (outer.isInteger) numberConstraints.isInteger = true
  if (outer.isSafeInteger) numberConstraints.isSafeInteger = true

  return {
    ...analysis,
    numberConstraints,
  }
}

/** Adds enclosing bigint bounds while retaining tighter branch bounds. */
function withBigintConstraints(
  analysis: Constraints,
  outer: StorageFacts['bigintConstraints'],
): Constraints {
  const bigintConstraints = { ...analysis.bigintConstraints }

  if (
    outer.minValue !== undefined &&
    (bigintConstraints.minValue === undefined ||
      outer.minValue > bigintConstraints.minValue)
  )
    bigintConstraints.minValue = outer.minValue

  if (
    outer.maxValue !== undefined &&
    (bigintConstraints.maxValue === undefined ||
      outer.maxValue < bigintConstraints.maxValue)
  )
    bigintConstraints.maxValue = outer.maxValue

  return { ...analysis, bigintConstraints }
}

/** Intersect proven scalar constraints on consecutive validation-only stages. */
function mergeSameKindFacts(result: Constraints, facts: Constraints): void {
  switch (result.outputKind) {
    case 'string': {
      const minLength = Math.max(
        result.stringConstraints.minLength ?? 0,
        facts.stringConstraints.minLength ?? 0,
      )

      const maxLength = Math.min(
        result.stringConstraints.maxLength ?? Infinity,
        facts.stringConstraints.maxLength ?? Infinity,
      )

      facts.stringConstraints = {
        ...facts.stringConstraints,
        ...(minLength > 0 ? { minLength } : {}),
        ...(maxLength < Infinity ? { maxLength } : {}),
      }
      facts.stringFormats = [
        ...new Set([...result.stringFormats, ...facts.stringFormats]),
      ]
      break
    }
    case 'number':
      facts.numberConstraints = withNumberConstraints(
        facts,
        result.numberConstraints,
      ).numberConstraints
      break
    case 'bigint':
      facts.bigintConstraints = withBigintConstraints(
        facts,
        result.bigintConstraints,
      ).bigintConstraints
      break
    case 'boolean':
    case 'date':
    case 'json':
    case undefined:
      break
  }
}

function narrowFiniteValues(
  values: readonly unknown[] | undefined,
  analysis: Constraints,
): readonly unknown[] | undefined {
  if (!values) return undefined

  const { minValue, maxValue, isInteger, isSafeInteger } = analysis.numberConstraints
  const bigint = analysis.bigintConstraints

  return values.filter((value) => {
    if (analysis.outputKind === 'number' && typeof value === 'number')
      return (
        (minValue === undefined || value >= minValue) &&
        (maxValue === undefined || value <= maxValue) &&
        (!isInteger || Number.isInteger(value)) &&
        (!isSafeInteger || Number.isSafeInteger(value))
      )

    if (analysis.outputKind === 'bigint' && typeof value === 'bigint')
      return (
        (bigint.minValue === undefined || value >= bigint.minValue) &&
        (bigint.maxValue === undefined || value <= bigint.maxValue)
      )

    return true
  })
}

export { mergeSameKindFacts, narrowFiniteValues }

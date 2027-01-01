import type { NumberConstraints } from '@/types'

import type { StorageFacts, StorageOutputKind } from './facts'

/**
 * Classifies a literal output as a supported SQL primitive.
 *
 * @param value - Runtime value to validate, normalize, or map.
 *
 * @returns The primitive output kind, or undefined when the value has no supported kind.
 */
function primitiveOutputKind(value: unknown): StorageOutputKind | undefined {
  if (typeof value === 'string') return 'string'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'bigint') return 'bigint'
  if (typeof value === 'boolean') return 'boolean'

  return undefined
}

/**
 * Finds the shared primitive kind of a union's alternatives.
 *
 * @param options - Configuration and dependencies for this operation.
 *
 * @returns The shared output kind, or undefined when branches disagree or are
 *   unsupported.
 */
function homogeneousOutputKind(
  options: readonly unknown[] | undefined,
): StorageOutputKind | undefined {
  if (!options || options.length === 0) return undefined

  const kind = primitiveOutputKind(options[0])

  if (!kind || !options.every((value) => primitiveOutputKind(value) === kind))
    return undefined

  return kind
}

type Constraints = Pick<
  StorageFacts,
  | 'outputKind'
  | 'stringConstraints'
  | 'stringFormats'
  | 'numberConstraints'
  | 'bigintConstraints'
>

/** Adds enclosing numeric constraints while retaining branch-specific facts. */
function withNumberConstraints<T extends Constraints>(
  analysis: T,
  outer: NumberConstraints,
): T {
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
function withBigintConstraints<T extends Constraints>(
  analysis: T,
  outer: StorageFacts['bigintConstraints'],
): T {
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

/** Preserve the common choices that satisfy the merged bounds. */
function intersectFiniteValues(
  previous: Pick<StorageFacts, 'finiteValues'>,
  current: Constraints & Pick<StorageFacts, 'finiteValues'>,
): readonly unknown[] | undefined {
  const left = previous.finiteValues
  const right = current.finiteValues
  const values =
    left && right ? left.filter((value) => right.includes(value)) : (left ?? right)

  return narrowFiniteValues(values, current)
}

export {
  withNumberConstraints,
  withBigintConstraints,
  intersectFiniteValues,
  primitiveOutputKind,
  homogeneousOutputKind,
  mergeSameKindFacts,
  narrowFiniteValues,
}

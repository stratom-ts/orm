import { SchemaError } from '@/utils'

import type { OutputFacts, StorageFacts } from './facts'
import { intersectFiniteValues, mergeSameKindFacts } from './scalarConstraints'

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

function onlyNull(branch: StorageFacts): StorageFacts {
  return { ...branch, nullOnly: true, outputKind: undefined, finiteValues: [null] }
}

/** Finite intersection members must all accept the same value. */
function intersectChoices(branches: StorageFacts[]): StorageFacts[] {
  const choices = branches.flatMap((branch) =>
    branch.finiteValues ? [branch.finiteValues] : [],
  )

  if (choices.length === 0) return branches

  const common = choices.reduce((values, options) => {
    const allowed = new Set(options)
    return values.filter((value) => allowed.has(value))
  })

  if (!common.length)
    return branches.every((branch) => branch.nullable) ? branches.map(onlyNull) : []

  // A later bound applies to the intersection's common values, including on a
  // broader member that supplied no choices of its own.
  return branches.map((branch) => ({ ...branch, finiteValues: common }))
}

/** A union can lose a choice. An intersection needs every member to succeed. */
function reachableBranches(
  branches: StorageFacts[],
  intersection: boolean,
): StorageFacts[] {
  if (intersection) return intersectChoices(branches)

  return branches.flatMap((branch) => {
    if (branch.nullOnly || branch.finiteValues?.length !== 0) return [branch]

    return branch.nullable ? [onlyNull(branch)] : []
  })
}

/** Preserve each storage alternative so the selected dialect decides compatibility. */
function compositeOutput(options: StorageFacts[], intersection: boolean): OutputFacts {
  const branches = reachableBranches(options, intersection)

  // Keep the family of an exhausted pipeline so a later same-kind validator
  // cannot revive it by erasing its empty finite evidence.
  const members = (branches.length ? branches : options).filter((b) => !b.nullOnly)
  const first = members.at(0)
  const outputKind =
    first && members.every((b) => b.outputKind === first.outputKind)
      ? first.outputKind
      : undefined

  if (!branches.length)
    return {
      ...emptyOutput(),
      outputKind,
      composite: { kind: intersection ? 'intersection' : 'alternatives', branches },
      finiteValues: [],
    }

  const nullOnly = branches.length > 0 && !members.length
  const result: OutputFacts = {
    ...emptyOutput(),
    outputKind,
    nullOnly,
    outputState: branches.some((branch) => branch.outputState === 'unresolved')
      ? 'unresolved'
      : outputKind || nullOnly
        ? 'known'
        : 'unsupported',
    composite: { kind: intersection ? 'intersection' : 'alternatives', branches },
    nullable: branches[intersection ? 'every' : 'some']((b) => b.nullable),
    jsonOutputCompatible: branches.every((branch) => branch.jsonOutputCompatible),
  }

  if (!outputKind || !first) return result

  if (outputKind === 'json') {
    result.jsonShape = members.every((b) => b.jsonShape === first.jsonShape)
      ? first.jsonShape
      : 'mixed'

    if (result.jsonShape !== 'mixed') result.defaultJsonShape = result.jsonShape
  }

  if (members.every((b) => b.finiteValues))
    result.finiteValues = [...new Set(members.flatMap((b) => b.finiteValues!))]

  commonConstraints(result, members, intersection)
  return result
}

/** Combine consecutive validators only when both prove the same output family. */
function retainScalarFacts(
  previous: OutputFacts | undefined,
  current: OutputFacts,
  budget = { remaining: 4096 },
): OutputFacts {
  // Consecutive alternatives can multiply the retained branch tree at each stage.
  if (--budget.remaining < 0)
    throw new SchemaError({
      message: 'Composite pipeline exceeds the schema analysis limit',
    })

  if (!previous?.outputKind || previous.outputKind !== current.outputKind) return current

  // A later union or intersection checks every surviving output against
  // each new member. Preserve their individual evidence before combining.
  if (current.composite) {
    const { kind, branches } = current.composite
    const members = branches.map((branch) => ({
      ...branch,
      ...retainScalarFacts(previous, { ...branch }, budget),
    }))

    return { ...current, ...compositeOutput(members, kind === 'intersection') }
  }

  mergeSameKindFacts(previous, current)

  if (previous.composite) {
    const { kind, branches } = previous.composite

    const retained = branches
      .filter((b) => !b.nullOnly)
      .map((branch) => ({
        ...branch,
        ...retainScalarFacts(branch, { ...current }, budget),
      }))

    const narrowed = reachableBranches(retained, kind === 'intersection')
    current.composite = { kind, branches: narrowed }

    if (narrowed.every((b) => b.finiteValues))
      current.finiteValues = [...new Set(narrowed.flatMap((b) => b.finiteValues!))]

    return current
  }

  if (!previous.finiteValues && !current.finiteValues) return current

  const finite = current.finiteEvidence ? current : previous
  return {
    ...current,
    inputSingleton: previous.inputSingleton,
    finiteEvidence: finite.finiteEvidence,
    singletonValue: finite.singletonValue,
    finiteSourceValues: finite.finiteSourceValues,
    finiteValues: intersectFiniteValues(previous, current),
  }
}

export { emptyOutput, compositeOutput, retainScalarFacts }

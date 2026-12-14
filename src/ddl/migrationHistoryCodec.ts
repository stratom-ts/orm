import { createHash } from 'node:crypto'
import {
  array,
  boolean,
  isoTimestamp,
  literal,
  minValue,
  number,
  optional,
  picklist,
  pipe,
  safeInteger,
  safeParse,
  strictObject,
  string,
  variant,
} from 'valibot'

import type { Dialect } from '@/dialects/types'
import type { StoredRun } from '@/migrations/history/storage'
import {
  MigrationError,
  attemptSync,
  isErrorTag,
  migrationExecutionStages,
} from '@/utils/error'

import { snapshotDefault } from './desiredSchemaSnapshot'
import {
  action,
  databaseDefault,
  desiredSchemaChecksum,
  identifier,
  parseDesiredSchemaSnapshot,
  relation,
  resolvedNamespace,
  serializeDesiredSchemaSnapshot,
} from './desiredSchemaSnapshotCodec'
import type { DesiredSchemaSnapshot } from './desiredSchemaSnapshotTypes'
import type {
  MigrationHistory,
  MigrationHistoryPlan,
  MigrationHistoryRequest,
  MigrationHistoryRun,
} from './migrationHistoryTypes'
import type { MigrationPlan } from './migrationPlan'
import type {
  MigrationHistoryCompletion,
  MigrationHistoryProgress,
  MigrationProgram,
} from './migrationProgram'

const namespaceTarget = strictObject({
  kind: literal('namespace'),
  namespace: resolvedNamespace,
})

const relationTarget = strictObject({ kind: literal('relation'), relation })
const columnTarget = strictObject({
  kind: literal('column'),
  relation,
  column: identifier,
})

const indexTarget = strictObject({ kind: literal('index'), relation, index: identifier })
const target = variant('kind', [
  namespaceTarget,
  relationTarget,
  columnTarget,
  indexTarget,
])

// Statements, default SQL and native diagnostics have no representation in this format.
const step = variant('kind', [
  strictObject({ kind: literal('ensure_namespace'), target: namespaceTarget }),
  strictObject({ kind: literal('create_table'), target: relationTarget }),
  strictObject({ kind: literal('drop_table'), target: relationTarget }),
  strictObject({
    kind: literal('rename_column'),
    target: columnTarget,
    from: identifier,
  }),
  strictObject({
    kind: literal('add_column'),
    target: columnTarget,
    dataType: string(),
    notNull: boolean(),
    unique: optional(boolean()),
    databaseDefault: optional(databaseDefault),
    generated: optional(picklist(['always', 'byDefault'])),
    autoIncrement: optional(boolean()),
  }),
  strictObject({
    kind: literal('alter_column_type'),
    target: columnTarget,
    dataType: string(),
  }),
  strictObject({
    kind: literal('add_foreign_key'),
    target: columnTarget,
    references: strictObject({
      relation,
      column: identifier,
      onDelete: optional(action),
      onUpdate: optional(action),
    }),
  }),
  strictObject({ kind: literal('add_unique_constraint'), target: columnTarget }),
  strictObject({ kind: literal('drop_column'), target: columnTarget }),
  strictObject({ kind: literal('set_not_null'), target: columnTarget }),
  strictObject({ kind: literal('drop_not_null'), target: columnTarget }),
  strictObject({
    kind: literal('create_index'),
    target: indexTarget,
    columns: array(identifier),
    unique: boolean(),
  }),
  strictObject({ kind: literal('drop_index'), target: indexTarget }),
])

const position = pipe(number(), safeInteger(), minValue(0))
const timestamp = pipe(string(), isoTimestamp())
const planSchema = strictObject({ steps: array(step) })
const requestSchema = strictObject({
  formatVersion: literal(1),
  startedAt: timestamp,
  policy: picklist(['default', 'sync', 'expand-only']),
  concurrentIndexes: boolean(),
  allowPartialApplication: boolean(),
  snapshot: string(),
  desiredChecksum: string(),
  plan: planSchema,
  planChecksum: string(),
  atomicity: picklist(['plan-atomic', 'statement-atomic', 'non-atomic']),
  actions: array(
    strictObject({
      target: optional(target),
      repair: optional(picklist(['drop', 'create'])),
      sourceStepIndexes: array(position),
      transaction: picklist(['required', 'allowed', 'forbidden']),
    }),
  ),
})

const evidence = {
  completedActions: optional(array(position)),
  rolledBackActions: optional(array(position)),
  uncertainActions: optional(array(position)),
  recovery: optional(
    strictObject({
      target: indexTarget,
      operation: picklist(['create', 'drop']),
      status: picklist(['possibleResidue', 'unknown']),
      observedValidity: optional(picklist(['absent', 'valid', 'invalid'])),
      requires: literal('inspectAndReplan'),
      repairPermission: literal('repairInvalidIndex'),
    }),
  ),
}

const progressSchema = strictObject({ recordedAt: timestamp, ...evidence })
const completionSchema = variant('verified', [
  strictObject({
    finishedAt: timestamp,
    ...evidence,
    verified: literal(true),
    outcome: picklist(['applied', 'unchanged']),
  }),
  strictObject({
    finishedAt: timestamp,
    ...evidence,
    verified: literal(false),
    outcome: picklist(['applied', 'unchanged', 'rolledBack', 'partial', 'unknown']),
    stage: picklist(migrationExecutionStages),
    actionIndex: optional(position),
  }),
])

function planChecksum(plan: MigrationHistoryPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex')
}

/** Hash the canonical redacted semantic plan independently of the desired schema. */
function projectHistoryPlan(plan: MigrationPlan): MigrationHistoryPlan {
  const steps = plan.steps.map((item) => {
    if (item.kind !== 'add_column' || !item.databaseDefault) return item

    return { ...item, databaseDefault: snapshotDefault(item.databaseDefault) }
  })

  return checked(safeParse(planSchema, { steps }))
}

function checked<T>(result: { success: true; output: T } | { success: false }): T {
  if (!result.success)
    throw new MigrationError({
      message: 'Invalid migration history evidence',
      stage: 'history',
    })

  return result.output
}

type Provenance = Pick<
  MigrationHistoryRequest,
  'policy' | 'concurrentIndexes' | 'allowPartialApplication' | 'startedAt'
>

function encodeRequest(
  snapshot: DesiredSchemaSnapshot,
  semantic: MigrationPlan,
  program: MigrationProgram,
  provenance: Provenance,
): string {
  const plan = projectHistoryPlan(semantic)
  const request = {
    formatVersion: 1,
    ...provenance,
    snapshot: serializeDesiredSchemaSnapshot(snapshot),
    desiredChecksum: desiredSchemaChecksum(snapshot),
    plan,
    planChecksum: planChecksum(plan),
    atomicity: program.atomicity,
    actions: program.actions.map(
      ({ target, repair, sourceStepIndexes, transaction }) => ({
        ...(target ? { target } : {}),
        ...(repair ? { repair } : {}),
        sourceStepIndexes,
        transaction,
      }),
    ),
  }

  return JSON.stringify(checked(safeParse(requestSchema, request)))
}

function encodeProgress(facts: MigrationHistoryProgress): string {
  return JSON.stringify(
    checked(
      safeParse(progressSchema, { ...facts, recordedAt: new Date().toISOString() }),
    ),
  )
}

function encodeCompletion(
  facts: MigrationHistoryCompletion,
  actionCount: number,
): string {
  const completion = checked(
    safeParse(completionSchema, { ...facts, finishedAt: new Date().toISOString() }),
  )

  if (!validCompletion(completion, actionCount))
    throw new MigrationError({
      message: 'Inconsistent migration history completion',
      stage: 'history',
    })

  return JSON.stringify(completion)
}

function validEvidence(facts: MigrationHistoryProgress, count: number): boolean {
  const indexes = [
    ...(facts.completedActions ?? []),
    ...(facts.rolledBackActions ?? []),
    ...(facts.uncertainActions ?? []),
  ]

  return (
    indexes.every((index) => index < count) && new Set(indexes).size === indexes.length
  )
}

function validRun(
  { request, progress, completion }: MigrationHistoryRun,
  dialect: Dialect,
): boolean {
  const { actions, plan, snapshot } = request
  const sameDialect = snapshot.dialect === dialect.id

  if (
    !sameDialect ||
    desiredSchemaChecksum(snapshot) !== request.desiredChecksum ||
    planChecksum(plan) !== request.planChecksum
  )
    return false

  if (
    actions.some(({ sourceStepIndexes }) =>
      sourceStepIndexes.some((index) => index >= plan.steps.length),
    )
  )
    return false

  for (const item of plan.steps) {
    if ('dataType' in item && !dialect.schema.snapshotDataType?.(item.dataType))
      return false
  }

  if (progress && !validEvidence(progress, actions.length)) return false

  return !completion || validCompletion(completion, actions.length)
}

function validCompletion(completion: MigrationHistoryCompletion, count: number): boolean {
  if (
    !validEvidence(completion, count) ||
    (completion.actionIndex !== undefined && completion.actionIndex >= count)
  )
    return false

  if (!completion.verified) {
    if (completion.outcome === 'rolledBack' || completion.outcome === 'unchanged')
      return (
        Boolean(completion.rolledBackActions?.length) ===
          (completion.outcome === 'rolledBack') &&
        !completion.completedActions?.length &&
        !completion.uncertainActions?.length &&
        !completion.recovery
      )

    return true
  }

  return (
    !completion.recovery &&
    completion.outcome === (count ? 'applied' : 'unchanged') &&
    completion.completedActions?.length === count
  )
}

function unsupportedVersion(input: unknown): boolean {
  return (
    !!input &&
    typeof input === 'object' &&
    'formatVersion' in input &&
    typeof input.formatVersion === 'number' &&
    input.formatVersion !== 1
  )
}

/** No fallback through a corrupted or unsupported newer record. */
function decodeRun(
  row: StoredRun,
  dialect: Dialect,
): MigrationHistoryRun | 'format' | 'invalidRecord' {
  const raw: unknown = JSON.parse(row.request)

  if (unsupportedVersion(raw)) return 'format'

  const request = safeParse(requestSchema, raw)

  if (!request.success || JSON.stringify(request.output) !== row.request)
    return 'invalidRecord'

  const snapshot = decodeSnapshot(request.output.snapshot)

  if (snapshot === 'format') return snapshot

  const progress =
    row.progress === null ? null : safeParse(progressSchema, JSON.parse(row.progress))

  const completion =
    row.completion === null
      ? null
      : safeParse(completionSchema, JSON.parse(row.completion))

  if (progress && (!progress.success || JSON.stringify(progress.output) !== row.progress))
    return 'invalidRecord'

  if (
    completion &&
    (!completion.success || JSON.stringify(completion.output) !== row.completion)
  )
    return 'invalidRecord'

  const run = {
    runId: row.runId,
    ordinal: row.ordinal,
    request: { ...request.output, snapshot },
    progress: progress?.output ?? null,
    completion: completion?.output ?? null,
  }

  return validRun(run, dialect) ? run : 'invalidRecord'
}

function decodeSnapshot(text: string): DesiredSchemaSnapshot | 'format' {
  try {
    return parseDesiredSchemaSnapshot(text)
  } catch (cause) {
    if (isErrorTag(cause, 'SchemaError') && unsupportedVersion(JSON.parse(text)))
      return 'format'

    throw cause
  }
}

function invalidDocument(cause: unknown): boolean {
  return (
    cause instanceof SyntaxError ||
    isErrorTag(cause, 'SchemaError') ||
    (isErrorTag(cause, 'MigrationError') && !cause.defect)
  )
}

function decodeHistory(rows: readonly StoredRun[], dialect: Dialect): MigrationHistory {
  const runs: MigrationHistoryRun[] = []
  for (const row of rows) {
    const parsed = attemptSync(() => decodeRun(row, dialect))

    if (!parsed.ok && !invalidDocument(parsed.error)) throw parsed.error
    if (!parsed.ok) return { state: 'unavailable', reason: 'invalidRecord' }

    const run = parsed.value

    if (run === 'format') return { state: 'incompatible', reason: run }
    if (run === 'invalidRecord') return { state: 'unavailable', reason: run }

    runs.push(run)
  }

  return { state: 'ready', runs }
}

export { encodeRequest, encodeProgress, encodeCompletion, decodeHistory }

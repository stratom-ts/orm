import type {
  DesiredSchemaCompatibility,
  DesiredSchemaSnapshot,
  DesiredSchemaSnapshotDefault,
} from './desiredSchemaSnapshotTypes'
import type { MigrationPolicyProfile } from './migrate'
import type { MigrationStep } from './migrationPlan'
import type {
  MigrationAction,
  MigrationAtomicity,
  MigrationHistoryCompletion,
  MigrationHistoryProgress,
} from './migrationProgram'

type AddColumn = Extract<MigrationStep, { kind: 'add_column' }>

/** History preserves semantic intent, with only value-free database defaults. */
type MigrationHistoryPlan = Readonly<{
  steps: readonly (
    | Exclude<MigrationStep, AddColumn>
    | (Omit<AddColumn, 'databaseDefault'> & {
        readonly databaseDefault?: DesiredSchemaSnapshotDefault
      })
  )[]
}>

type MigrationHistoryRequest = Readonly<{
  formatVersion: 1
  startedAt: string
  policy: MigrationPolicyProfile | 'default'
  concurrentIndexes: boolean
  allowPartialApplication: boolean
  snapshot: DesiredSchemaSnapshot
  desiredChecksum: string
  plan: MigrationHistoryPlan
  planChecksum: string
  atomicity: MigrationAtomicity
  actions: readonly Omit<MigrationAction, 'statements'>[]
}>

/** A null completion leaves the effect uncertain even when progress was recorded. */
type MigrationHistoryRun = Readonly<{
  ordinal: string
  runId: string
  request: MigrationHistoryRequest
  progress: (MigrationHistoryProgress & { readonly recordedAt: string }) | null
  completion: (MigrationHistoryCompletion & { readonly finishedAt: string }) | null
}>

type HistoryUnavailable =
  | Readonly<{ state: 'disabled' | 'missing' }>
  | Readonly<{
      state: 'unavailable'
      reason: 'collision' | 'invalidRecord' | 'namespaceContext'
    }>
  | Readonly<{ state: 'incompatible'; reason: 'storage' | 'format' }>

type MigrationHistory =
  | HistoryUnavailable
  | Readonly<{ state: 'ready'; runs: readonly MigrationHistoryRun[] }>

type MigrationBaseline =
  | HistoryUnavailable
  | Readonly<{
      state: 'incompatible'
      reason: 'scope'
      runId: string
      compatibility: DesiredSchemaCompatibility
      intervening: readonly MigrationHistoryRun[]
    }>
  | Readonly<{
      state: 'verified'
      baseline: MigrationHistoryRun
      compatibility: DesiredSchemaCompatibility
      intervening: readonly MigrationHistoryRun[]
    }>
  | Readonly<{
      state: 'uncertain'
      baseline: MigrationHistoryRun
      compatibility: DesiredSchemaCompatibility
      intervening: readonly MigrationHistoryRun[]
    }>
  | Readonly<{
      state: 'uncertain'
      baseline: null
      compatibility: null
      intervening: readonly MigrationHistoryRun[]
    }>

export type {
  MigrationHistoryPlan,
  MigrationHistoryRequest,
  MigrationHistoryProgress,
  MigrationHistoryCompletion,
  MigrationHistoryRun,
  MigrationHistory,
  MigrationBaseline,
}

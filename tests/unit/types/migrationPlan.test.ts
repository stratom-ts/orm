import { describe, expectTypeOf, it } from 'vitest'

import type {
  CanonicalIdentifier,
  CanonicalNamespaceSegment,
  CanonicalRelationIdentity,
  LoweredDatabaseDefault,
  MigrateBuilder,
  MigrationColumnReference,
  MigrationColumnTarget,
  MigrationDryRun,
  MigrationDryRunAction,
  MigrationDryRunStatement,
  MigrationIndexTarget,
  MigrationNamespaceTarget,
  MigrationPlan,
  // @ts-expect-error MigrationPreview was replaced by MigrationDryRun.
  MigrationPreview,
  // @ts-expect-error MigrationPreviewAction was replaced by MigrationDryRunAction.
  MigrationPreviewAction,
  // @ts-expect-error MigrationPreviewStatement was replaced by MigrationDryRunStatement.
  MigrationPreviewStatement,
  MigrationRelationTarget,
  MigrationStep,
  MigrationTarget,
} from '@/index'

type ExpectedNamespaceTarget = Readonly<{
  kind: 'namespace'
  namespace: readonly CanonicalNamespaceSegment[]
}>

type ExpectedRelationTarget = Readonly<{
  kind: 'relation'
  relation: CanonicalRelationIdentity
}>

type ExpectedColumnTarget = Readonly<{
  kind: 'column'
  relation: CanonicalRelationIdentity
  column: CanonicalIdentifier
}>

type ExpectedIndexTarget = Readonly<{
  kind: 'index'
  relation: CanonicalRelationIdentity
  index: CanonicalIdentifier
}>

type ExpectedReference = Readonly<{
  relation: CanonicalRelationIdentity
  column: CanonicalIdentifier
  onDelete?: string
  onUpdate?: string
}>

type ExpectedMigrationStep =
  | Readonly<{
      kind: 'rename_column'
      target: MigrationColumnTarget
      from: CanonicalIdentifier
    }>
  | Readonly<{ kind: 'ensure_namespace'; target: ExpectedNamespaceTarget }>
  | Readonly<{ kind: 'create_table'; target: ExpectedRelationTarget }>
  | Readonly<{
      kind: 'add_column'
      target: ExpectedColumnTarget
      dataType: string
      notNull: boolean
      unique?: boolean
      databaseDefault?: LoweredDatabaseDefault
      generated?: 'always' | 'byDefault'
      autoIncrement?: boolean
    }>
  | Readonly<{
      kind: 'alter_column_type'
      target: ExpectedColumnTarget
      dataType: string
    }>
  | Readonly<{
      kind: 'add_foreign_key'
      target: ExpectedColumnTarget
      references: ExpectedReference
    }>
  | Readonly<{ kind: 'add_unique_constraint'; target: ExpectedColumnTarget }>
  | Readonly<{ kind: 'set_not_null'; target: ExpectedColumnTarget }>
  | Readonly<{ kind: 'drop_not_null'; target: ExpectedColumnTarget }>
  | Readonly<{
      kind: 'create_index'
      target: ExpectedIndexTarget
      columns: readonly CanonicalIdentifier[]
      unique: boolean
    }>
  | Readonly<{ kind: 'drop_column'; target: ExpectedColumnTarget }>
  | Readonly<{ kind: 'drop_table'; target: ExpectedRelationTarget }>
  | Readonly<{ kind: 'drop_index'; target: ExpectedIndexTarget }>

describe('public Migration Plan types', () => {
  it('should name semantic planning separately from physical dry runs', () => {
    expectTypeOf<MigrateBuilder['plan']>().toEqualTypeOf<() => Promise<MigrationPlan>>()

    expectTypeOf<MigrateBuilder['dryRun']>().toEqualTypeOf<
      () => Promise<MigrationDryRun>
    >()

    expectTypeOf<MigrateBuilder>().not.toHaveProperty('preview')

    expectTypeOf<MigrationPreview>().toBeAny()

    expectTypeOf<MigrationPreviewAction>().toBeAny()

    expectTypeOf<MigrationPreviewStatement>().toBeAny()
  })

  it('should keep the descriptive plan and step shapes exact', () => {
    expectTypeOf<MigrationPlan>().toEqualTypeOf<
      Readonly<{ steps: readonly MigrationStep[] }>
    >()

    expectTypeOf<MigrationStep>().toEqualTypeOf<ExpectedMigrationStep>()

    expectTypeOf<Extract<MigrationStep, { kind: 'create_table' }>>().toEqualTypeOf<
      Readonly<{ kind: 'create_table'; target: ExpectedRelationTarget }>
    >()
  })
})

describe('public Migration Plan types: keeps the preview grouped and non-executable', () => {
  it('should keep the preview grouped and non-executable', () => {
    // @ts-expect-error The old unconditional column-drop permission is removed.
    const legacyPermission: Parameters<MigrateBuilder['allow']>[number] = 'dropColumn'
    expectTypeOf(legacyPermission).toEqualTypeOf<
      Parameters<MigrateBuilder['allow']>[number]
    >()

    expectTypeOf<MigrationDryRunStatement>().toEqualTypeOf<
      Readonly<{ sql: string; params: readonly '[REDACTED]'[] }>
    >()

    expectTypeOf<MigrationDryRunAction>().toEqualTypeOf<
      Readonly<{
        target?: MigrationTarget
        repair?: 'drop' | 'create'
        sourceStepIndexes: readonly number[]
        transaction: 'required' | 'allowed' | 'forbidden'
        statements: readonly MigrationDryRunStatement[]
      }>
    >()

    expectTypeOf<MigrationDryRun['atomicity']>().toEqualTypeOf<
      'plan-atomic' | 'statement-atomic' | 'non-atomic'
    >()

    expectTypeOf<MigrationDryRun['actions']>().toEqualTypeOf<
      readonly MigrationDryRunAction[]
    >()

    expectTypeOf<
      Extract<
        MigrationDryRun['preconditions'][number],
        { kind: 'column_has_no_nulls' }
      >['relation']
    >().toEqualTypeOf<CanonicalRelationIdentity>()

    expectTypeOf<MigrationDryRunStatement>().not.toHaveProperty('assertSession')
    expectTypeOf<MigrationPlan>().not.toHaveProperty('sql')
    expectTypeOf<MigrationStep>().not.toHaveProperty('sql')
  })
})

describe('public Migration Plan types: addresses every step through one exact structured target union', () => {
  it('should address every step through one exact structured target union', () => {
    expectTypeOf<MigrationNamespaceTarget>().toEqualTypeOf<ExpectedNamespaceTarget>()
    expectTypeOf<MigrationRelationTarget>().toEqualTypeOf<ExpectedRelationTarget>()
    expectTypeOf<MigrationColumnTarget>().toEqualTypeOf<ExpectedColumnTarget>()
    expectTypeOf<MigrationIndexTarget>().toEqualTypeOf<ExpectedIndexTarget>()
    expectTypeOf<MigrationColumnReference>().toEqualTypeOf<ExpectedReference>()

    expectTypeOf<MigrationTarget>().toEqualTypeOf<
      | ExpectedNamespaceTarget
      | ExpectedRelationTarget
      | ExpectedColumnTarget
      | ExpectedIndexTarget
    >()

    expectTypeOf<MigrationStep['target']>().toEqualTypeOf<MigrationTarget>()
  })
})

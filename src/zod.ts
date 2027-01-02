import { z } from 'zod'

import { buildTableHandle } from '@/defineTable'
import { createTableMetadata } from '@/schemas/actions/table'
import { deferredReference, eagerReference } from '@/schemas/zod/reference'
import { withColumnMetadata, zodTableColumns } from '@/schemas/zod/tableColumns'
import { zodWriteParser } from '@/schemas/zod/writeParser'
import { SchemaError } from '@/utils'

import type {
  NamespaceIdentifierInput,
  NativeTableHandle,
  ReferenceOptions,
  RelationForNamespace,
  TableMetadata,
  TableOptions,
} from './index.js'

import type {
  ColumnOptions as BaseColumnOptions,
  CompatibleReference,
} from './providerTypes.js'

type Field =
  | z.ZodObject<z.core.$ZodLooseShape, z.core.$ZodObjectConfig>
  | z.ZodArray
  | z.ZodTuple
  | z.ZodRecord
  | z.ZodUnion
  | z.ZodIntersection
  | z.ZodString
  | z.ZodStringFormat
  | z.ZodBigInt
  | z.ZodDate
  | z.ZodLiteral
  | z.ZodEnum
  | z.ZodBoolean
  | z.ZodNumber
  | z.ZodOptional
  | z.ZodNullable
  | z.ZodDefault
  | z.ZodPrefault
  | (z.ZodType & { type: 'pipe'; in: z.core.SomeType; out: z.core.SomeType })
  | z.ZodInstanceOf

type ColumnOptions = BaseColumnOptions & ({ storage?: 'native' } | { storage: z.ZodType })

type IncompatibleCodec<S extends Field, C extends z.ZodType> = C extends z.ZodType
  ? [NonNullable<z.output<S>>] extends [NonNullable<z.output<C>>]
    ? [NonNullable<z.output<C>>] extends [NonNullable<z.output<S>>]
      ? never
      : C
    : C
  : never

declare const columnMetadata: unique symbol

// Keep the native schema so re-annotation replaces the previous options
// without stripping Zod's polymorphic methods.
type NativeField<S extends Field> = S extends {
  readonly [columnMetadata]: { field: infer F extends Field }
}
  ? F
  : S

type Column<S extends Field, O extends ColumnOptions> = NativeField<S> & {
  readonly [columnMetadata]: {
    field: NativeField<S>
    options: O & { kind: 'column' }
  }
}

/** Attach storage and write options to a fresh schema without affecting other uses. */
function column<
  S extends Field,
  const O extends BaseColumnOptions & { storage?: 'native' },
>(field: S, options: O): Column<S, O>
function column<S extends Field, const O extends ColumnOptions & { storage: z.ZodType }>(
  field: S,
  options: O &
    ([IncompatibleCodec<NoInfer<S>, O['storage']>] extends [never] ? unknown : never),
): Column<S, O>

function column(field: Field, options: ColumnOptions): Field {
  return withColumnMetadata(field, options)
}

type Shape = Record<string, Field>

/** A narrow callback return type breaks inference cycles between table initializers. */
type ReferenceTarget<S extends Shape = Shape> = {
  getSchema(): { shape: S }
  getTableMetadata(): TableMetadata
}

type TargetFields<T extends ReferenceTarget> = ReturnType<T['getSchema']>['shape']

type RequiredValidator<S> = S extends {
  type: 'optional' | 'nullable' | 'default' | 'prefault'
  unwrap(): infer Inner
}
  ? RequiredValidator<Inner>
  : S

/** The target field's storage options belong only to its original table. */
type ReferenceField<S extends Field> = NativeField<S> & {
  readonly [columnMetadata]: { field: NativeField<S>; options: undefined }
}

type EagerField<T> =
  RequiredValidator<T> extends infer S extends Field ? ReferenceField<S> : never

/** Borrow a target validator, or supply a local validator and resolve the target later. */
function reference<T extends ReferenceTarget, K extends keyof TargetFields<T> & string>(
  target: T,
  key: K,
  options?: ReferenceOptions,
): EagerField<TargetFields<T>[K]>
function reference<
  S extends Field,
  T extends ReferenceTarget,
  K extends keyof TargetFields<T> & string,
>(
  field: S,
  target: () => T,
  key: K &
    CompatibleReference<
      z.input<S>,
      z.output<S>,
      z.input<TargetFields<T>[K]>,
      z.output<TargetFields<T>[K]>
    >,
  options?: ReferenceOptions,
): S

function reference(
  fieldOrTarget: Field | ReferenceTarget,
  keyOrTarget: string | (() => ReferenceTarget),
  optionsOrKey?: ReferenceOptions | string,
  options?: ReferenceOptions,
): unknown {
  return typeof keyOrTarget === 'function'
    ? deferredReference(
        fieldOrTarget as Field,
        keyOrTarget,
        optionsOrKey as string,
        options,
      )
    : eagerReference(
        fieldOrTarget as ReferenceTarget,
        keyOrTarget,
        optionsOrKey as ReferenceOptions | undefined,
      )
}

type KeyKind<T> = [T] extends [string]
  ? true
  : [T] extends [number]
    ? true
    : [T] extends [bigint]
      ? true
      : false

type PrimaryKey<S extends Shape> = {
  [K in keyof S]: KeyKind<Exclude<z.output<S[K]>, undefined>> extends true ? K : never
}[keyof S] &
  string

type MetadataOf<S> = S extends { readonly [columnMetadata]: { options: infer M } }
  ? M
  : S extends z.ZodOptional | z.ZodDefault | z.ZodPrefault | z.ZodNullable
    ? MetadataOf<ReturnType<S['unwrap']>>
    : S extends { in: infer I; out: infer O }
      ? MetadataOf<I> extends undefined
        ? MetadataOf<O>
        : MetadataOf<I>
      : undefined

type ZodColumns<S extends Shape> = {
  [K in keyof S]: {
    input: z.input<S[K]>
    output: z.output<S[K]>
    nullable: null extends z.output<S[K]> ? true : false
    optional: undefined extends z.input<S[K]> ? true : false
    metadata: MetadataOf<S[K]>
  }
}

function assertTableShape(schema: z.ZodObject) {
  const raw = z.core.util.rawShape(schema.def)

  if (
    !raw ||
    Reflect.ownKeys(raw).some(
      (key) =>
        typeof key !== 'string' ||
        !('value' in Object.getOwnPropertyDescriptor(raw, key)!),
    )
  )
    throw new SchemaError({
      message: 'Zod tables require ordinary string fields without getters',
    })
}

/** Define a table from native Zod fields. Validation runs on the columns of each write. */
function defineTable<
  const Name extends string,
  S extends Shape,
  const Namespace extends readonly NamespaceIdentifierInput[] | undefined = undefined,
>(
  name: Name,
  columns: S | z.ZodObject<S>,
  options: Omit<TableOptions<S, Namespace>, 'primaryKey'> & {
    primaryKey: PrimaryKey<S> | readonly PrimaryKey<S>[]
  },
): NativeTableHandle<
  z.ZodObject<S>,
  Name,
  ZodColumns<S>,
  RelationForNamespace<Name, Namespace>
> {
  if (
    (columns as unknown) === null ||
    typeof columns !== 'object' ||
    (columns instanceof z.ZodType && !(columns instanceof z.ZodObject))
  )
    throw new SchemaError({ message: 'expected a Zod object or a shape' })

  const schema = columns instanceof z.ZodObject ? columns : z.object(columns)

  if (schema.def.checks?.length || schema.def.catchall)
    throw new SchemaError({
      message:
        'Zod tables require plain objects without object-level refinements or catchalls',
    })

  assertTableShape(schema)

  const metadata = createTableMetadata({ name, ...options })
  const fields = zodTableColumns(schema.shape, options.primaryKey)
  return buildTableHandle(
    schema,
    metadata,
    fields,
    zodWriteParser(schema.shape, fields),
  ) as NativeTableHandle<
    z.ZodObject<S>,
    Name,
    ZodColumns<S>,
    RelationForNamespace<Name, Namespace>
  >
}

export type {
  Field,
  Column,
  ColumnOptions,
  ReferenceField,
  ReferenceOptions,
  ReferenceTarget,
}
export { column, defineTable, reference }

# Column types and value mapping

[Documentation](README.md) | [Quick start](../README.md#quick-start)

## Inferring column types from the schema

Schema construction records logical Valibot value intent; it does not import a
dialect or infer a physical type. During migration, the selected adapter lowers
the complete registered graph and infers physical storage from the Valibot schema.
PostgreSQL and SQLite use their own type and mapping rules, including length and
range refinements. This example shows PostgreSQL storage:

```typescript
import { defineTable } from '@stratom/orm'
import {
  boolean,
  date,
  integer,
  maxLength,
  maxValue,
  minValue,
  nullable,
  number,
  pipe,
  string,
  uuid,
} from 'valibot'

const Event = defineTable(
  'events',
  {
    id: pipe(string(), maxLength(36)), // → varchar(36)
    title: pipe(string(), maxLength(120)), // → varchar(120)
    description: string(), // → text
    attendees: pipe(number(), integer(), minValue(0), maxValue(100000)), // → integer
    isPublic: boolean(), // → boolean
    startsAt: date(), // → timestamptz
    endedAt: nullable(date()), // → timestamptz, NULL allowed
  },
  { primaryKey: 'id' },
)
```

The row type is inferred too — `InferSelect<typeof Event>` gives
`{ id: string; title: string; description: string; attendees: number; isPublic: boolean; startsAt: Date; endedAt: Date | null }`.

For a PostgreSQL UUID primary key, validate the string with `uuid()`.
Set `DATABASE_URL` to a PostgreSQL database with no existing `users` table for this standalone example:

```typescript
import { createDatabase, defineTable } from '@stratom/orm'
import postgresql from 'db0/connectors/postgresql'
import { pipe, string, uuid } from 'valibot'

const User = defineTable('users', { id: pipe(string(), uuid()) }, { primaryKey: 'id' })
const db = createDatabase({
  connector: postgresql({ url: process.env.DATABASE_URL! }),
  schemas: [User],
})

try {
  await db.migrate().execute()
  await db.insert(User).values({ id: crypto.randomUUID() }).execute()
} finally {
  await db.close()
}
```

This selects PostgreSQL `uuid` storage. It does not generate UUID values or add a
database default; the application supplies each value.

Inference rules depend on the selected dialect. The table shows both the physical
storage selected by `postgresDialect.schema.inferColumnType` and
`sqliteDialect.schema.inferColumnType`, and the JavaScript value returned by the
built-in query mapper. Physical overrides can change storage; they do not change a
column's inferred JavaScript output. Both dialects reject an override that cannot
return that output, such as `date()` in PostgreSQL `text`, unless the column or client
supplies both parameter and result mapping hooks. The direct facet methods are
available through the exported `postgresDialect` and `sqliteDialect` constants.

| Schema or output                                                     | PostgreSQL storage                          | SQLite declared type                        | JavaScript output  |
| -------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------- | ------------------ |
| `string()`                                                           | `text`                                      | `TEXT`                                      | `string`           |
| `maxLength(n)` string, n ≤ 255; otherwise string                     | `varchar(n)` / `text`                       | `TEXT`                                      | `string`           |
| `uuid()` string format                                               | `uuid`                                      | `TEXT`                                      | `string`           |
| `ip()` / `ipv4()` / `ipv6()`                                         | `inet`                                      | `TEXT`                                      | `string`           |
| `mac48()`; `mac()` / `mac64()`                                       | `macaddr`; `macaddr8`                       | `TEXT`                                      | `string`           |
| `decimal()` string format                                            | `numeric`                                   | `TEXT`                                      | `string`           |
| `number()`                                                           | `double precision`                          | `REAL`                                      | `number`           |
| `integer()`                                                          | `integer`                                   | `INTEGER`                                   | `number`           |
| `boolean()`                                                          | `boolean`                                   | `BOOLEAN`                                   | `boolean`          |
| Integer number with int16 bounds                                     | `smallint`                                  | `INTEGER`                                   | `number`           |
| Integer number with a bound outside int32                            | `bigint`                                    | `INTEGER`                                   | `number`           |
| `safeInteger()` without bounds                                       | `bigint`                                    | `INTEGER`                                   | `number`           |
| `bigint()` without two signed-int64 bounds                           | `numeric`                                   | `BIGINT`                                    | `bigint`           |
| `date()`                                                             | `timestamptz`                               | `DATETIME`                                  | `Date`             |
| `isoDate()`                                                          | `date`                                      | `TEXT`                                      | `string`           |
| `isoTime()` / `isoTimeSecond()`                                      | `time`                                      | `TEXT`                                      | `string`           |
| `isoDateTime()` / `isoDateTimeSecond()`                              | `timestamp`                                 | `TEXT`                                      | `string`           |
| `isoTimestamp()`                                                     | `timestamptz`                               | `TEXT`                                      | `string`           |
| Proven `toDate()` output                                             | `timestamptz`                               | `DATETIME`                                  | `Date`             |
| Proven `toNumber()` output                                           | `double precision` / integer width          | `REAL` / `INTEGER`                          | `number`           |
| Proven `toBoolean()` output                                          | `boolean`                                   | `BOOLEAN`                                   | `boolean`          |
| Proven `parseBoolean()` output                                       | `boolean`                                   | `BOOLEAN`                                   | `boolean`          |
| Proven `toString()` output                                           | `text`                                      | `TEXT`                                      | `string`           |
| Object, array, record output                                         | `jsonb`                                     | `JSON`                                      | structured value   |
| Compatible same-output unions, variants, and intersections           | widened by output family                    | widened compatible storage                  | shared output type |
| Incompatible output identities, such as Date/string or number/bigint | requires explicit storage and both mappings | requires explicit storage and both mappings | custom mapped type |
| String / number / bigint choices                                     | see choice rules below                      | `TEXT` / `INTEGER` or `REAL` / `BIGINT`     | choice primitive   |
| Boolean choices                                                      | `boolean`                                   | `BOOLEAN`                                   | `boolean`          |

Pipeline actions such as `maxLength`, `integer`, the six ISO format validators, and
known conversions refine an input schema or its output. Enum and picklist constructors
are schemas; their actual options determine storage and output.

PostgreSQL `numeric` does not convert a number schema's values automatically. The
driver returns decimal strings, so a number schema with a `numeric` or `decimal`
override is rejected unless paired mapping hooks convert its values. A bigint output
stored as PostgreSQL `numeric` is returned as an integer-valued `bigint` exactly; a number output stored
as PostgreSQL `bigint` converts only within JavaScript's safe integer range and
otherwise raises `QueryError`. SQLite requires finite numbers and safe integral
JavaScript numbers, and limits bigint values to signed 64-bit range. SQLite `NUMERIC`
affinity does not provide arbitrary precision.

SQLite keeps UUID, IP, MAC, decimal, and ISO temporal strings as `TEXT` with their
authored spelling. PostgreSQL native UUID, network, MAC, numeric, and temporal storage
can canonicalize or otherwise change string spelling. Its ISO temporal types preserve local
wall fields and supported precision within engine limits: PostgreSQL keeps at most six
fractional digits, JavaScript `Date` keeps milliseconds, and minute/second mapper pairs
reject finer nonzero precision. `timestamptz` instant spelling may change with the
session time zone.

An explicit PostgreSQL temporal override must match a proven ISO string format:
`isoDate()` uses `date`, `isoTime()` and `isoTimeSecond()` use `time`,
`isoDateTime()` and `isoDateTimeSecond()` use `timestamp`, and `isoTimestamp()` uses
`timestamptz`. Native types may include precision, such as `time(0)`. Use `text` or
`varchar` to preserve the authored string, or provide both parameter and result mapping
hooks for another storage type. Plain strings remain valid in any temporal type.

| Valibot schema                     | Insert omission                                                       | SQL NULL allowed              |
| ---------------------------------- | --------------------------------------------------------------------- | ----------------------------- |
| `optional(x)` / `exactOptional(x)` | yes                                                                   | follows `x`                   |
| `undefinedable(x)`                 | no; the required insert value cannot be omitted or set to `undefined` | follows `x`                   |
| `nullable(x)`                      | follows `x`                                                           | yes                           |
| `nullish(x)`                       | yes                                                                   | yes                           |
| `nonOptional(x)`                   | no                                                                    | follows nullable state of `x` |
| `nonNullable(x)`                   | no                                                                    | no                            |
| `nonNullish(x)`                    | no                                                                    | no                            |
| `union([x, null()])`               | no                                                                    | yes                           |

Wrappers reduce from the inside out. `optional` and `exactOptional` add omission while
preserving nullability; `undefinedable` removes omission, allows undefined in the
wrapped schema, and preserves nullability; `nullable` adds SQL NULL while preserving
omission; and `nullish` adds both. Schema analysis records `allowsUndefined` for both
`optional` and `exactOptional`, but an explicitly present `undefined` with
`exactOptional(x)` is still checked by `x` during Valibot validation. The `non*`
wrappers remove the named permission: `nonOptional` removes omission and `undefined`,
`nonNullable` removes SQL NULL and omission while retaining whether `undefined` is
allowed, and `nonNullish` removes omission, `undefined`, and SQL NULL. A bare null-union
is nullable but remains required on insert. Omittable `NOT NULL` columns need a
non-null application default, database default, or generated value in both dialects.
`undefinedable` alone does not make a required field omittable; accepting `undefined`
is not enough to satisfy a missing insert field.

`InferSelect`, selected-column result types, `InferInsert`, and `InferUpdate` follow
Valibot `InferOutput`/`InferInput` plus SQL nullability, omission, defaults, and
generation rules. A selected or returned column uses its mapped output type.

For PostgreSQL strings, a selected `physicalType.postgresql` override wins first.
Otherwise, a recognized format selects native storage before `minLength`, `maxLength`,
or `length` can select length-based storage. Strings without a recognized format use
`varchar(n)` through a maximum length of 255 and `text` above that length; the length
validators still run.
Format inference works through `optional`, `exactOptional`, `undefinedable`,
`nullable`, `nullish`, `nonOptional`, `nonNullable`, and `nonNullish`, including
nested pipes. A reference inherits the target column's selected physical type,
including inferred native storage or an explicit `text` or `varchar(n)` override.
An override for SQLite does not suppress PostgreSQL inference.

PostgreSQL references can declare a different temporal output precision without
changing inherited storage. For example, this child returns `03:04:00` while the
parent returns `03:04`, with SQL `time` storage for both:

```typescript
const Parent = defineTable(
  'time_parent',
  { time: pipe(string(), isoTime()) },
  { primaryKey: 'time' },
)
const Child = defineTable(
  'time_child',
  {
    time: pipe(
      reference(Parent, 'time'),
      transform((value) => `${value}:00`),
      string(),
      isoTimeSecond(),
    ),
  },
  { primaryKey: 'time' },
)
```

This also supports minute/second datetime strings with `timestamp` storage.
`date` supports `isoDate()`, and `timestamptz` supports `isoTimestamp()`.
Incompatible temporal formats, ambiguous native representations, and reference
changes between strings and Date raise `SchemaError` at client creation before
SQL. Unsupported contracts require paired column `mapParam`/`mapResult` or client
`mapParamValue`/`mapResultValue` hooks, including mixed column/client pairs.
Column hooks take precedence in each direction. Native result mapping rejects
finer nonzero seconds or fractions with `QueryError`. It never reruns write
transforms. Explicit PostgreSQL `text`/`varchar` storage and SQLite TEXT preserve
stored spelling. SQLite TEXT keys `03:04` and `03:04:00` differ.

Repeated validators and validators for the same native storage are compatible.
For example, `ip()` with `ipv4()` selects `inet`, and `mac()` with `mac64()` selects `macaddr8`.
Different native storage targets, such as `uuid()` with `ip()` or `mac48()` with
`mac64()`, raise `SchemaError` in PostgreSQL inference regardless of order.
Use one format or select storage explicitly with
`column({ physicalType: { postgresql: 'text' } })` to resolve the storage conflict.
All authored Valibot validators still run.

PostgreSQL returns UUID values in canonical lowercase form. Native IP and MAC storage
can also change spelling, including IPv6 compression and MAC case or separators.
`macaddr8` expands a six-byte MAC address to eight bytes.
Decimal-validated `numeric` values remain JavaScript strings by default, preserving
precision without conversion to JS numbers. PostgreSQL can remove leading decimal zeros.

Existing PostgreSQL `text` or `varchar` columns with these validators now request
native storage. Pin their current storage with a selected `physicalType.postgresql`
override when needed. Review and apply data conversions separately before removing
that override. Inference does not provide automatic casts for legacy data.

The defaults favour safe, unsurprising types: a JS `number` is a double, so
`number()` maps to `double precision` (not `real`, which would lose precision),
and integer widths only narrow/widen when an `integer()` or `safeInteger()`
constraint and bounds justify it. PostgreSQL uses `numeric` for an unbounded
`bigint()` schema; two bounds within signed 64-bit range allow `bigint` storage.
Known Valibot transformations such as `toNumber()`, `toBoolean()`, `parseBoolean()`,
`toDate()`, `toString()`, `toBigint()`, `trim()`, `trimStart()`, `trimEnd()`,
`toLowerCase()`, `toUpperCase()`, `normalize()`, `toMinValue()`, and `toMaxValue()`
select storage from their output. Pipeline analysis follows transformations in order.
String trimming keeps a prior maximum length because it cannot increase length;
case conversion and Unicode normalization clear prior length and format facts because
their output can differ in length and spelling. Min/max value transformations clamp
to their requirement rather than reject out-of-range values, retain the numeric output
family, and update compatible bounds. Later validations apply to the clamped output.
`toBigint()` uses the normal bigint output mapping: PostgreSQL can use unbounded
`numeric`, while SQLite requires values within signed 64-bit range.
This PostgreSQL example accepts a string on insert and returns a number on select:

```typescript
import { createDatabase, defineTable } from '@stratom/orm'
import postgresql from 'db0/connectors/postgresql'
import { number, pipe, string, toNumber } from 'valibot'

const Count = defineTable(
  'counts',
  {
    id: number(),
    value: pipe(string(), toNumber()),
  },
  { primaryKey: 'id' },
)
const db = createDatabase({
  connector: postgresql({ url: process.env.DATABASE_URL! }),
  schemas: [Count],
})
await db.migrate().execute()
await db.insert(Count).values({ id: 1, value: '42' }).execute()
const row = await db.from(Count).executeTakeFirstOrThrow() // row.value is 42
console.log(row.value)
await db.close()
```

`parseJson()` needs a following supported structured schema, such as
`pipe(string(), parseJson(), object({ enabled: boolean() }))`, to establish its
output type. A later supported schema can also recover output inference after an
unknown transformation. Unknown transformation output without that recovery
requires an explicit selected `physicalType` and both parameter and result mapping
hooks on either dialect. Known conversions clear facts from the input type, so old
string lengths, string formats, or numeric bounds do not narrow the converted output. Later constraints
apply to that output. Repeated same-kind validation schemas retain and combine applicable
facts, including nested pipes that do not transform the value.

An unbounded PostgreSQL `safeInteger()` output uses `bigint`; PostgreSQL converts
that storage back to a JS number only when the value is safe. Two bounds can narrow
`safeInteger()` storage to `smallint` or `integer` when they prove the range.
Unbounded `bigint()` uses `numeric` and returns JS `bigint`; it uses PostgreSQL
`bigint` only when both bounds prove the signed 64-bit range. SQLite still requires
finite numbers, safe integral JS numbers, and bigints within signed 64-bit range. A change to inferred storage can produce a type
change migration step for an existing database. Set the selected `physicalType` to
pin the previous storage when needed. A schema type with no sensible selected-adapter
mapping (for example, a mixed string/number union) throws `MigrationError` during desired-schema
lowering rather than silently becoming text.

Compatible unions, object variants, and object intersections infer one storage type.
PostgreSQL widens integer widths and `varchar` lengths across branches, and uses
`text` when a string branch has no length bound. JSON-shaped branches use `jsonb`.
SQLite uses `INTEGER` or `REAL` for compatible number branches, `TEXT` for strings,
`BIGINT` for bigint, `DATETIME` for Date, and `JSON` for JSON-shaped branches.
JSON-shaped composites must produce values that JSON serialization preserves, including
all nested fields and array slots. Inference uses the final output after later structured
stages convert nested values, apply defaults, or project fields away. Nested Date and
bigint values, undefined array items, symbol or unknown record keys, and untyped
passthrough fields such as `looseObject()` cannot use the built-in JSON mapping because
reads would lose their declared output identity. Supply a selected
`physicalType` and both parameter and result mappings on the column, or both client
mapping hooks, to own that conversion. A physical type or only one mapping direction
does not establish the contract. This restriction applies to JSON composites; it does not
change standalone JSON schema mapping.
`union([string(), null()])` accepts SQL NULL but still requires a value on insert.
Mixed JavaScript output identities, such as number with bigint or Date with string,
need both parameter and result mappings in addition to a selected physical type.
PostgreSQL rejects inferred native storage for a union of minute- and second-precision
ISO time formats, because one result conversion cannot preserve both formats. Select
`physicalType.postgresql: 'text'` to retain their exact string spelling.

PostgreSQL choice inference uses every actual enum or picklist value. Integer-number
choices must be safe JavaScript integers; non-finite and unsafe numeric choices
need an explicit PostgreSQL physical type. Inferred `bigint` storage for a number
choice returns a JavaScript number only while it remains safe. Bigint choices
return JavaScript bigints from either `bigint` or `numeric` storage, including
values outside signed int64 in `numeric`. Mixed or unsupported choice outputs
require `column({ physicalType: { postgresql: '...' } })`. PostgreSQL does not
create native ENUM types. Numeric TypeScript enum reverse-mapping entries are
filtered before storage is inferred. SQLite keeps its own INTEGER, REAL, and BIGINT
choice rules and rejects bigint choices outside signed int64.

## Storage overrides, defaults, and generation

Use `physicalType` when you need exact
adapter-selected storage and tagged database defaults/generation when database
behavior is intended:

```typescript
const Event = defineTable(
  'events',
  {
    id: pipe(string(), column({ physicalType: { postgresql: 'uuid', sqlite: 'blob' } })),
    label: pipe(
      string(),
      column({ databaseDefault: { kind: 'literal', value: 'now()' } }),
    ), // PostgreSQL stores the text "now()", not an expression
    createdAt: pipe(
      date(),
      column({
        databaseDefault: {
          kind: 'portableExpression',
          expression: 'currentTimestamp',
        },
      }),
    ),
    sequence: pipe(
      number(),
      column({
        physicalType: { postgresql: 'integer' },
        generation: { kind: 'identity', mode: 'byDefault' },
      }),
    ),
  },
  { primaryKey: 'id' },
)
```

`databaseDefault` supports tagged literals, portable expressions, and
dialect-tagged expressions. `generation` supports identity, computed, and
dialect-tagged intent; the selected adapter either lowers the requested form or
throws `MigrationError`. `physicalType` is keyed by dialect id, so an override
for another adapter is never selected accidentally.

A tagged literal string is always a literal, while a tagged expression is
always an expression. By-default identity columns may be omitted on insert or
explicitly supplied; always identity and computed columns are non-insertable.

Valibot defaults, such as `optional(string(), 'new')`, are application defaults
applied during validation. They are not database defaults and do not satisfy a
foreign key using `SET DEFAULT`.

Wrapping a non-nullable `x` in `optional(x)` keeps the column `NOT NULL` in both
dialects. It needs a non-null `column({ databaseDefault })`, identity generation, or
a Valibot optional default so every insert has a value. Use `nullable(x)` or
`nullish(x)` when the stored value itself may be `NULL`.

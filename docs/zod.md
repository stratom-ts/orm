# Zod 4 tables

See [Valibot and Zod provider parity](provider-parity.md) for equivalent schemas and differences.

Use `@stratom/orm/zod` to define tables with scalar and JSON columns for
PostgreSQL or SQLite. This entry is browser-safe. Keep connectors and the root
client on the server. Zod is an optional peer with supported range `^4.6.7`.
Valibot users can continue using the root and schema entries without installing Zod.

## Quick start

With a build of `@stratom/orm` that includes the Zod entry, install the peer
and connector package.

```sh
pnpm add zod@^4.6.7 db0
```

Run this example on Node.js 24 with SQLite.

```ts
import { alias, createDatabase } from '@stratom/orm'
import { column, defineTable } from '@stratom/orm/zod'
import sqlite from 'db0/connectors/node-sqlite'
import { z } from 'zod'

const Users = defineTable(
  'users',
  z.object({
    id: z.string(),
    name: column(z.string().trim().min(1), { name: 'display_name' }),
    enabled: z.boolean(),
  }),
  { primaryKey: 'id', indexes: [{ columns: ['name'], unique: true }] },
)

const db = createDatabase({ connector: sqlite({ name: ':memory:' }), schemas: [Users] })
try {
  await db.migrate().execute()
  await db.insert(Users).values({ id: 'a', name: ' Ada ', enabled: true }).execute()
  await db.update(Users).set({ enabled: false }).where({ id: 'a' }).execute()
  const u = alias(Users, 'u')
  console.log(await db.from(u).where(u.enabled, 'eq', false).select([u.name]).execute())
  // [{ name: 'Ada' }]
  console.log(await db.migrate().plan()) // { steps: [] }
} finally {
  await db.close()
}
```

## Supported definitions

- Pass a plain `z.object(...)` or the field shape directly. `Users.getSchema()`
  returns the typed native Zod object. For an unknown value, `isTableHandle`
  proves it is a registered handle. Its schema is now `unknown` until narrowed
  because the handle may belong to either provider.
- Let `createDatabase` infer the registered tables. For explicit annotations,
  use `Db<typeof schemas>` or `CreateDatabaseConfig<typeof schemas>` with
  `const schemas = [Users] as const`. Both defaults preserve Valibot typing.
- Choose a non-null string, number or bigint key or a nonempty list of distinct keys of those types. Primary keys and indexes use
  application property names. Attach options with `column(field, options)`
  before or after a wrapper. A second `column()` call replaces all options
  on the returned field. Options include the physical `name`, `unique`,
  `comment`, dialect-specific `physicalType`, `mapParam`, `mapResult`,
  `databaseDefault`, `generation` and `readonly`. Dialect capability checks still apply.
- Validation is synchronous and runs on columns. Stratom rejects unknown write
  keys even when Zod would strip them. On the table object, refinements,
  strict or loose policies and catchalls are rejected because a partial update
  cannot validate an entire row. The property `__proto__` is reserved.
- Use a supported scalar or composite output below. An integer
  schema such as `z.int()` can supply an identity column. Stratom uses length
  and integer checks only when the output still obeys them. Async checks,
  lazy input schemas and coercing scalar columns are unsupported.
- A failed Zod parse produces a `ValidationError` with the table, operation,
  and paths in `issues`. Narrow `error.cause` with `instanceof z.ZodError`
  to inspect native issues. ORM key checks can fail before parsing and have
  no native cause. Unexpected exceptions from application checks propagate.

## Foreign keys

Use `reference(Users, 'id')` when the target table is already defined. It
borrows the target's Zod validator and lets you set local column options.
For example, an optional author can be removed when the user is deleted.

```ts
import { reference } from '@stratom/orm/zod'

const Posts = defineTable(
  'posts',
  {
    id: z.string(),
    authorId: column(reference(Users, 'id', { onDelete: 'set null' }).nullable(), {
      name: 'author_id',
    }),
  },
  { primaryKey: 'id' },
)
```

The eager form removes outer optional, nullable, default and prefault
wrappers. Target column options such as generation, uniqueness, physical
name and database defaults stay on the target. Apply `.nullable()` locally
for `set null`, or supply a local database default for `set default`.
If a pipe, union or refined wrapper embeds the target's omission or null
policy, supply a local validator using the deferred form below.

### Circular declarations

Use `reference(localField, () => target, key, options?)` to validate with
the local field. Its non-null input and output must be compatible with the
target. For a cycle, give the callbacks a return type that only describes
the referenced columns. TypeScript can then infer both full table types
independently.

```ts
import type { ReferenceTarget } from '@stratom/orm/zod'

const keys = { id: z.string() }
type IdTarget = ReferenceTarget<typeof keys>

const People = defineTable(
  'people',
  {
    ...keys,
    teamId: reference(z.string(), (): IdTarget => Teams, 'id').nullable(),
  },
  { primaryKey: 'id' },
)
const Teams = defineTable(
  'teams',
  {
    ...keys,
    ownerId: reference(z.string().min(1), (): IdTarget => People, 'id'),
  },
  { primaryKey: 'id' },
)
```

Register both Zod table handles with the client. Use application keys
even when the physical column name differs. The target must be a primary
key or independently unique through `unique: true` or a single-column
unique index. Both forms inherit the target's selected physical type.
References inherit storage codecs through eager and deferred chains. Conflicting
local storage selections fail. Custom mapping hooks remain local. If an eager
reference has no storage codec and borrows a transform whose output Stratom cannot infer,
provide both `mapParam` and `mapResult` on the referencing column or the
corresponding client hooks. Cross-provider references are unsupported.

Stratom resolves each reused deferred declaration once per graph. Callbacks
must keep returning the same target. A cycle between tables is valid, but a
chain of references that loops without reaching a concrete storage type fails.
For one foreign key, `db.from(Posts).leftJoin(Users)` can infer the join.
For two links between the same tables, as in the circular example, supply
an explicit [join condition](queries.md).

## Scalar storage

Stratom reads the checks on the stored output. PostgreSQL and SQLite choose the
physical type and convert values between the driver and JavaScript.

| Zod output                                            | PostgreSQL                                            | SQLite     |
| ----------------------------------------------------- | ----------------------------------------------------- | ---------- |
| `z.string()`                                          | `text`, or `varchar(n)` for a proven maximum of 1-255 | `TEXT`     |
| `z.uuid()`, versioned UUID, `z.guid()`                | `uuid`                                                | `TEXT`     |
| `z.ipv4()`, `z.ipv6()`                                | `inet`                                                | `TEXT`     |
| `z.mac()` with colons                                 | `macaddr`                                             | `TEXT`     |
| `z.number()`                                          | `double precision`                                    | `REAL`     |
| `z.int()`, `z.uint32()`                               | `bigint`                                              | `INTEGER`  |
| `z.int32()`                                           | `integer`                                             | `INTEGER`  |
| `z.int().min(-100).max(100)`                          | `smallint`                                            | `INTEGER`  |
| `z.bigint()`, `z.uint64()`                            | `numeric`                                             | `BIGINT`   |
| `z.int64()`                                           | `bigint`                                              | `BIGINT`   |
| `z.boolean()`                                         | `boolean`                                             | `BOOLEAN`  |
| `z.date()`                                            | `timestamptz`                                         | `DATETIME` |
| `z.iso.date()`                                        | `date`                                                | `TEXT`     |
| `z.iso.time({ precision: -1 })` or `{ precision: 0 }` | `time`                                                | `TEXT`     |
| Other ISO times and `z.iso.datetime()`                | `text`                                                | `TEXT`     |
| `z.enum(['draft', 'sent'])`                           | `text`                                                | `TEXT`     |
| `z.literal(1)` / `z.literal([1, 2])`                  | `integer` / `smallint`                                | `INTEGER`  |

- A Zod integer is a safe JavaScript number. PostgreSQL narrows it only when
  both bounds fit a smaller signed integer. JavaScript `bigint` uses PostgreSQL
  `bigint` when both bounds fit signed 64-bit storage. SQLite rejects bigints
  outside that range. Use `bigint` for exact integers beyond the safe number range.
- Literals and finite choices use their values. A choice with `null` permits SQL
  NULL. Mixed families such as `z.literal([1, 'unknown'])` need an explicit
  physical type and mappings in both directions.
- Native PostgreSQL formats can canonicalize spelling, including UUID case and
  network addresses. ISO strings remain strings and `z.date()` returns a Date.
  The two native time forms return minutes and whole seconds respectively.
  Other ISO times can require arbitrary fractional precision. Datetimes can
  require a specific zone spelling or accept local and zoned values together.
  Text preserves the authored precision and offset.
- Validation-only pipes retain earlier bounds, formats and finite values for
  the same scalar family. Overwrites, URL normalization, transforms and defaults
  can invalidate earlier checks. A final validator after a transform can prove
  new constraints. Conditional checks and custom format names alone cannot
  establish a native format.

## JSON and composite columns

Stratom stores JSON-compatible objects, arrays, tuples and records in PostgreSQL
`jsonb` or SQLite `JSON`. Validation runs on the entire value of a supplied
column, so a nested object can have its own refinements, strict keys or a
JSON-compatible catchall. A validation error includes the column, nested keys
and array indices in its path.

```ts
const Documents = defineTable(
  'documents',
  {
    id: z.string(),
    labels: column(z.array(z.string()), {
      databaseDefault: { kind: 'literal', value: '["seed"]' },
    }),
    event: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('created'), title: z.string() }),
      z.object({ kind: z.literal('moved'), position: z.tuple([z.number(), z.number()]) }),
    ]),
    info: z.union([z.object({ note: z.string().nullable() }), z.null()]),
    source: z
      .string()
      .transform((text) => ({ text }))
      .pipe(z.object({ text: z.string() })),
  },
  { primaryKey: 'id' },
)
```

- `info: null` stores SQL NULL. `info: { note: null }` stores a JSON object
  containing a JSON null. Omit optional object properties entirely. Built-in
  JSON writes reject properties explicitly set to `undefined`.
  Array and tuple slots must have a JSON value, so use `.nullable()` for
  an empty position.
- `source` accepts a string on writes. The final object schema establishes
  the stored output for reads and projections.
- Unions need a common storage representation for every non-null alternative.
  For example, `z.union([z.int32(), z.int()])` uses PostgreSQL `bigint`.
  If one branch infers a native format such as `uuid` and another infers
  `text`, choose `physicalType: { postgresql: 'text' }` to preserve both strings.
  Intersections combine constraints from both branches. A union of an object
  and an array can use JSON, while a union of a string and an object needs
  an explicit conversion.
- Use nested codecs for Dates and bigints. Without codecs, nested Dates,
  bigints, unknown values, unrestricted extra keys and transforms
  without a known output need an explicit physical type and mappings in both
  directions. Built-in JSON writes also reject negative zero, non-finite numbers,
  hidden properties and Dates introduced by defaults or overwrites. Stratom does not infer
  recursive, getter-backed or excessively large output shapes.
- Supply JSON database defaults as serialized JSON of the correct shape.
  For PostgreSQL, use the spelling returned by `jsonb` for non-empty defaults,
  such as `'{"tag": "x"}'`. Migration planning compares default text, so a
  different spelling can produce a repeated change.

## Storage codecs

With Zod 4.6.7 or a compatible 4.x release, a native codec on a field selects
bidirectional storage automatically. Its input schema describes the stored
representation. Its output describes the values returned to JavaScript and
accepted by filters. Objects and arrays can contain native codecs.

```ts
class Decimal {
  constructor(readonly value: string) {}
}
const decimal = z.codec(z.string().regex(/^-?\d+(\.\d+)?$/), z.instanceof(Decimal), {
  decode: (value) => new Decimal(value),
  encode: (amount) => amount.value,
})
const isoDate = z.codec(z.iso.datetime(), z.date(), {
  decode: (text) => new Date(text),
  encode: (date) => date.toISOString(),
})
const Prices = defineTable(
  'prices',
  {
    id: z.string(),
    price: decimal.nullable(),
    fee: column(z.instanceof(Decimal), {
      storage: decimal,
      physicalType: { postgresql: 'numeric' },
    }),
    schedule: z.object({ reminders: z.array(isoDate) }),
    createdAt: column(isoDate, { storage: 'native' }),
  },
  { primaryKey: 'id' },
)
```

Here `price` accepts a decimal string on insert or update, stores text and
returns a Decimal. The explicit `fee` field accepts a Decimal directly.
The database stores the reminders as ISO strings in JSON and queries return
Date objects. Selecting `storage: 'native'` applies the ordinary output-based
mapping, so `createdAt` uses PostgreSQL `timestamptz`.

You can query both prices with one list of decoded application values.

```ts
const matches = await db
  .from(Prices)
  .where(Prices.price, 'in', [new Decimal('1.30'), new Decimal('2.50')])
  .execute()
```

Insert and update parse the application input, encode its output, then apply the
dialect's parameter mapping. Filters take the application output and encode it
directly. Results with column provenance, including aliases and RETURNING, pass
through dialect adaptation and decoding. Raw SQL retains its driver values.
A codec takes precedence over client mapping overrides. Column mapping hooks
conflict with a selected codec. SQL ordering and comparisons use stored values,
so decimal strings in a text column use text ordering. Arithmetic assignments
and set outputs require standard mappings.

When upgrading, check fields that already use codecs to parse input. For example,
`z.stringbool()` infers text storage and encodes booleans as `'true'` or `'false'`.
Use `column(z.stringbool(), { storage: 'native' })` to keep a boolean column.
Before changing storage, review the Migration Plan and verify that the decoder
accepts existing values after conversion.

Automatic inference requires an inspectable, bidirectional schema for the whole
field. If a field combines a codec with a one-way application transform, Stratom
uses ordinary output mapping. Selecting that same schema explicitly for
`storage` raises `SchemaError` during configuration.

Column-level SQL NULL bypasses conversion. Nested JSON nulls pass through the
storage schema. Omitted values follow the application's normal default rules.
A concrete application default is encoded. Database defaults and generation
describe stored values. Schema analysis and migration planning run no codec
callbacks or default factories.

Storage validation failures raise `StorageCodecError` with `table`, `column`,
`direction` and `issues`. Each issue retains its nested path. Application validation
failures raise `ValidationError`. Unexpected callback exceptions retain their
identity. Use synchronous callbacks in both directions. Zod cannot prove their
synchrony during planning. When Zod detects an asynchronous result during
conversion, Stratom raises `SchemaError`. A decoder
can first run after SELECT or RETURNING has executed. In particular, a RETURNING
decode failure can follow a database write. Check whether the write took effect
before retrying it.

## Overrides

Choose physical types per dialect. For example, store a decimal as an exact
string in JavaScript and let PostgreSQL use `numeric` arithmetic.

```ts
const amount = column(z.string().regex(/^-?\d+(\.\d+)?$/), {
  physicalType: { postgresql: 'numeric', sqlite: 'TEXT' },
})
```

PostgreSQL can change the spelling of a decimal. If the selected storage
cannot represent the output with built-in mapping, provide a parameter mapper
and a result mapper. Column `mapParam` and `mapResult` take precedence over
client `mapParamValue` and `mapResultValue` independently. The application then
owns the conversion in each overridden direction. Arithmetic updates reject
custom mappings on participating columns.

## Defaults and partial updates

| Field                        | Omitted on insert                         | Explicit `undefined`         | SQL NULL |
| ---------------------------- | ----------------------------------------- | ---------------------------- | -------- |
| `z.string()`                 | Rejected                                  | Rejected                     | No       |
| `z.string().nullable()`      | Rejected                                  | Rejected                     | Yes      |
| `z.string().nullish()`       | Omitted                                   | Omitted                      | Yes      |
| `z.string().optional()`      | Requires a database default or generation | Omitted                      | No       |
| `z.string().default('new')`  | Supplies the output directly              | Supplies the output directly | No       |
| `z.string().prefault('new')` | Parses the fallback input                 | Parses the fallback input    | No       |

A database default or by-default identity also permits omission. Stratom leaves
missing SQL values out of the insert. A single entirely omitted row uses
`DEFAULT VALUES`. Explicit `null` is a value and must be accepted by the field.
In a union, an optional branch can accept `undefined` before a later default
runs. Put the default first if it should supply the value.

```ts
const Tasks = defineTable(
  'tasks',
  {
    id: column(z.int(), { generation: { kind: 'identity', mode: 'byDefault' } }),
    key: column(z.string(), { readonly: true }),
    note: z.string().nullable(),
    count: z
      .string()
      .transform((value) => Number(value) + 1)
      .pipe(z.int())
      .prefault('0'),
    enabled: column(z.boolean(), { databaseDefault: { kind: 'literal', value: true } }),
  },
  { primaryKey: 'id' },
)
```

For `count`, insert and update values are strings. A supplied `'3'` stores `4`.
Predicates, reads and returning projections use numbers. The final `.pipe(z.int())`
declares the stored output. Stratom never calls a transform or default factory
to infer its type. A transform without a known output schema requires an
explicit physical type and both mapping directions. An eager reference can
inherit that physical type from its target.

Updates parse only supplied literal fields. Omitted fields and structured
assignments such as `add(Tasks.count, 1)` skip application defaults and
transforms. An explicit `undefined` applies a native default or prefault if
present. Remaining undefined fields are dropped. Empty patches fail validation.
Readonly columns can be inserted, and by-default identities can be supplied.
Always-generated identities and computed fields cannot be written.

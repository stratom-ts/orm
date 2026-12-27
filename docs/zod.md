# Zod 4 tables

Use `@stratom/orm/zod` to define tables with scalar columns for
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
- Choose one non-null string, number or bigint key. Primary keys and indexes use
  application property names. Attach options with `column(field, options)`
  before or after a wrapper. A second `column()` call replaces all options
  on the returned field. Options include the physical `name`, `unique`,
  `comment`, dialect-specific `physicalType`, `mapParam`, `mapResult`,
  `databaseDefault`, `generation` and `readonly`. Dialect capability checks still apply.
- Validation is synchronous and runs on columns. Stratom rejects unknown write
  keys even when Zod would strip them. Object refinements, strict or loose
  object policies and catchalls are rejected because a partial update cannot
  validate an entire row. The property `__proto__` is reserved.
- Use one of the supported scalar outputs below. An integer
  schema such as `z.int()` can supply an identity column. Stratom uses length
  and integer checks only when the output still obeys them. Async checks,
  lazy input schemas, coercing output schemas, references and composite storage are unsupported.
- A failed Zod parse produces a `ValidationError` with the table, operation,
  and paths in `issues`. Narrow `error.cause` with `instanceof z.ZodError`
  to inspect native issues. ORM key checks can fail before parsing and have
  no native cause. Unexpected exceptions from application checks propagate.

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

### Overrides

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
to infer its type. A transform without a known output schema is rejected.

Updates parse only supplied literal fields. Omitted fields and structured
assignments such as `add(Tasks.count, 1)` skip application defaults and
transforms. An explicit `undefined` applies a native default or prefault if
present. Remaining undefined fields are dropped. Empty patches fail validation.
Readonly columns can be inserted, and by-default identities can be supplied.
Always-generated identities and computed fields cannot be written.

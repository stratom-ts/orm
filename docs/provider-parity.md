# Valibot and Zod provider parity

Each provider defines a table with `defineTable(name, fields, options)`. Use native
schemas for validation, `column` for storage and write options, and `reference` for
a foreign key. The same application keys drive primary keys, indexes and queries.
A composite `primaryKey: ['tenant', 'id']` must contain distinct, declared, non-null
columns. Each Zod key member must produce a string, number or bigint.

## Equivalent browser modules

Choose one of these modules as `schema.ts`. Each exports the same application
fields and physical names. The score accepts a string on write and returns a number.

### Valibot

```ts
import { column, defineTable, reference } from '@stratom/orm/schema'
import { nullable, pipe, safeInteger, string, toNumber } from 'valibot'

const People = defineTable('people', { id: string() }, { primaryKey: 'id' })
export const Notes = defineTable(
  'notes',
  {
    id: string(),
    author: pipe(nullable(reference(People, 'id')), column({ name: 'author_key' })),
    score: pipe(string(), toNumber(), safeInteger()),
  },
  { primaryKey: 'id' },
)
export { People }
```

### Zod

```ts
import { column, defineTable, reference } from '@stratom/orm/zod'
import { z } from 'zod'

const People = defineTable('people', { id: z.string() }, { primaryKey: 'id' })
export const Notes = defineTable(
  'notes',
  {
    id: z.string(),
    author: column(reference(People, 'id').nullable(), { name: 'author_key' }),
    score: z.string().transform(Number).pipe(z.int()),
  },
  { primaryKey: 'id' },
)
export { People }
```

### Shared server code

```ts
import { createDatabase } from '@stratom/orm'
import sqlite from 'db0/connectors/node-sqlite'

import { Notes, People } from './schema.js'

const db = createDatabase({
  connector: sqlite({ name: ':memory:' }),
  schemas: [People, Notes],
})
try {
  await db.migrate().execute()
  await db.insert(Notes).values({ id: 'a', author: null, score: '42' }).execute()
  console.log(await db.from(Notes).select([Notes.score]).execute()) // [{ score: 42 }]
} finally {
  await db.close()
}
```

The package owns `valibot@^1.5.0` and `db0@^0.4.2`. Declare packages you import
directly in your application. Zod users install the optional peer `zod@^4.6.7`.
A Valibot application needs no Zod install. A Zod application needs no Valibot import.
The ORM still uses Valibot internally for the original table API and issue types.
Use Node.js 24 for the SQLite example. Keep the root client and connectors on the server.

## Inference matrix

IDs refer to the [inference acceptance matrix](inference-acceptance-matrix.md).
Equivalent outputs use the same dialect rules, including the physical type spellings,
precision limits and rejection cases in that matrix. The examples below use `z`
from the Zod module above.

| IDs                               | Zod case or safe alternative                                                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S01, S02                          | `z.string()` and `.max(n)`. PostgreSQL infers `varchar(n)` through 255 and `text` at 256.                                                                                                                           |
| S03, S04, S05                     | `z.uuid()`, `z.ipv4()`, `z.ipv6()`, `z.mac()` with colons. Combine IP versions with a union. Native PostgreSQL spelling can change.                                                                                 |
| S06, S07                          | No built-in proof of MAC-64 or decimal strings. Validate the exact spelling as a string and use text, or explicitly select PostgreSQL `macaddr8` or `numeric` for valid input.                                      |
| N01, N02                          | `z.number()` and fractional choices are floating-point. Valibot `integer()` lacks Zod's safe range guarantee. Use `z.int32()` for PostgreSQL `integer` with explicit signed bounds.                                 |
| N03, N04                          | `z.int().min(-32768).max(32767)` and `z.int()` correspond to bounded and safe integers.                                                                                                                             |
| N05, N06, B01                     | `z.bigint()`, `z.int64()`, `z.boolean()` and finite choices. SQLite bigint storage remains signed 64-bit.                                                                                                           |
| D01, D02, D03, D04                | `z.date()`, `z.iso.date()`, `z.iso.time({ precision: -1 })` and `z.iso.time({ precision: 0 })`.                                                                                                                     |
| D05, D06, D07                     | `z.iso.datetime()` can impose different zone or precision rules. Keep text to preserve spelling and fractional digits. For an instant at millisecond precision, transform to a Date and end with `.pipe(z.date())`. |
| J01, P04, P06                     | `z.object`, `z.array`, `z.tuple` and `z.record`. Follow a JSON parser or other transform with `.pipe(...)` proving the final structured value.                                                                      |
| P01, P02, P03                     | Follow a conversion with `.pipe(z.number())`, `.pipe(z.boolean())` or `.pipe(z.string())`. For lexical booleans validate the allowed strings and convert explicitly.                                                |
| P05, P07                          | Opaque transforms need a physical type and mappings in both directions. Validation-only stages retain proven bounds, formats and finite choices. Overwrites and conditional checks can invalidate proofs.           |
| PM1, PM2, PM3, PM4, PM5, PM6, PM9 | String, number, bigint, boolean, Date, JSON and proven ISO outputs use the PostgreSQL compatibility table. An ISO datetime stored as plain text follows PM1.                                                        |
| SM1, SM2, SM3, SM4, SM5, SM6      | The same output families use the SQLite affinity table. Explicit types still require compatible parameter and result mapping.                                                                                       |
| PM7, PM8, SM7                     | PostgreSQL pass-through for Valibot `unknown()` or `any()` has no Zod field equivalent. Choose a concrete schema. For mixed or unresolved supported fields provide an explicit type and both mapping directions.    |
| E01, E02, E03, E04, E05, E08      | Shared safe-number, integer, decimal and SQLite finite-value guards apply after validation. Use bigint for exact integers beyond the safe number range and strings for precise decimals.                            |
| E06, E07                          | Minute and whole-second outputs reject finer nonzero digits. Keep text for Zod timestamp microseconds and Date for milliseconds.                                                                                    |

## Interactions

| IDs           | Shared rule and provider differences                                                                                                                                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W01, W02      | `.optional()`, `.nullable()` and `.nullish()` distinguish omission from SQL NULL. Use the required inner schema to reverse a wrapper. Valibot `exactOptional` and `undefinedable` have distinct present-key semantics. Supply a concrete value for a required key.                                                           |
| W03, W04      | Use `.prefault(input)` for a validated Zod default. `.default(output)` can skip validation. Keep SQL defaults and generation in `column`. A transform's final validator determines SQL nullability. Reads do not repeat transforms.                                                                                          |
| C01, C02, C03 | `z.literal`, `z.enum`, `z.union`, `z.discriminatedUnion` and `z.intersection` retain compatible branches, including later scalar constraints. Deep or repeatedly multiplied branches can exceed the analysis limit. Simplify the alternatives.                                                                               |
| C04, F01      | Compatible repeated formats retain native storage. Conflicting native formats, mixed temporal representations and unrelated output families require a common safe representation or explicit mapping. Equal SQL affinity alone is insufficient.                                                                              |
| C05           | Zod requires evidence for standalone JSON and checks parameters for loss, including negative zero. Valibot retains legacy standalone JSON behavior. Use ordinary JSON values with finite numbers, omit optional object keys, and convert nested Date and bigint values before serialization. Use mappings for custom shapes. |
| R01, R02, R03 | Use `reference(Table, 'id')` or `reference(local, () => Table, 'id')` within one provider. Inherited storage respects local temporal formats. Incompatible outputs fail. Aliases, outer joins and CTEs preserve SQL nullability.                                                                                             |
| O01, O02      | Only the selected dialect override applies. Each direction uses the column hook, then the client hook, then the dialect. Unsafe mappings require both effective hooks.                                                                                                                                                       |
| A01, A02      | Invalid declarations can raise `SchemaError`. Dialect lowering can wrap it in `MigrationError`. Unexpected application exceptions propagate unchanged. Native validation failures expose `ValidationError` paths, with the original Zod error in `cause`.                                                                    |

For portable writes, put an optional wrapper with a default around the entire
union or intersection. Valibot can require a missing object key even when one
branch accepts undefined. A Zod union can supply a branch default. Leave a
database-defaulted key out entirely. Explicit `undefined` can select SQL `DEFAULT`
in Valibot, which SQLite cannot use for an individual value. Zod drops undefined
outputs. Valibot can run defaults and refinements for omitted fields on update,
while Zod skips them. Keep these callbacks free of side effects.

Eager Zod references strip simple outer optional and default wrappers. Valibot
borrows the target validator including its wrappers. For a shared omission policy,
use a deferred reference with a required local field and apply any wrappers locally.
Target column options stay on the target. Use reference options for foreign-key
actions. The legacy Valibot column `onUpdate` has no portable SQL behavior.

### Upgrading existing Valibot tables

Intersections and later validation stages now combine all proven constraints.
For example, intersecting a safe integer with a range of 1 to 5 can select
PostgreSQL `smallint` and SQLite `INTEGER`. Check `db.migrate().plan()` before
applying changes. To keep previous storage, pin the compatible type using
`column({ physicalType: { postgresql: 'double precision', sqlite: 'REAL' } })`.

The [paired tests](../tests/unit/providerParity.test.ts) compare writes, types and
storage evidence. The [native contract](../tests/integration/support/providerParity.ts)
checks plans in the same namespace, convergence, catalog types, stored values,
cross-provider reads and returning rows. The [consumer tests](../tests/integration/sqlite/sqlite.providerConsumers.test.ts)
bundle and run the built entries outside the repository. Storage codecs, optional
read validation, mixed-provider relations and a public registry are outside this baseline.

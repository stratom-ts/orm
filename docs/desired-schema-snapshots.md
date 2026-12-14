# Desired schema snapshots

Capture the managed schema your application declares without opening a database.
Two versions of a table can produce the same `create_table` step. If a column's
normalized storage type changes, the desired schema checksum changes too.

## Capture and store a declaration

The snapshot functions are synchronous exports from `@stratom/orm`. The caller owns
file or database storage. The following example uses a file.

```typescript
import {
  checkDesiredSchemaCompatibility,
  compareDesiredSchemas,
  createDesiredSchemaSnapshot,
  defineTable,
  desiredSchemaChecksum,
  parseDesiredSchemaSnapshot,
  serializeDesiredSchemaSnapshot,
  type DesiredSchemaSnapshotOptions,
} from '@stratom/orm'
import { readFileSync, writeFileSync } from 'node:fs'
import { string } from 'valibot'

const Users = defineTable('users', { id: string() }, { primaryKey: 'id' })
const options = {
  schemas: [Users],
  dialect: 'postgresql',
  namespaceContext: {
    writableDefault: [
      { role: 'database', spelling: 'shop' },
      { role: 'schema', spelling: 'app' },
    ],
  },
} satisfies DesiredSchemaSnapshotOptions

const original = createDesiredSchemaSnapshot(options)
const checksum = desiredSchemaChecksum(original)
writeFileSync('users.json', serializeDesiredSchemaSnapshot(original), 'utf8')

const previous = parseDesiredSchemaSnapshot(readFileSync('users.json', 'utf8'))
if (desiredSchemaChecksum(previous) !== checksum) throw new Error('Snapshot changed')

const More = defineTable('users', { id: string(), email: string() }, { primaryKey: 'id' })
const current = createDesiredSchemaSnapshot({ ...options, schemas: [More] })
const compatibility = checkDesiredSchemaCompatibility(previous, current)
// Both compatibility flags are true. The new column changes the checksum.
```

SQLite requires its supported database alias explicitly.

```typescript
const sqlite = createDesiredSchemaSnapshot({
  schemas: [Users],
  dialect: 'sqlite',
  namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
})
```

Supply the writable namespace even if every table is qualified. PostgreSQL requires
the database and schema in that order. A configured `defaultNamespace` takes
precedence for omitted namespaces. Supply the same `migrationOwnership`, `naming`
and `map` options used by your client. Naming callbacks must be deterministic.
Column overrides take precedence. Only the resolved mappings are stored.

## Interpret compatibility

`checkDesiredSchemaCompatibility(previous, current)` validates both inputs and
returns `DesiredSchemaCompatibility`. Check each field before drawing conclusions.

| Field                       | Meaning                                                                                                                                                                                                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `declaredChangesCompatible` | The dialect, identity adapter, writable namespace and registration default agree under canonical identifier rules. An omitted registration default remains distinct from an explicit one.                                                                                     |
| `baselineScopeCompatible`   | The environment also has the same effective ownership and matching physical spellings for shared application properties on shared relations.                                                                                                                                  |
| `comparison`                | `unavailable` when the environments differ or either declaration contains redacted defaults. Equal checksums cannot resolve missing evidence.                                                                                                                                 |
| `reasons`                   | An array of `DesiredSchemaCompatibilityReason` values. Environment reasons are `dialect`, `identityAdapter`, `namespaceContext` and `registrationDefault`. Within a shared environment, check `ownership` and `columnMapping`. Either input can contribute `redactedDefault`. |

Adding or removing columns does not invalidate an otherwise compatible baseline.
Changing a surviving property's physical name is a mapping change. No rename is
inferred. Changing the set of individually owned relations or explicit absences
changes scope. In a completely owned namespace, complete registrations and absent
relations are already covered. Additive exceptions still matter.

These flags describe comparability. They cannot establish which database reached a
state, whether a write committed, or whether indexes and dependencies remain valid.
Verify database provenance and acknowledged convergence separately before using a
stored declaration as a drift baseline. [Live reconciliation](migrations.md) still
requires fresh catalog evidence and exact execution Semantic Profile checks.

## Compare two declarations offline

Use `compareDesiredSchemas(previous, current, options?)` on two snapshots in memory.
For a checked-in file, first call `parseDesiredSchemaSnapshot` and handle any
`SchemaError` as a rejected input. A missing or invalid file cannot stand in for
an empty declaration. To review a first registration against an intentionally
empty declaration, capture `schemas: []` with the same explicit environment.

```typescript
const result = compareDesiredSchemas(previous, current)
if (result.status === 'complete') {
  if (result.differences.length === 0) console.log('No declared changes')
  else console.log(result.differences)
} else {
  // Keep the evidence for review. Do not mark the artifact unchanged.
  console.log(result.status, result.issues, result.differences)
}
```

Only `complete` with zero differences establishes equivalent declarations. Check
the status even when both checksums match.

| Status        | How to interpret the result                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `complete`    | All managed properties could be compared. Ownership and column mapping changes remain visible even when they invalidate baseline scope compatibility.                                       |
| `incomplete`  | Each `redactedDefault` issue addresses a column whose value cannot be compared. Known changes, including adding or removing a default, remain visible.                                      |
| `unavailable` | No comparison was made. Check `invalidSnapshot` or `unsupportedFormat` for the rejected input, `incompatibleEnvironment` for incompatible contexts, or `invalidRename` for rejected intent. |

`compatibility` carries the same assessment as `checkDesiredSchemaCompatibility`
and is `null` if validation failed. Unexpected defects propagate to the caller.
Differences are ordered by structured Migration Target, then property and kind.
Each contains `target`, `property`, `kind`, `before` and `after`. An added or
removed relation, column or index carries its full snapshot definition on the
present side and `null` on the other. Changes to a shared table identify individual
properties. Index member order, uniqueness and explicit versus generated naming
matter. SQLite declared types preserve the exact `INTEGER` primary key distinction.

Supply explicit physical rename intent using a canonical relation identity from
the current snapshot. For example, when the first table changes a physical name
from `email` to `contact`, use the following comparison.

```typescript
const review = compareDesiredSchemas(previous, current, {
  renames: [{ relation: current.tables[0].identity, from: 'email', to: 'contact' }],
})
```

Without intent, a physical replacement appears as removal and addition. A valid
rename addresses the destination and projects the previous key, index and
reference members before comparing remaining properties. Mapping changes remain
separate. Fresh tables and already satisfied destinations need no rename.
Overlaps, equal comparison keys and both or neither name on an existing table
make comparison unavailable. This review performs no database access and cannot
prove live dependencies, safety, applied history or drift. Use a
[migration report](migration-reports.md) for database-specific evidence.

## Version 1 storage contract

- Store the exact compact JSON text as UTF-8 without a BOM or trailing newline.
  Keep the lowercase SHA-256 hex checksum separately. A storage engine that rewrites
  JSON keys or spacing will break strict parsing. Use a text column for these bytes.
  A checksum detects changes against a trusted digest and provides no authentication.
- `formatVersion` is `1`. The profile stores the identity adapter, writable context
  and resolved registration default. Each table stores its canonical relation identity,
  effective ownership shape and physical columns with their application properties.
  The ownership section carries complete namespaces and explicit absences.
- Tables, columns, indexes and ownership sets use canonical comparison-key order.
  Composite primary key and index member order is preserved. Index names retain
  explicit or generated origin. Column records include validated storage types,
  nullability, generation, unique constraints and structured references with both
  actions. PostgreSQL type aliases normalize together. SQLite retains declared types
  because exact `INTEGER` can affect rowid behavior even when affinity agrees.
- Defaults are absent, null, portable time/date expressions or redacted. The dialect
  lowers defaults first, so PostgreSQL's implicit nullable default can be absent.
  Other literals and SQL expressions become
  `{ "kind": "redacted", "comparison": "unavailable" }`. Neither their text nor
  individual hashes enter the checksum. Different secrets can produce identical
  bytes. Inspect each column's tag when comparing the remaining known properties.
- Identifiers, application property names and storage types are visible. Keep
  secrets out of those names. Handles, functions, connection settings, bound values,
  rename instructions, grants and execution policy are excluded.
- Parsing rejects malformed, duplicate-key, noncanonical, unsupported and
  semantically inconsistent documents with `SchemaError`. Treat missing or rejected
  input as an unavailable baseline. Only a valid snapshot can declare zero tables.

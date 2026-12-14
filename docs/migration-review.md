# Reviewing declared schema changes

A review entry pairs a readable artifact with the full
[desired schema snapshot](desired-schema-snapshots.md) for that revision.
The snapshot preserves table definitions, including details that a `create_table`
Migration Plan step leaves to the registered table. The pair answers what the
application declared. It cannot establish what a database applied. Use this
workflow when reviewers need a stable record of schema changes independent of a
developer's database. Applications can continue to reconcile without these files.

## Generate files offline

`generateMigrationReview` is synchronous. It takes the current registrations
and an explicit baseline. It opens no connection and leaves file storage to the
caller. The following Node.js example creates separate PostgreSQL and SQLite
sequences. Run it in a fresh directory. The directory names are examples.

```typescript
import {
  createDesiredSchemaSnapshot,
  defineTable,
  generateMigrationReview,
  type DesiredSchemaSnapshotOptions,
  type MigrationReviewResult,
} from '@stratom/orm'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { nullable, string } from 'valibot'

function save(series: string, result: MigrationReviewResult) {
  if (result.kind === 'unchanged') return
  const directory = `${series}-${result.sequence}`
  mkdirSync(directory)
  writeFileSync(`${directory}/snapshot.json`, result.entry.snapshot, { flag: 'wx' })
  writeFileSync(`${directory}/review.json`, result.entry.artifact, { flag: 'wx' })
}

// Reject invalid UTF-8 and preserve any BOM so canonical parsing can reject it.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
function readEntry(directory: string) {
  return {
    snapshot: decoder.decode(readFileSync(`${directory}/snapshot.json`)),
    artifact: decoder.decode(readFileSync(`${directory}/review.json`)),
  }
}

const Users = defineTable(
  'users',
  { id: string(), email: string() },
  { primaryKey: 'id' },
)
const Updated = defineTable(
  'users',
  { id: string(), contact: nullable(string()) },
  { primaryKey: 'id' },
)

function review(series: string, options: DesiredSchemaSnapshotOptions) {
  const first = generateMigrationReview({
    current: options,
    baseline: { kind: 'initial' },
  })
  if (first.kind !== 'generated') throw new Error('Expected first declaration')
  save(series, first)

  const current = { ...options, schemas: [Updated] }
  const relation = createDesiredSchemaSnapshot(current).tables[0].identity
  const second = generateMigrationReview({
    current,
    baseline: {
      kind: 'previous',
      entries: [readEntry(`${series}-1`)],
      expectedHead: first.checksum,
    },
    renames: [{ relation, from: 'email', to: 'contact' }],
  })
  save(series, second)

  const repeat = generateMigrationReview({
    current,
    baseline: {
      kind: 'previous',
      entries: [readEntry(`${series}-1`), readEntry(`${series}-2`)],
      expectedHead: second.checksum,
    },
  })
  console.log(series, repeat.kind) // unchanged
}

review('postgres', {
  schemas: [Users],
  dialect: 'postgresql',
  namespaceContext: {
    writableDefault: [
      { role: 'database', spelling: 'shop' },
      { role: 'schema', spelling: 'app' },
    ],
  },
})
review('sqlite', {
  schemas: [Users],
  dialect: 'sqlite',
  namespaceContext: { writableDefault: [{ role: 'database', spelling: 'main' }] },
})
```

The first artifact compares the entire managed declaration, including ownership,
with an intentionally empty declaration in the same environment. Even an empty
initial schema produces an entry. The second artifact records the explicit
physical rename, the change in application property from `email` to `contact`,
and the change in nullability. Without intent the
comparison reports removal and addition. Only applied mappings appear in
`renames`. The ordered `differences` come from
[declared comparison](desired-schema-snapshots.md#compare-two-declarations-offline).
The repeat call returns `unchanged` with the previous head checksum and writes
nothing. A generated result carries the new sequence number, pair and head checksum.

The example refuses to overwrite an existing directory or file. The two writes
are separate. If either fails, stop and inspect the incomplete pair
before retrying. Check in both files together. For subsequent runs load the
complete sequence in numeric order and pass the last trusted checksum.

## Checking a sequence

Start a new sequence explicitly. Its first entry has sequence number 1 and null
predecessor checksums. For subsequent revisions, supply every checked-in pair in
order, starting at 1. Treat a missing file or an empty sequence as an error.
Keep the dialect, writable namespace and registration default compatible throughout
the sequence. Redacted defaults prevent reliable comparison even when both
snapshot checksums match. Invalid files, inconsistent chains and incomplete or
unavailable comparisons throw `SchemaError`. This includes an invalid rename or
a redacted default on first generation. Unexpected defects propagate unchanged.
Only a complete comparison can produce a new entry or establish `unchanged`.

Preserve the exact UTF-8 text of both files. Store snapshots as compact JSON and
artifacts as two-space indented JSON with LF line endings. Neither file has a BOM
or a trailing newline. Disable automatic formatting and line-ending conversion for
these files. Verification parses each canonical snapshot, rebuilds its artifact
from the declaration and verified predecessor, and checks the complete text,
including the last entry. Format version 1 includes `reviewOnly: true`, the
sequence, the current snapshot checksum and the preceding artifact and snapshot
checksums. Verification reuses the stored rename intent to recompute differences.
No bound parameters, SQL programs or digests of secret defaults are stored.
Identifiers and application properties remain visible.

The head is the lowercase SHA-256 digest of the last artifact's UTF-8 bytes.
Pin the expected head independently, for example in trusted release metadata,
and check it against the sequence before appending. Without that pin, removing
the last pair or replacing a sequence with another internally consistent one
can go undetected. This includes changing the rename intent and consistently
rebuilding the affected files. Unkeyed checksums do not authenticate the author.
A digest read from the same editable files provides no independent evidence.

If two branches append to the same predecessor, choose the accepted sequence,
merge the schema declarations and regenerate the other change from that head.
Renumbering a file cannot repair its predecessor checksums.

## Deployment

Use a stable generation context across development machines. If a developer uses
a different PostgreSQL database or search path, keep the explicit generation
namespace unchanged. Separate incompatible declarations into independent sequences.
Use [live reconciliation](migrations.md) for each target environment, supplying
any required physical renames to the live builder explicitly. A declared
column removal can still fail a data guard, and a rename may have external
dependencies only the live catalog can reveal. Preview SQL omits bound values,
can expose authored literals and depends on runtime preconditions. Keep it out
of review files.

### Why execution needs separate work

Ordered rollouts with data transformations or a record of applied files need a
separate design. This workflow emits semantic JSON only. It provides no SQL or
TypeScript runner. A future runner would need to verify target identity, observe
drift under coordination and stop for review if the target invalidates the
approved changes. Before writes it must enforce ownership, destructive grants,
dependencies and data guards, validate the Semantic Profile and lower the whole
program.

Execution must preserve transaction boundaries, explicit consent for partial
application, acknowledged outcomes and final convergence. Inspect unknown
outcomes before retrying. Each retry must observe and plan afresh as described
in [concurrent index recovery](concurrent-indexes.md). An application ledger
would identify which file revisions a database reached. Optional audit history
would record attempts and their outcomes, including failures.

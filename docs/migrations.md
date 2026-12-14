# Migrations

[Documentation](README.md) | [Quick start](../README.md#quick-start)

Migrations diff your registered handles against the live database. Table and index
drops require explicit permission. Column drops run by default only when every row
has SQL `NULL` in the dropped column. Values such as `false`, `0`, and `''` count as
data and block the drop.

To save the managed schema declared by your application for offline review, see
[desired schema snapshots](desired-schema-snapshots.md). A snapshot describes the
registration even when a Migration Plan contains only a `create_table` target.
[Compare two declarations offline](desired-schema-snapshots.md#compare-two-declarations-offline)
to review changes independently of the current database. To check in an ordered
record of those changes, [generate review files](migration-review.md).

Enable [migration history](migration-history.md) to record requests and outcomes in
the database and read the last verified declaration for an application. Use
[`db.migrate().report()`](migration-reports.md) to compare that declaration with
both your current registrations and the live database.

```typescript
const plan = await db.migrate().plan()
const preview = await db.migrate().dryRun()
await db.migrate().execute()
await db.migrate().allow('dangerouslyDropColumn', 'dropTable', 'dropIndex').execute()
```

Scripts can use `db.runMigrations(options?)` with the same execution options as
`execute()`. It calls `db.migrate().execute(options)` with the default permissions
and policy. The client retains its configured migration ownership and dialect.
The caller closes the client:

```typescript
try {
  await db.runMigrations({ lockTimeoutMs: 5_000 })
} finally {
  await db.close()
}
```

Use `db.migrate()` to select a policy, grant permissions, declare column renames,
or configure concurrent indexes before execution.

Use a Migration Plan to grant permission to one exact target. A relation grant does not
cover another relation with the same name in a different namespace, and member grants
match canonical comparison keys rather than dotted display names. `allowFor` does not
change migration ownership; the target must still be owned by the migration.

```typescript
const migration = db.migrate()
const plan = await migration.plan()
const tableDrop = plan.steps.find((step) => step.kind === 'drop_table')
if (tableDrop?.kind === 'drop_table') {
  await migration.allowFor(tableDrop.target, 'dropTable').execute()
}
```

`policy('expand-only')` permits only namespace/table creation, column additions,
index creation, and foreign-key or unique-constraint additions. It blocks rename, drop,
type, and nullability changes during both preview and execution. `policy('sync')` allows
the full reconciliation plan, including table and index drops; column
drops keep their data guard. The last selected profile applies. Profiles do not change
ownership. `plan()` remains canonical and identical regardless of grants or profiles.

Declare a physical column rename explicitly to preserve stored values:

```typescript
const migration = db.migrate().renameColumn({
  table: User,
  from: 'displayName',
  to: 'fullName',
})
await migration.execute({ lockTimeoutMs: 5_000 })
await migration.execute() // Already satisfied. No second rename.
```

The registered desired table must contain `fullName` and must no longer contain
`displayName`. Both names are physical identifiers, including any `column({ name })`
overrides. Identical mappings deduplicate. Independent mappings have canonical order.
Overlapping mappings, chains, cycles, swaps, and equal comparison keys fail planning.
SQLite rejects case-only renames. PostgreSQL preserves distinct quoted names.

An existing table must have exactly one of the names. Source-only storage produces a
native rename. Destination-only storage satisfies the intent and still reconciles
residual drift. Both names or neither name reject the whole plan. Fresh databases
create the desired table without a rename. Structural satisfaction does not prove
historical lineage. Remove obsolete intent before reusing its old physical name.

Rename itself requires no destructive permission. Residual drops retain their guards
and permissions. Supported primary and unique keys, simple indexes, and foreign keys
retain their semantics and historical names. Authored index names keep their exact
meaning. Unknown dependencies, expressions, views that depend on a rename target,
triggers, inheritance, partitioned tables, and unsupported storage features reject
before DDL. PostgreSQL permits views unrelated to rename targets. Dependency
observation includes inbound foreign keys outside migration ownership and does not
expand it. SQLite remains `main`-only and conservatively rejects unresolved
dependencies, including any view or trigger in `main`.

Each public invocation snapshots its intent. Planning and preview perform no DDL.
Execution reobserves on its pinned session and verifies names and data guards.
The default atomic path uses one transaction. SQLite can rebuild after native rename
while copying renamed values.
PostgreSQL locks rename targets before the authoritative snapshot. Both dialects
validate convergence before commit on the atomic path. Opt-in concurrent PostgreSQL
execution uses the phases described below; earlier phases can remain committed after
failure. Unknown commit outcomes never trigger replay.

A Migration Plan describes portable semantic intent. Every step names one structured
target built from canonical relation identity, so namespaces, relations, columns, and
indexes stay unambiguous across dialects:

```typescript
{
  kind: 'add_column',
  target: {
    kind: 'column',
    relation: {
      namespace: [
        { role: 'database', identifier: { spelling: 'app', comparisonKey: 'app' } },
        { role: 'schema', identifier: { spelling: 'public', comparisonKey: 'public' } },
      ],
      relation: { spelling: 'users', comparisonKey: 'users' },
    },
    column: { spelling: 'email', comparisonKey: 'email' },
  },
  dataType: 'text',
  notNull: true,
}
```

Steps are ordered by semantic phase (`ensure_namespace`, relations, renames, columns, types and
nullability, indexes, constraints, then destructive cleanup) and then by structured
target order. Execution order and SQL are separate concerns the dialect owns.

`dryRun()` returns the selected dialect's ordered lowered actions without executing
them. Actions retain their source step indexes and can contain zero, one, or many SQL
statements, including actions coalesced from multiple steps. Every bound parameter is
shown as `[REDACTED]`, with one marker per value; parameter values are never included.
SQL text is emitted verbatim, so literal values authored directly into SQL are not
redacted. `dryRun()` performs the same profile validation and whole-plan lowering as
execution, but it does not apply table or index execution permissions or run DDL.
The preview lists column data preconditions and their source steps, but it does not
query the data, acquire execution locks, or certify that a column is empty.
`allow('dangerouslyDropColumn')` removes every column data guard. Use
`allowFor(columnTarget, 'dangerouslyDropColumn')` to remove the guard for one exact
column. Either form removes only the column data guard; ownership,
dependencies, dialect capabilities, and the selected execution policy still apply.
A migration rechecks guards under its execution locks before any schema-changing DDL.
Default column guards may scan tables and hold locks that block application reads or
writes. Previews require runtime condition checks; their SQL cannot be run as an
unconditional standalone migration script.

## Migrate on startup

`createDatabase()` stays synchronous and runs no migrations. To wait for schema
readiness before serving requests, use `createMigratedDatabase()` with the same
client configuration. The caller owns the returned client and closes it on shutdown.

```typescript
import { createMigratedDatabase } from '@stratom/orm'

const db = await createMigratedDatabase(
  { connector, schemas: [User] },
  { signal: shutdownSignal, lockTimeoutMs: 5_000 },
)
try {
  await serveUntilShutdown(db)
} finally {
  await db.close()
}
```

Each call runs `db.migrate().policy('expand-only').execute(...)` once. A plan
that includes a drop, even of an all-NULL column, fails before any DDL. Additions
can still fail, for example when existing rows violate a new unique constraint.
Use the explicit migration builder for other policies or renames.

Competing instances use PostgreSQL advisory locks or SQLite's `BEGIN IMMEDIATE`.
Each checks the live catalog under coordination, even after another instance
succeeds. The optional `lockTimeoutMs` limits lock acquisition only (30 seconds
by default, zero for an immediate attempt). The rest of startup can take longer.
Pass an `AbortSignal` to request cancellation during migration.

Readiness waits for convergence, commit and session release. If migration fails,
times out or is cancelled, the factory awaits client shutdown before rejecting.
Shutdown failures accompany the original error. A rejection can follow a successful
commit, so inspect the reported outcome before retrying. The factory never retries
automatically or replays a saved plan.

## Concurrent PostgreSQL indexes

```typescript
const migration = db.migrate().concurrentIndexes().allowPartialApplication()
await migration.dryRun()
await migration.execute({ statementTimeoutMs: 3_600_000 })
```

This execution policy uses concurrent creation and removal for supported standalone
indexes on existing PostgreSQL tables, including unique indexes. New-table indexes
remain with their table's creation transaction. Unique constraints remain transactional.
The semantic Migration Plan and schema metadata do not change with this policy.

Any transaction-forbidden action requires `allowPartialApplication()` before writes,
even if it is the only action. Earlier phases can remain committed after failure.
Selecting consent alone keeps ordinary migrations atomic. Under the default policy, ordinary index removal
requires `dropIndex` permission. `policy('sync')` permits ordinary index drops without that grant. Invalid-index recovery needs
`migration.allowFor(indexTarget, 'repairInvalidIndex')`; neither `dropIndex` nor
`policy('sync')` grants recovery permission. Global repair grants are rejected.

Preview includes transaction boundaries, repair steps, structured targets and provenance.
Execution stops at the first failure. Inspect its committed progress and recovery
evidence, then invoke migration again to observe and plan from the current catalog.
See [concurrent index execution and recovery](concurrent-indexes.md) for timeout,
session, capability, and failure contracts.

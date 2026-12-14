# Migration history

[Documentation](README.md) | [Migrations](migrations.md)

Set `migrationHistory: true` to record executions in the application database.
Choose a stable `applicationId` when multiple applications share a database.
Omitting it selects the database's default scope. Changing it selects a different
history. The scope key hashes the dialect, database identity and application ID.
Keep the underlying database identity stable across runs.

```typescript
const db = createDatabase({
  connector,
  schemas: [Account],
  applicationId: 'billing',
  migrationHistory: true,
})

try {
  await db.migrate().policy('expand-only').execute()
  const history = await db.migrate().history()
  if (history.state === 'ready') {
    for (const run of history.runs) {
      console.log(run.ordinal, run.runId, run.completion?.outcome ?? 'pending')
    }
  }

  const result = await db.migrate().baseline()
  if (result.state === 'verified' && result.compatibility.comparison === 'available') {
    console.log(result.baseline.request.desiredChecksum)
  }
} finally {
  await db.close()
}
```

The default is off. An ordinary migration on a database without history needs no
additional privileges or metadata. Both `execute()` and `runMigrations()` honor
the setting. Calling `plan()`, `dryRun()`, `history()`, `baseline()` or `report()` never creates
storage. Every execution observes the live catalog, enforces permissions and
checks convergence. History grants no permissions and never causes a plan to be
skipped, replayed or retried automatically.

## Read the evidence

Root reads use one pinned read transaction (PostgreSQL repeatable read, read only,
or SQLite deferred). Transaction clients use their existing transaction and its
isolation level. The public reads return these states.

| State          | Meaning                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `disabled`     | Recording is off for this client. No history query runs.                                                                           |
| `missing`      | Storage is absent, or the baseline has no verified run and no unresolved effects.                                                  |
| `ready`        | `history().runs` lists this scope in database order, possibly empty.                                                               |
| `verified`     | The baseline is the latest compatible, acknowledged convergence. Inspect `intervening` for later known failures.                   |
| `uncertain`    | A later request has unresolved effects. The previous verified baseline may be null. Inspect `intervening` before making decisions. |
| `incompatible` | Storage or record format is unsupported, or the latest verified declaration differs in scope.                                      |
| `unavailable`  | An object collides with storage, a record is invalid, or the session lacks namespace context for comparison.                       |

Read the latest verified run by its database-assigned ordinal (a decimal string),
never by timestamp or completion order. The baseline checks that run against the
current registration and [snapshot compatibility](desired-schema-snapshots.md).
A newer incompatible success blocks fallback to an older one. New columns can
change the desired schema while retaining the same scope. Remapped columns or
changes in effective ownership can invalidate it. Redacted defaults make
`compatibility.comparison` unavailable even for a verified run. Checksums cannot
recover that evidence. A baseline describes an earlier verification. External
changes and executions with recording off can still cause drift. A
[migration report](migration-reports.md) compares that same baseline with a fresh
catalog observation and the current declaration.

Each request contains the selected policy and execution flags, start time, a v1
desired snapshot with its semantic profile and ownership, the semantic plan and
an ordered map from physical actions to plan step indexes. Plan and desired
checksums are separate SHA-256 hashes of the redacted representations. For
example, creating the same table with different columns can yield an identical
target-only plan. Each run has its own UUID, including adoption of an already
matching database and every subsequent no-op.

## Transaction boundaries and recovery

1. Under migration coordination, the runtime prepares a permitted program. A
   rejection before reservation leaves no durable request. Bootstrap and request
   reservation commit before application DDL. Failure here stops the application
   migration with an unchanged outcome. A lost reservation acknowledgement may
   leave a pending request.
2. The runtime reobserves under application locks. A changed program fails before
   application writes. SQLite uses separate `BEGIN IMMEDIATE` transactions for
   reservation, application and completion. It checks for a newer reservation
   after reacquiring the writer lock. A superseded writer stops. A late completion
   updates only its own pending run.
3. Ordinary application changes and convergence checks stay in one transaction.
   PostgreSQL retains the scoped advisory lock across transactions. For
   [concurrent indexes](concurrent-indexes.md), a checkpoint tracks acknowledged
   actions and the next uncertain phase. A failed checkpoint stops further
   phases. Inspect action indexes and recovery evidence before replanning.
4. A separate completion records the finish time and acknowledged outcome. Only
   converged, acknowledged successes advance the baseline. An acknowledged
   rollback can leave a failed run with rolled-back actions and the prior
   baseline intact. A partial or unknown outcome leaves uncertainty.

**A missing completion never proves rollback.** Progress is the last checkpoint
and may lag the database. Completion supersedes it. Loss of the application
commit acknowledgement leaves the outcome unknown. An audit failure after an
acknowledged commit preserves the known `applied` or `unchanged` outcome and
rejects execution. If only the completion acknowledgement was lost, the record
may already be readable. Inspect history and the catalog before explicitly
retrying. A fresh successful execution can establish a new baseline.

No further audit write runs on an unsafe session. A secondary recording failure
preserves the primary migration failure and adds cleanup evidence. Local errors
retain causes and defect information. A later session cleanup error does not
undo an acknowledged success.

## Storage, access and sensitive data

PostgreSQL creates `_stratom_history.runs` in a dedicated schema. Initialization
uses a transaction-scoped advisory lock shared across application scopes, a
second inspection at read committed isolation, the coordination timeout and
cancellation signal. First use needs permission to create a schema in the
database. Subsequent use needs schema usage and table read access, plus insert
and update for execution. SQLite creates `main.__stratom_migration_history` as
a STRICT table and requires a writable database for recording. Permission
failures propagate to the caller.

Both engines verify version markers and native structure before trusting storage.
Verified metadata stays outside reconciliation under `completeNamespace` and
`sync` even after opting out. Conflicting application targets and ambiguous
implicit drops fail closed. Explicit ordinary user tables can keep their names
when recording is disabled. Resolve collisions or unsupported versions explicitly.
The library never replaces an unknown object or upgrades storage automatically.

Records store structured targets, identifiers, types, outcomes and action indexes.
They omit raw connection strings, paths, SQL statements, parameters, literal
default values and error text. Keep secrets out of identifiers. Treat live
diagnostics, SQL previews and traces separately because they may include SQL
literals or native error details. Restrict direct access to the metadata and
protect backups. Scope keys separate applications within the API. They provide
no database access control, and checksums cannot authenticate a writer.

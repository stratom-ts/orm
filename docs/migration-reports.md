# Migration reports

[Documentation](README.md) | [Migrations](migrations.md) | [Migration history](migration-history.md)

Use `await db.migrate().report()` to see what changed since the last verified
migration. Enable [migration history](migration-history.md) on the client. The
report reads an existing baseline and never creates storage or records a run.

| Question                          | API                         | Comparison                                     |
| --------------------------------- | --------------------------- | ---------------------------------------------- |
| What changed in my application?   | `report.declared`           | Verified declaration to current registrations  |
| Where has the database diverged?  | `report.drift`              | Verified declaration to fresh catalog evidence |
| What would the next migration do? | `await db.migrate().plan()` | Live catalog to current registrations          |

For example, if both the application and database have lost `accounts.email`,
the report shows a declared removal and a missing live column on the same
Migration Target. The plan has no column action left. The report cannot say who
removed the column or why.

```typescript
const report = await db.migrate().report()
if (report.status === 'unavailable') {
  console.log(report.baseline)
} else {
  const { baseline, declared, drift } = report
  if (baseline.state === 'verified' || baseline.state === 'uncertain') {
    console.log(baseline.baseline?.runId, baseline.intervening)
  }
  console.log(declared.differences, drift.differences)
  if (report.status === 'incomplete') {
    console.log(declared.issues, drift.issues)
  }
}
```

## Reading the result

- **Complete** means the baseline is verified and both comparisons have sufficient
  evidence. Only a complete report with two empty difference lists establishes
  agreement within the managed scope at the time of the read.
- **Incomplete** preserves known differences. Inspect each comparison's `status`
  and `issues`. A partial or unacknowledged run after a verified baseline makes
  the report incomplete even when both comparisons are complete. Review
  `baseline.intervening` before deciding how to recover.
- **Unavailable** returns `declared: null` and `drift: null`. Inspect
  `baseline.state` and any `reason`. History may be disabled, missing, invalid or
  incompatible. An uncertain run without an earlier verified run cannot anchor
  a comparison. An incompatible newer verification blocks fallback.

Declared differences follow the [offline comparison](desired-schema-snapshots.md#compare-two-declarations-offline)
contract. A checked-in snapshot alone cannot establish a database baseline.
Explicit `renameColumn()` intent affects only the declared comparison. Invalid
intent makes that comparison unavailable. Drift checks original names, including
columns absent from the current registration. Neither comparison guesses renames.

Each drift difference has a structured `target`, a managed `property` and a
`kind` of `missing`, `extra`, `changed` or `invalid`. Additive ownership permits
extras. Private history storage is excluded. Ambiguous matches, unsupported
semantics, redacted defaults and incomplete catalog evidence can leave issues
even when checksums match. Reports omit raw SQL, bound values and native default
expressions. Identifiers and application property names remain visible.

## Read boundaries and failures

Each root report reads history and the catalog on one pinned transaction.
Transaction clients retain their caller's transaction. PostgreSQL requires
repeatable read or serializable for consistent drift evidence. At read committed
the report preserves declared changes and returns `drift.status: 'unavailable'`
with a `transactionIsolation` issue. SQLite uses the caller's existing transaction.

Query failures, invalid configuration and attempts to manage reserved history
storage can reject the call. A report never grants permissions, replays actions,
repairs drift or changes the behavior of `plan()`, `dryRun()` or `execute()`.
Those operations observe the database again and retain their usual guards and
unsupported-change diagnostics.

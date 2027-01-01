# Documentation

Start with [installation and basic usage](../README.md).

## Features

- **Schema-defined tables** — `defineTable(name, columns, options)` with Valibot `column` / `reference`
- **db0 connector** — `createDatabase({ connector, schemas })` owns the connection lifecycle
- **Desired-state migrations** — `db.migrate().plan()` / `.dryRun()` / `.execute()` with safe defaults, allowlist, and advisory lock
- **Typed CRUD** — reads with `db.from(Table).select`; writes with `db.insert(Table)`, `db.update(Table)`, and `db.delete(Table)`
- **Transactions** — callback API; nested calls use savepoints
- **Tagged errors** — `SchemaError`, `ValidationError`, `QueryError`, `MigrationError`, `DriverError`, and `InvariantError`, with guards for caught values

See [application and physical column names](column-names.md) for `column({ name })`, `naming: { columns: snakeCase }`,
query output rules, and migration behavior.

## User guides

- [Valibot and Zod provider parity](provider-parity.md) with paired schemas, storage evidence and differences.
- [Zod 4 tables](zod.md) with a SQLite quick start and supported schema subset.
- [Schemas and relations](schemas.md): table definitions, references, and shared browser schemas.
- [Column types and value mapping](column-types.md): inference, defaults, storage overrides, and mapping hooks.
- [Application and physical column names](column-names.md): column names and client naming rules.
- [Queries](queries.md): reads, writes, joins, raw SQL, subqueries, CTEs, and expression results.
- [SQL set operations](set-operations.md): UNION, INTERSECT, and EXCEPT.
- [Keyset pagination](keyset-pagination.md): cursor-based page reads.
- [Transactions and PostgreSQL cursors](transactions.md): transactions, row streams, batch reads, and serializable workflows.
- [Migrations](migrations.md): schema reconciliation, permissions, plans, and column renames.
- [Migration history](migration-history.md) for opt-in recording, verified baselines and interrupted runs.
- [Migration reports](migration-reports.md) for separating declared changes from live drift.
- [Desired schema snapshots](desired-schema-snapshots.md) for offline capture, storage and compatibility checks.
- [Reviewing declared schema changes](migration-review.md) for generating and verifying ordered review files.
- [Concurrent index execution and recovery](concurrent-indexes.md): PostgreSQL concurrent index operations.
- [Errors](errors.md): error guards, validation, and recovery.
- [Query tracing](query-tracing.md): diagnostics channels and physical SQL attempts.
- [SQLite production profile](dialects.md#sqlite-production-profile): connector setup, supported behavior, and limits.

## Contributor and maintainer guides

- [Contributing](../CONTRIBUTING.md): development checks and test profiles.
- [Pre-alpha releases](releasing.md): package publishing and release setup.
- [Dialect members](dialects.md): dialect interfaces and member implementation.
- [Catalog observation stages](catalog-stages.md): catalog acquisition and consistency checks.
- [Internal storage facts](storage-facts.md): logical storage facts and dialect boundaries.
- [Inference acceptance matrix](inference-acceptance-matrix.md): inference and mapping coverage.
- [Domain terminology](../CONTEXT.md) and [architecture decisions](adr/).
- Agent instructions: [domain docs](agents/domain.md) and [issue tracker](agents/issue-tracker.md).

## License

MIT. See [LICENSE](../LICENSE).

# Migration performance

Run the native migration benchmarks separately from correctness tests:

```sh
pnpm bench:migrations --outputJson .benchmarks/baseline.json
pnpm bench:migrations --outputJson .benchmarks/candidate.json --compare .benchmarks/baseline.json
```

The suite loads `.env`. PostgreSQL cases require `POSTGRESQL_URL` and skip when it
is absent. Each PostgreSQL fixture creates a unique `stratom_bench_` schema and
drops that schema during cleanup. SQLite uses a real in-memory database.
Local reports belong in the ignored `.benchmarks/` directory.

To isolate a dialect, size, or stage:

```sh
pnpm bench:migrations -t 'SQLite matching schema / 50 tables'
pnpm bench:migrations -t 'PostgreSQL.*catalog inspection'
```

## Workload and measurement boundaries

The first workload measures repeated migrations against matching, empty tables.
It covers 1, 10, and 50 tables. One root table has a text primary key. Every other
table has eight columns, a foreign key to the root, and two ordinary indexes.

Every benchmark cycle creates its own database fixture, migrates it, and checks
that both the captured and public Migration Plans have no steps. It also checks
that whole-plan lowering succeeds with no physical actions. Fixture preparation
and cleanup occur outside the measured iterations.
The benchmark runner awaits deferred fixture cleanup before the next cycle and
after the final benchmark. Tinybench 2 does not await asynchronous teardown hooks.

- **Catalog inspection** includes native SQL, decoding, and consistency checks.
  It uses an already open native connection, without client session acquisition.
- **Planning** uses a captured native catalog and resolved column-name map. It
  performs no SQL and still includes desired-schema analysis and reconciliation.
- **Lowering** uses a captured semantic plan and its Semantic Profile. This empty
  program measures fixed overhead, not the cost of lowering schema changes.
- **Public `plan()` and `dryRun()`** include normal client session handling and
  fresh catalog observations on each invocation.
- **Public `execute()`** includes normal coordination, authoritative preparation,
  transaction handling, and validation, even though no DDL is needed.

Stage timings are independent measurements. Do not add them to reconstruct
execution time: public execution can perform multiple catalog observations.

Each case warms up for at least 300 ms and samples for at least 1 second, with a
minimum of 20 measured iterations. Slow cases therefore take longer. Timing
results include mean, median, tail percentiles, sample count, and relative margin
of error. Benchmark errors fail the run, including errors during warmup.

## First optimization

SQLite index proof previously scanned the full schema inventory for each user
index. It also repeatedly resolved the same owner and index identifiers inside
those scans. The candidate selects the owner's index evidence once per table,
then reuses the owner key and index keys. It retains duplicate, missing, null
definition, ownership, and index-list consistency checks.

The [result summary](migration-performance-results.json) records the local baseline
and candidate. On the 50-table SQLite fixture, the controlled comparison measured
catalog inspection at 90.19 ms before and 75.55 ms after the change. Public no-op
execution measured 192.18 ms before and 177.02 ms after. Each case used 20 samples,
with relative margins of error of approximately 3–4%.

These
measurements guide the next experiment, rather than defining portable latency
targets. Repeat comparisons on the same idle machine and database service.
Compare error bounds and repeat promising changes before keeping them.

## Further workloads

This initial baseline does not measure fresh database creation, incremental DDL,
populated SQLite rebuilds, retained rename intent, concurrent index builds,
file-backed durability, or competing migration clients. Add separate workloads
for these cases before making performance claims about them. Changing workloads
must reset native storage outside each timed operation and verify data
preservation and convergence. Repeating `execute()` after one change otherwise
measures no-op migrations.

Keep catalog consistency evidence, Semantic Profile checks, coordination,
permissions, and final validation intact during optimization. Avoid persistent
catalog caches that could hide changes made by another client.

# Migration performance

## Measurement provenance

The result files below record successive historical experiments, not one comparison
of the final PR head against `main`. Their validation counts also belong to the
individual experiments: the PostgreSQL scalar-lookup pass ran 90 selected unit
tests and 44 selected native PostgreSQL tests; the later direct-field pass ran
2,430 full unit tests and 136 full PostgreSQL integration tests.

The original measured revisions are preserved on
[`benchmarks/migration-performance-history`](https://github.com/stratom-ts/orm/tree/benchmarks/migration-performance-history).
Fetch that branch to resolve the original full baseline and candidate SHAs in each
result file. The PR was subsequently rebased onto a newer `main`; rebased commits
are not substituted for the revisions actually measured. Baseline runtimes that
predate a workload need that experiment's benchmark harness carried back without
changing the runtime under comparison. Local paired diagnostics are described in
the result files and are not all standalone committed benchmark commands.

On rebased head `e38ff6b`, local verification passed 2,456 unit tests, 323 SQLite
integration tests, typecheck, lint, and formatting. The local PostgreSQL recheck
was blocked by ECONNREFUSED with Docker Desktop stopped. GitHub CI subsequently
passed both PostgreSQL integration jobs (Node 22.5.0 and 24) on that same head:
[CI run](https://github.com/stratom-ts/orm/actions/runs/46365345543).
These checks do not rerun or extend the historical performance measurements.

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
with relative margins of error of approximately 3Ã¢â‚¬â€œ4%.

These measurements guide the next experiment, rather than defining portable latency
targets. Repeat comparisons on the same idle machine and database service.
Compare error bounds and repeat promising changes before keeping them.

## Changing-schema workloads

```sh
pnpm bench:migrations tests/benchmarks/migrationChanges.bench.ts --outputJson .benchmarks/changes.json
```

Both dialects measure creation of ten related tables and addition of a nullable
column to a table with 1,000 existing rows. SQLite also measures a table rebuild
that removes a NOT NULL constraint while preserving an index and all 1,000 rows.

Every timed iteration gets a fresh isolated fixture, including warmup iterations.
Preparation creates the previous physical schema directly and inserts known
values. A preflight assertion checks that the expected semantic change is still
pending. Only public `execute()` is timed. Postflight assertions check an empty
Migration Plan, every retained id/value pair, and NULL values in the added column.
Setup, verification, and cleanup remain outside the measured time. The suite
installs Tinybench's per-iteration task hooks through its cycle setup callback.

## Subsequent hill climb

A CPU profile of the 50-table SQLite catalog identified two remaining costs:

- Reserved-name normalization used `filter` with `findIndex`, repeatedly folding
  and comparing the same names. A map now deduplicates in one pass and sorts the
  cached comparison keys. First-observed entries and collision diagnostics remain
  unchanged. The map lives only for one catalog observation.
- Index decoding searched schema definitions for automatic primary-key and unique
  indexes even though those paths never used the result. Only authored indexes
  now perform that lookup, with the requested comparison key computed once.

The result summary keeps the committed baseline, each candidate, and confirmation
runs separately. Small-workload fluctuations are recorded rather than treated as
proof that an unrelated path improved. PostgreSQL was unchanged in that pass.

Against commit `f2a7d00`, the combined candidate reduced the 50-table SQLite
catalog mean from 75.08 ms to 41.86 ms and no-op execution from 185.46 ms to
104.27 ms. A confirmation run measured 35.85 ms and 102.96 ms respectively.
These are local results. The smaller add-column workload was approximately
unchanged in the controlled repeat. Creation timings varied between runs.

## PostgreSQL catalog lookup pass

Native query timings and `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` identified the
constraint and index queries as the largest catalog costs. Their correlated
joins repeatedly scanned operator classes and relation attributes. The queries
now use scalar lookups through the existing catalog keys for operator-class
properties and column collations. Key ordering, missing-row behavior, and the
two catalog observations retain their existing meaning.

Native tests cover ordinary indexes, nondefault operator classes, explicit
collations, descending keys, partial indexes, INCLUDE columns, expressions, and
composite unique constraints. Column-specific collation checks also cover an
index whose collation matches its column but differs from the database default.

The [PostgreSQL result summary](postgres-migration-performance-results.json)
records full benchmark runs and two interleaved comparisons against `23df5cb`.
The initial separate-process runs were noisy, so the diagnostic alternated the
original and candidate constraint/index SELECTs at the operation-session
boundary. Each method ran 20 original and 20 candidate invocations after warmup,
against the same 50-table schema and one physical session. Every other query
used the current execution path. This isolates the SQL change without changing
coordination or validation.

The first paired run measured public planning at 119.51 ms before and 107.94 ms
after, and no-op execution at 371.99 ms before and 330.56 ms after. The repeat
measured 114.52/102.48 ms and 337.23/306.04 ms respectively. These local results
support a reduction in planning and no-op latency. They do not establish a
portable latency target or a precise gain for the changing-schema workloads.

The diagnostic also compared whole-row JSON removal and per-key lateral column
lookups. Neither was included: the retained scalar lookup change avoids version
branches and SQL optimization fences. The existing version-compatible metadata
queries continue to collect every consistency observation.

## Shared naming and planning pass

A CPU profile of pure PostgreSQL planning identified UTF-8 encoding during
physical-name measurement as its largest sampled function cost. Name generation
measured a growing prefix one scalar at a time even when the complete readable
prefix fit. Validation also encoded ordinary ASCII identifiers to count bytes.

The naming helper now returns a fitting prefix immediately and counts ASCII
strings by their code-unit length, which equals both their UTF-8 byte count and
their Unicode-scalar count. Non-ASCII measurement and truncation use the existing
paths. Digest input, generated-name format, and name limits retain their existing
meaning. Tests cover exact-fit and overflowing ASCII, accented text, emoji, and
a finite Unicode-scalar profile, alongside the existing fixed digest vectors.

The [naming result summary](migration-naming-performance-results.json) records
separate-process runs and paired comparisons with `e26f93a`, including a final
confirmation with the lint-approved implementation. The paired
diagnostic alternated the committed and candidate naming adapters against the
same captured catalog. Each of 30 pairs measured five complete plans per variant,
with pair order alternating to balance warmup and cache effects. Fresh-database
Migration Plans were also compared for exact equality in both dialects.

These measurements support lower planning CPU cost. Full no-op execution timings
did not establish a consistent PostgreSQL latency improvement. This pass makes
no such claim. A version-neutral JSON-extraction experiment was also recorded
and rejected because its constraint-query results were inconsistent.

Verification passed 169 unit tests and 201 native tests with one worker. One
earlier parallel run encountered a database-wide advisory-lock conflict in a
NOWAIT relation-lock test. Unique test schemas still share the database-wide
migration lock. With `lockTimeoutMs: 0`, another worker can cause rejection before
the intentional relation conflict, including on the final retry after rollback.
That file passed in isolation, and the committed revision passed the same
parallel selection, but those passes do not resolve the structural race. The
result summary records the root-cause analysis and serial verification separately.
The race recurred in Node 22.5.0 CI on review revision `a0b0225`. The test now
sets the destructive client's `applicationId` to its unique fixture schema, so
other workers cannot contend for that test's advisory lock. It still holds the
real relation lock and requires native `55P03`, then retries after rollback.
Production locking and the historical measurement results remain unchanged.

## Retained rename investigation

```sh
pnpm bench:migrations tests/benchmarks/retainedRename.bench.ts --outputJson .benchmarks/retained-rename.json
```

This workload performs a real physical rename before sampling, then compares
repeated migrations with and without the already-satisfied intent. It registers
ten tables and preserves 1,000 renamed values, including NULLs, plus a named
index. Before and after each benchmark cycle, both semantic plans must be empty,
the retained preview must have no actions, and every stored value must match.
Initial DDL, seeding, verification, and cleanup occur outside measured iterations.

The [retained-rename results](migration-retained-rename-results.json) contain two
native runs. The confirmation measured plain/retained execution at 18.66/34.99 ms
on SQLite and 122.00/304.36 ms on PostgreSQL. These are warmed local measurements
of this specific schema, not cold-start or portable latency targets.

At `bea9361`, retained intent requested rename dependency evidence on each observation. Avoiding
unnecessary dependency work for satisfied intent is a larger design opportunity.
It must retain authoritative re-observation, ownership, and dependency coverage
when an actual rename remains pending. This pass does not change that contract.
Callers can remove obsolete intent once all target databases have completed the
rename and the rollout no longer needs it. Do not remove intent still needed by
older databases. The README also requires removing obsolete intent before reusing
its old physical name.

One final PostgreSQL SQL experiment bypassed backing-index semantic checks only
when both the backing index and access method were absent, preserving their NULL
result and all catalog rows. Original and candidate results matched on ordinary
and wide schemas. The ordinary schema saved less than one millisecond per query,
while the wide-schema paired interval included no improvement. The candidate was
not adopted or advanced to an end-to-end optimization claim.

This investigation stopped small implementation tweaks at `bea9361`. The next
pass addresses the larger retained-intent opportunity below.

## Conditional rename dependency observation

Catalog requests can now decide whether wider dependency evidence is needed after
the normal owned snapshot is complete. The builder inspects the original column
evidence for this decision, using the same active-mapping check as the planner
without lowering the desired schema graph. The planner still validates the full
intent set before writes. Destination-only storage skips the wider read; any
pending rename retains complete dependency observation. Fresh tables also avoid
unnecessary dependency reads. Every snapshot resolves intent again, including
the authoritative observation and final convergence check. No result is cached
between observations or invocations.

Normal catalog consistency checks, ownership, whole-plan lowering, permissions,
relation locks, and final validation remain in place. Invalid intent still fails
at the planning stage. The extension contract retains boolean requests and adds
an optional predicate over owned evidence.

The [dependency result summary](migration-rename-dependency-results.json) compares
the previous runtime at `46fc256` with this change. In the confirmation run,
retained-intent execution fell from 39.33 to 19.03 ms on SQLite and from 320.27 to
124.94 ms on PostgreSQL. The first candidate run measured 18.69 and 118.82 ms.
Plain execution controls varied between runs; this change claims a reduction in
retained-intent overhead, not a separate improvement for plain migrations.

The benchmark now also resets a native rename before every timed iteration,
including warmup. Reset SQL and the assertion that exactly one rename is pending
run outside timing. Each iteration then checks convergence, an empty retained
preview, and all 1,000 stored values outside timing. This real pending-rename
workload fell from 35.00 to 28.50 ms on SQLite and from 320.68 to 254.85 ms on
PostgreSQL. Pending observations still fetch dependencies; final observation can
skip them after the rename succeeds.

These are warmed local, separate-process measurements with identical workload
code and settings, not randomized paired trials or portable latency targets.
The retained-intent result has two candidate runs; the pending-rename result has
one before/after run. An exploratory run that overlapped a test build was excluded.

Verification passed 1,442 migration-related unit tests and 207 native tests across
both engines, including coordination and concurrent indexes. New native tests
prove that satisfied intent skips dependency observation and that restoring the
source column makes the same builder request dependencies again. Both tests fail
against `46fc256` at the expected completed-rename observation check. Existing
tests retain inbound, opaque-dependency, rollback, and invalid-intent coverage.

## Larger schemas and real changes

```sh
pnpm bench:migrations tests/benchmarks/migrationScaling.bench.ts --outputJson .benchmarks/scaling.json
```

This workload registers 10, 50, or 100 tables on each engine. It adds one nullable
column to a populated table beside a related table graph. Every timed execution
performs real DDL: the new column is dropped outside timing before the next
iteration. Setup asserts exactly one `add_column` step. Each execution is followed
by untimed convergence and value checks for all 1,000 rows, including the new NULL
values. Catalog acquisition and planning against a captured catalog are measured
independently. Their timings must not be summed to reconstruct public execution.

Separate untimed traced executions record physical call counts and durations in
`.benchmarks/migration-scaling-profile.json`. They do not enable tracing on timed
executions. Cleanup is queued as soon as setup owns a prepared fixture, including
when subsequent tracing or verification fails.

The [scaling results](migration-scaling-results.json) record both engines and a
100-table repeat. At that size, the traced SQLite operation makes 2,602 catalog
calls; PostgreSQL makes 45. Counts are unchanged by the optimization. PostgreSQL
spends most traced time in catalog calls, with little time in the single native
DDL statement. SQLite also spends substantial time outside physical calls. These
trace durations are diagnostics from individual executions, not sampled latency
estimates or exact CPU measurements.

A SQLite CPU profile highlighted index decoding and owner validation, where
identifiers are repeatedly compared. SQLite's ASCII folding helper now returns
names without uppercase ASCII unchanged. Names requiring folding retain the
existing path. Non-ASCII letters keep their original meaning; there is no Unicode
case conversion. This follows the existing fast-path pattern in physical naming.
It does not cache catalog evidence or remove a consistency read.

The first 100-table SQLite comparison measured real execution at 201.84 ms before
and 171.17 ms after. The repeat measured 204.31 and 177.27 ms. Pure planning fell
from 9.75 to 6.92 ms in the first comparison and from 9.45 to 8.06 ms in the repeat.
Catalog-only timings were noisier, so this pass does not claim a consistent
catalog-only gain. These are warmed local measurements from separate processes,
not randomized paired trials or portable targets.
The fixture uses lowercase ASCII identifiers; mixed-case and Unicode tests verify
comparison semantics rather than schema-level performance for those names.

PostgreSQL was profiled at all three sizes and retained as an unchanged control
in the repeat. No PostgreSQL runtime change is included. Its control timings
varied between runs; this pass makes no PostgreSQL improvement claim. Further
work there should target a measured catalog-query cost, while preserving all
evidence and authoritative re-observation.

Verification passed all 2,420 unit tests and all 315 SQLite integration tests,
plus typechecking, type-aware lint, and formatting. New identity examples cover
unchanged names, ASCII boundary punctuation, mixed case, and non-ASCII letters.

## SQLite index-schema lookup

The next SQLite pass replaces repeated full-schema searches during index decoding
and owner validation with two lookup maps built from one ordered proof batch.
Index names use canonical index comparison keys; owners use canonical main
relation keys. Each map retains arrays of original rows, including duplicates.
Decoding retains the original first matching definition. Owner validation still
requires exactly one matching row, non-null native SQL, and agreement with the
native index inventory. The lookup is rebuilt for every observation.

The [index-lookup results](migration-index-lookup-results.json) compare `6e50969`
with the candidate. Separate-process results were mixed: the first 100-table
public execution comparison was noisy, including a long candidate outlier. The
repeat measured 172.53 ms before and 161.98 ms after. These runs alone do not
establish a precise improvement.

The 10- and 50-table separate-process candidate runs were slower for catalog
acquisition and planning. At 100 tables the catalog confirmation was 63.16 ms,
versus 63.34/64.95 ms in the baseline runs. Only the paired 100-table diagnostic
below supports a catalog reduction. These results do not establish a general
latency reduction across schema sizes.

A diagnostic therefore alternated original and candidate catalog modules against
the same 100-table native fixture. The modules differ only in table-proof code.
Full catalog snapshots were compared for equality before timing. After five
warmup pairs, 30 pairs per stage alternated invocation order. Public executions
performed a real nullable-column addition; native reset, convergence checks, and
verification of all 1,000 values ran outside timing.

Paired native catalog acquisition averaged 65.34 ms before and 59.50 ms after.
Public execution averaged 174.45 and 169.89 ms. The paired saving interval was
4.54Ã¢â‚¬â€œ7.15 ms for catalog acquisition and 1.20Ã¢â‚¬â€œ7.93 ms for public execution.
These local diagnostic intervals use paired elapsed-time differences. They are
not portable latency bounds. The supported public gain is modest; this pass does
not claim the larger separate-process result as a general improvement.

New tests cover case-equivalent names, duplicate schema rows, wrong owners,
missing SQL, unlisted definitions, input immutability, deterministic failures,
and a second observation after metadata changes. The targeted 92 tests pass
against both implementations. Verification also passed all 2,425 unit tests and
315 SQLite integration tests. The first full unit run found an extra top-level
test suite; placing the new cases in the existing documented suite resolved it.
Catalog SQL, consistency observations, ownership, and migration safety checks
are unchanged. PostgreSQL code is unchanged.

## PostgreSQL catalog acquisition

The next acquisition pass avoids whole-row JSON conversion when reading optional
constraint and index fields on PostgreSQL 15+. The already-observed server version
selects direct field access. PostgreSQL 12Ã¢â‚¬â€œ14 retain the existing JSON expressions,
so generated SQL never directly names a field absent from those catalogs. The
minimum supported version is unchanged. The relevant PostgreSQL 15 fields are
documented in [pg_constraint](https://www.postgresql.org/docs/15/catalog-pg-constraint.html)
and [pg_index](https://www.postgresql.org/docs/15/catalog-pg-index.html).

Index semantic checks now share one SQL fragment for standalone and backing
indexes. This retains operator-class, collation, ordering, expression, partial,
INCLUDE, and validity evidence. Column-specific delete actions still differ from
whole-key actions, and NULLS NOT DISTINCT remains unsupported portable semantics.
No catalog query, repeated observation, or final migration validation is removed.

The [acquisition results](postgres-catalog-acquisition-results.json) record a native
prototype and before/after benchmarks against `2afd668`. The prototype compared
full native catalog snapshots and raw constraint/index query rows for equality.
Thirty alternating pairs per query, following five warmup pairs, measured lower
query latency after replacing the JSON probes. These paired query measurements
isolate acquisition work; they are not paired public-execution timings.

For the 100-table real nullable-column workload, catalog acquisition measured
137.83 ms before, 125.90 ms in the first candidate run, and 126.01 ms in the
confirmation. Public execution measured 495.00, 439.13, and 436.76 ms respectively.
Every execution reset storage outside timing and verified convergence plus all
1,000 populated rows afterwards. These are warmed local PostgreSQL 18.4 results
from separate processes. Two candidate runs share one baseline; they do not
establish portable latency targets.

Unit coverage checks PostgreSQL 12, 14, the 15 boundary, and 18, including both
consistency observations. A native test creates NULLS NOT DISTINCT indexes and
constraints plus whole-key and column-specific SET NULL foreign keys, then
compares direct and compatibility table evidence for equality. The compatibility
test overrides the reported version on the same PostgreSQL 18.4 server; no native
PostgreSQL 12Ã¢â‚¬â€œ14 instance was run. SQLite acquisition remains unchanged in this
pass. Batching its per-table reads requires separate treatment of per-relation
acquisition failures and consistency evidence.

Verification passed all 2,430 unit tests and all 136 PostgreSQL integration tests,
plus typechecking, type-aware lint, and formatting.

## SQLite catalog acquisition batches

SQLite now reads columns, index inventories, and foreign-key inventories in
same-kind batches of at most 128 table names. Names remain bound parameters,
including quoted and dotted names. Each response carries its requested owner;
known empty inventories are retained explicitly. Singleton targets use the
original PRAGMA query shape, avoiding unnecessary CTE overhead. The queries do
not require SQLite JSON functions.

The existing field decoders still run in their original per-table order. Payload
errors remain local to their relation. An initial response whose owner cannot
be determined withholds the affected batch rather than assigning it elsewhere;
invalid final ownership evidence invalidates the observation. Driver awaits are
outside parser catches, preserving driver failures by identity. Native tests
exercise both the initial and repeated-read failure paths.

Every consistency observation performs fresh reads, including the separate
reservation-index check. Per-index `index_xinfo` reads, ownership, lowering,
coordination, and final convergence checks remain intact. There is no catalog
cache across observations or invocations.

The [batching results](sqlite-catalog-batching-results.json) compare `3d820a9` with
this change. An initial padded UNION prototype matched native catalog evidence
but was slower, and was rejected. A same-kind prototype improved timing without
wide rows. The actual implementation was then compared with the original module
against the same 100-table native fixture. Full catalog snapshots matched before
timing. Five warmup pairs preceded 30 measured pairs per stage, alternating order.
Public execution performed a real nullable-column addition; reset, convergence,
and checks of all 1,000 stored rows were outside timing.

Paired catalog acquisition averaged 62.57 ms before and 55.95 ms after. Public
execution averaged 162.21 and 141.79 ms. Their diagnostic paired-saving intervals
were 4.68-8.56 ms and 16.55-24.30 ms respectively. A separate traced execution
counted 2,602 catalog queries before and 1,216 after; coordination, lifecycle,
and DDL counts were unchanged. Batching reduces statement dispatches while
retaining the underlying metadata observations.

Separate-process public execution measured 165.69 ms before, 155.37 ms in the
first candidate run, and 141.75 ms in the final confirmation. The first candidate
was noisier; the paired result is the stronger evidence. A one-table control
motivated the singleton path. Its final public timing difference was within
measurement noise; no small-schema gain is claimed. These are warmed in-memory
SQLite 3.50.4 measurements, not file-backed durability or portable latency targets.

Verification passed all 2,430 unit tests and 322 SQLite integration tests. Native
cases cover 129-table chunk boundaries, empty inventories, quoted/dotted names,
payload isolation, missing and unexpected owners, changed second observations,
and driver invariant failures by identity. Existing scalar fixture responses are
packed into the batch envelope for unit tests; native tests execute the actual
batched SQL. Typechecking, type-aware lint, and formatting also passed.

## Index-member acquisition hill climb

The next pass compares merged baseline
`910148f930c86dfdc46209be4679b1cb8c3020c7` with committed runtime
`23cd9c84e3950c57cc77fa2bb9385cffd2f1da4e`. The
[result record](migration-member-performance-results.json) keeps raw paired samples,
summary intervals, separate-process results, regressions, and query-plan evidence.
These measurements are independent of the historical experiments above.

SQLite's fresh 100-table public trace attributed 1,184 of 1,227 SQL calls to
`index_xinfo`, totaling 27-32 ms. The candidate extends the existing same-kind
128-name batching path to index members, including the consistency recheck.
Singleton reads retain their original SQL. Each observation builds fresh maps.
The final 100-table trace reduced index-member calls from 1,184 to 12, and
total SQL calls from 1,227 to 55.
The response owner identifies the requested index. Decoding routes it back to
its observed table. Empty member arrays remain explicit evidence. A malformed
payload withholds its table. Unassignable initial ownership withholds the affected
batch, and invalid final evidence rejects the observation. Driver awaits remain
outside parser catches, preserving thrown values by identity.

PostgreSQL's fresh 100-table traces attributed 186-201 ms to constraint queries
and 113-128 ms to index queries across public execution. EXPLAIN showed member-name
joins repeatedly reading roughly 14 attributes per relation. Keyed lateral probes
with `OFFSET 0` retain the relation and attribute-number lookup in the inner
query. They preserve inner-join missing-row behavior, duplicate members, ordering,
and empty arrays. The observed probes read one attribute per member. This changes
three member-name lookups, not query count, metadata scope, or semantic checks.
The existing optional-field compatibility paths remain intact.

Confirmation used Node 24.12.0 and pnpm 11.15.1 on Windows 11 x64, an Intel
Core i5-12600 with 12 logical CPUs and 31.84 GiB RAM. SQLite was native in-memory
3.50.4. PostgreSQL was Docker Alpine 18.4 over loopback TCP. Each size used one
native fixture. Five warmup pairs preceded 30 measured pairs per stage, with
baseline/candidate order reversed on alternate pairs. Full catalog snapshots and
deterministic Migration Plans matched before timing. Each timed execution added
a nullable column. Native reset, convergence, and all 1,000 retained id/value
pairs were checked outside timing.

| Dialect / tables | Catalog baseline / candidate (ms) | Real execution baseline / candidate (ms) |
| ---------------- | --------------------------------: | ---------------------------------------: |
| SQLite / 1       |                       0.85 / 0.68 |                              2.89 / 2.76 |
| SQLite / 10      |                       5.59 / 5.17 |                            15.43 / 13.16 |
| SQLite / 100     |                     52.03 / 46.98 |                          140.76 / 121.30 |
| PostgreSQL / 1   |                     24.72 / 24.40 |                            82.10 / 84.11 |
| PostgreSQL / 10  |                     36.53 / 32.36 |                          119.46 / 115.76 |
| PostgreSQL / 100 |                   133.78 / 106.09 |                          439.18 / 364.66 |

The 100-table paired execution saving intervals were 15.54-23.39 ms for SQLite
and 68.25-80.80 ms for PostgreSQL. Intervals use the mean paired difference and
Student t with 29 degrees of freedom. They describe this local diagnostic, not
portable latency bounds. Both one-table intervals include zero. PostgreSQL's
10-table execution interval also includes zero. No execution gain is claimed
for those controls. SQLite's 10-table execution interval was 1.80-2.75 ms.

Initial prototypes are recorded separately from the committed confirmation.
The separate-process 50-table SQLite execution mean regressed from 69.14 to
72.99 ms, with 13.98% candidate relative margin of error. This result remains in
the record. The initial PostgreSQL prototype overlapped correctness work early
in its 10-table measurements. Confirmation ran without concurrent test work.
The original all-dialect run failed with PostgreSQL ECONNREFUSED while Docker
was stopped. After Docker started, one scaling attempt hit server startup.
The subsequent PostgreSQL baseline and paired confirmation completed.

The final standard scaling and retained-rename workloads also completed on the
committed runtime. Their results remain separate from paired confirmation.
PostgreSQL's 10-table catalog mean was 35.32 ms versus 32.10 ms in the baseline.
Its pending-rename execution mean was 210.93 versus 198.52 ms, with 10.30%
candidate relative margin of error. No pending-rename gain is claimed.
The result record retains these regressions and all measured stages.

Native SQLite tests cover 129-index chunk boundaries, quoted and dotted names,
fresh observations, explicit empty evidence, local payload failures, missing and
unexpected owners, changed rechecks, and driver-error identity on both reads.
Native PostgreSQL differential checks compare original and candidate rows for
composite primary and foreign keys, reversed key order, expression indexes,
INCLUDE columns, partial indexes, and empty tables. Existing native semantic
cases and the optional-field compatibility test also run. No native PostgreSQL
12-14 server or Node 22 runtime was used locally. SQLite timings exclude
file-backed durability. No evidence is cached across observations or invocations.

Verification of the committed runtime passed 2,460 unit tests and all 485 native
integration tests (332 SQLite and 153 PostgreSQL), plus typecheck, type-aware lint,
and formatting. Both standard benchmark files completed for both dialects.

The paired diagnostic sources are archived as
[SQLite](migration-sqlite-member-diagnostic.ts.txt) and
[PostgreSQL](migration-postgres-member-diagnostic.ts.txt). To reproduce, restore
one source under `tests/integration/sqlite/sqlite.indexPerformance.test.ts` or
`tests/integration/postgres/postgres.memberPerformance.test.ts`, respectively.
Export the baseline catalog at the SHA above to
`.benchmarks/index-baseline-catalog.ts` or
`.benchmarks/postgres-member-baseline-catalog.ts`. Rewrite its relative imports
for identity, tableProof, and normalize to the matching `@/dialects/...` paths.
Run the restored file with `pnpm exec vitest run --config vitest.integration.config.ts`.
Remove the temporary test afterward. The archived harnesses compare runtime
modules on one fixture and restore the adapter in a finally block. They are
measurement tools, separate from the permanent correctness tests.

## SQLite consistency comparisons

This experiment compares `0a5daf3950ef47bb6ca9d3a36906810230c04486` with
`9ad1e598a20d467c71376cb1a7960d9d0fa58ea1`. It is separate from the acquisition
experiments above. The [result record](migration-comparison-performance-results.json)
keeps raw paired samples, standard benchmark results, the CPU profile summary,
and rejected experiments.

A fresh profile of 50 native 100-table catalog observations identified recursive
observation serialization as the largest sampled JavaScript function. An initial
object-string construction rewrite did not show a reliable gain and was rejected.
The general serializer and proof-row ordering remain unchanged.

The retained change targets only consistency comparison. Each decoder constructs
rows with fixed field order and scalar string, number, or null values. A narrowed
private function type enforces that boundary. Native JSON serialization now encodes
each decoded row directly. Sorted row strings retain multiset equality, including
duplicate counts, while avoiding recursive key sorting and a second whole-array
serialization. Undefined evidence remains distinct from an explicit empty array.
All metadata reads, per-field validation, authoritative observations, ownership,
Semantic Profiles, coordination, and convergence checks remain intact. There is
no catalog cache across observations or invocations.

Measurement used the same Windows 11 x64, Intel Core i5-12600, 31.84 GiB machine,
Node 24.12.0, pnpm 11.15.1, and native in-memory SQLite 3.50.4. Fresh standard
scaling and retained-rename baselines preceded the change. Paired confirmation
used one native fixture per size, five warmup pairs, and 30 measured pairs with
alternating variant order. Full catalog snapshots and deterministic Migration
Plans matched. Each timed public execution added a nullable column. Reset,
convergence, and all 1,000 retained values were checked outside timing.

| Tables | Catalog baseline / candidate (ms) | Real execution baseline / candidate (ms) |
| ------ | --------------------------------: | ---------------------------------------: |
| 1      |                       0.79 / 0.71 |                              3.03 / 2.93 |
| 10     |                       7.48 / 6.95 |                            13.19 / 12.09 |
| 100    |                     47.59 / 40.70 |                          119.18 / 105.75 |

The 100-table paired saving intervals were 6.43-7.33 ms for catalog acquisition
and 11.34-15.53 ms for real execution. The 10-table execution interval was
0.79-1.42 ms. Its catalog interval and both one-table intervals include zero.
No gain is claimed for those controls. These are local diagnostic intervals
using Student t with 29 degrees of freedom, not portable latency bounds.

The committed runtime also completed the standard scaling and retained-rename
workloads. Separate-process baseline runs were noisier, so the paired comparison
supports the retained claim. All stage results remain in the record. This pass
does not claim a precise retained-rename gain from separate-process measurements.

A fresh PostgreSQL baseline used the native Docker Alpine 18.4 service. The next
prototype replaced three ordered member-name aggregates and empty-array fallbacks
with ordered ARRAY subqueries. Native query rows, full catalogs, and deterministic
plans matched at 1, 10, and 100 tables. No reliable latency gain followed. At
100 tables, public execution averaged 374.14 ms before and 382.51 ms after. The
paired saving interval included zero. The prototype was rejected, and PostgreSQL
runtime SQL remains unchanged in this pass.

Verification passed all 2,460 unit tests and 488 native integration tests
(335 SQLite and 153 PostgreSQL), plus typecheck, type-aware lint, and formatting.
New native tests reverse raw row and field order while varying ignored fields,
and reject duplicate index-member and foreign-key evidence introduced on recheck.
Existing malformed-response and driver-error identity tests still pass. Local
verification used Node 24 and PostgreSQL 18 only. File-backed SQLite durability
and native older PostgreSQL versions were not measured.

The [SQLite diagnostic](migration-sqlite-comparison-diagnostic.ts.txt) restores
under `tests/integration/sqlite/sqlite.serializationPerformance.test.ts`. Export
the baseline catalog and tableProof modules at the SHA above to
`.benchmarks/climb-next-sqlite-catalog.ts` and
`.benchmarks/climb-next-table-proof.ts`. Rewrite their relative dependency imports
to the matching `@/dialects/sqlite/...` paths, except that the baseline catalog's
tableProof import must reference `./climb-next-table-proof`. Run the restored file
with `pnpm exec vitest run --config vitest.integration.config.ts`, then remove it.
The [rejected PostgreSQL diagnostic](migration-postgres-array-diagnostic.ts.txt)
restores under `tests/integration/postgres/postgres.arrayPerformance.test.ts` and
runs on the unchanged PostgreSQL runtime without an extra baseline module.
The rejected serializer rewrite is preserved as a source patch in the result
record. Both rejected prototypes were uncommitted working-tree experiments.

## Percentage threshold and stopping point

The next pass starts at `476da15291366eeb76bfd9bd94086df3ae136b95` and retains
no new runtime change. The [threshold result record](migration-threshold-performance-results.json)
preserves the raw trials, source patches, fresh profile, baseline, and limits.

The default cutoff is a repeatable 5% reduction in real public execution time on
the 100-table changing-schema workload. Catalog-only gains are diagnostic evidence,
not a substitute for that outcome. A repeatable 2-5% gain may justify retention
when the implementation becomes simpler. Smaller gains do not justify continued
work in this pass. Two distinct profile-driven candidates below the default
threshold pause work on that dialect. Promising candidates still need smaller-schema
controls and confirmation on their committed runtime. No cumulative improvement
is inferred from historical experiments.

A fresh SQLite profile still identified serialization and batch-row grouping as
large JavaScript costs. Two distinct prototypes targeted those functions. Both
passed 92 selected unit tests and native snapshot/plan equality at 1, 10 and
100 tables. Each public execution performed a real column addition. Reset,
convergence, and all 1,000 retained values were checked outside timing.

| Candidate                                | 100-table public baseline / candidate (ms) | Time reduction |
| ---------------------------------------- | -----------------------------------------: | -------------: |
| SQLite: avoid envelope row copies        |                            128.47 / 129.57 |          -0.9% |
| SQLite: native JSON for flat scalar rows |                            182.16 / 196.42 |          -7.8% |
| PostgreSQL: scalar index-option check    |                            599.88 / 621.64 |          -3.6% |

Avoiding the SQLite row copy left the routing field in raw sorting work and did
not improve 100-table execution. The native JSON prototype preserved scalar key
order and getter snapshots, with the existing serializer as its fallback. Its
extra shape checks and reconstruction did not pay for themselves in this trial.
Both were rejected and restored. The envelope prototype's apparent one-table gain
is not attributed to the change: that singleton path does not call the modified
batch-grouping function. Its paired interval excludes zero, so this is unexplained
control/harness bias, not demonstrated random noise. This also limits confidence
in the larger-schema estimates. No runtime change was retained from this trial.

The PostgreSQL prototype replaced an index-option unnest predicate with
`coalesce(0 = all(index.indoption), true)`. Native booleans matched for NULL and
empty arrays, zeros, nonzero options, and NULL members. Native query rows, full
catalog snapshots, deterministic plans, convergence, and retained values also
matched. Its public saving interval included zero, so it was rejected. Together
with the earlier rejected ordered-ARRAY experiment, this reaches the PostgreSQL
stopping point. PostgreSQL catalog source is byte-identical across that earlier
experiment's baseline and this pass, so it remains a relevant independent trial.

All new paired trials used five warmup pairs followed by 30 measured pairs,
alternating variant order on one native fixture per size. This was Node 24.12.0,
pnpm 11.15.1, native in-memory SQLite 3.50.4, and Docker PostgreSQL 18.4 on the
same Windows x64 machine. System load was variable and the fresh separate-process
SQLite baseline was noisy. Each trial therefore has its own paired baseline.
These results are local diagnostic evidence, not portable latency bounds.
Lowering the default threshold to 2% would not change the retention decisions.

No runtime change or permanent test change remains. The original serializer,
batch routing, metadata reads, ownership, Semantic Profiles, coordination, and
convergence checks remain intact. Full unit/native suites from the prior proven
runtime were not needlessly repeated after restoring byte-identical source.
Typecheck, type-aware lint, and formatting pass. Older Node and PostgreSQL
versions and file-backed SQLite durability were not tested in this round.

The two SQLite source patches and raw samples are stored in the result record.
To reproduce either trial, export the baseline catalog and tableProof modules to
`.benchmarks/threshold-baseline-sqlite.ts` and
`.benchmarks/threshold-baseline-proof.ts`, with dependency paths rewritten as in
the preceding diagnostic instructions. The catalog must import its baseline
proof module via `./threshold-baseline-proof`. Apply the selected source patch
to the working runtime and reuse the SQLite paired diagnostic with its baseline
import redirected to `threshold-baseline-sqlite`. The
[PostgreSQL option diagnostic](migration-postgres-option-diagnostic.ts.txt) restores
under `tests/integration/postgres/postgres.thresholdPerformance.test.ts`. It
transforms SQL at the executor boundary and needs no source change. Run temporary
harnesses with the integration Vitest config, then remove them and restore source.

This is a stopping point for these workloads and the measured acquisition paths,
not a claim that no further optimization exists. Resume when a new profile or
workload identifies a different material cost.

## Archived diagnostic validation after review

The standalone confirmation harnesses now verify their ignored baseline modules
against the declared full Git revision before creating fixtures. Fetch that
baseline revision first when using a shallow checkout. Their output is
an object containing `baselineCommit`, the actual `candidateCommit` at HEAD,
`comparisonScope`, `baselineModuleSha256`, and `results`. The comparison scope is
the catalog modules on one shared current runtime and fixture. The comparison
harness also verifies its restored baseline tableProof module. Source and fixture
changes must be committed before using these confirmation scripts.

All paired plan checks now pass the same registration default as fixture setup.
Cleanup restores the exact original catalog method. SQL prototypes assert that
both constraint and index queries change on both observations before timing.
Standalone scripts create their output directory before creating fixtures.
Historical result samples and revision labels remain unchanged.

Review validation uses native smoke runs at 1, 10, and 100 tables, with separate
output files and one pair per stage. These are correctness checks, not new speed
measurements. Deliberate bad-baseline and no-op-transform probes fail before
sampling. An injected sampling exception restores the original catalog property
and closes the fixture. The embedded rejected serializer patch reconstructs its
recorded local-only content hash. That hash is not advertised as a published Git
object. The unexplained significant singleton control bias is retained as a
measurement limitation rather than called random noise.

## Further workloads

The suite does not yet measure concurrent index builds, file-backed durability,
or competing migration clients. Add separate workloads
for these cases before making performance claims about them. Changing workloads
must reset native storage outside each timed operation and verify data
preservation and convergence. Repeating `execute()` after one change otherwise
measures no-op migrations.

Keep catalog consistency evidence, Semantic Profile checks, coordination,
permissions, and final validation intact during optimization. Avoid persistent
catalog caches that could hide changes made by another client.

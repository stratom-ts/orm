# Contributing

Use Node.js 24 and the pnpm version in `package.json` for local development.

```bash
pnpm install --frozen-lockfile
```

## Checks

```bash
pnpm typecheck
pnpm lint
pnpm fmt:check
```

## Test profiles

`pnpm test:unit` runs deterministic semantic contracts, compiler and planning checks,
and injected-failure scenarios for both dialects. It opens no native database and
needs no database service or experimental SQLite flag.

Vitest discovers `*.test.ts` under `tests/unit/` and `tests/integration/` separately.
Keep native runtime imports out of unit specs and shared helpers. Type-only imports
are fine. Group related cases by behavior and choose descriptive names. The
[dialect guide](docs/dialects.md#registering-and-testing-a-member) describes naming
conventions and the two required registration entries per production member.
Run `pnpm test:unit tests/unit/architecture` to check dialect boundaries, contract
registration and profile configuration.

`pnpm test:integration:sqlite` runs native SQLite connector, query, migration,
physical lifecycle, database-file, and writer-lock scenarios. It needs Node >=22.5
and SQLite >=3.37, with no external service. Node 22.5 through 22.12 requires
`--experimental-sqlite`. The pinned pnpm needs a newer Node, so install dependencies
on Node 24 before switching to the minimum runtime and running Vitest directly:

```bash
NODE_OPTIONS=--experimental-sqlite node node_modules/vitest/vitest.mjs run --config vitest.integration.config.ts tests/integration/sqlite
```

The integration and coverage Vitest configurations build `@stratom/orm` once before
their workers run. The SQLite profile, including a direct Vitest invocation,
imports that fresh build in its package smoke test. The PostgreSQL profile tests source imports.
The unit profile does not build the package.

On PowerShell, set `$env:NODE_OPTIONS='--experimental-sqlite'` first, then run the
`node` command without the `NODE_OPTIONS=...` prefix. This environment variable
passes the flag to Vitest's worker processes.

On Windows, the integration configuration exposes garbage collection in test workers.
Node 22 SQLite statements can retain file handles after their database closes.
File cleanup collects unreachable statements before deleting temporary databases.
Connections still close explicitly, and cleanup errors still fail the tests.

`pnpm test:integration:postgres` runs native PostgreSQL scenarios. It needs a running
PostgreSQL service and `POSTGRESQL_URL`. The repeatable suite uses Docker Compose
and an isolated schema per test. Docker Desktop provides Compose on Windows and
macOS; Docker Engine with Compose is also supported on Linux. Copy the example
environment file, start the health-checked service, and run the dedicated command:

```bash
cp .env.example .env
docker compose up -d --wait
pnpm test:integration:postgres
docker compose down -v
```

On PowerShell, use `Copy-Item .env.example .env` for the first command.
PostgreSQL history tests create and remove temporary databases because the history
schema has a fixed address. Use the Compose role or a dedicated test role with
`CREATEDB` and permission to `SET ROLE pg_read_all_data` for the permission tests.
The application itself never needs `CREATEDB`.

`pnpm test:integration` runs both native profiles; `pnpm test` runs units followed
by both native profiles. These aggregate commands require both profiles' native
prerequisites and fail with a setup message when PostgreSQL is unavailable.
`pnpm test:coverage` measures units and both native profiles in one report, with
the same native prerequisites as `pnpm test`. CI runs units and both native
profiles on Node 24 and the minimum supported Node 22.5.0; only the
SQLite integration job needs the experimental flag on the minimum runtime.

## Further reading

- [Documentation](docs/README.md)
- [Pre-alpha releases](docs/releasing.md)
- [Domain terminology](CONTEXT.md)
- [Architecture decisions](docs/adr/)

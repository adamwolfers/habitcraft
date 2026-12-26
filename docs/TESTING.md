# Testing Guide

This document covers the testing infrastructure, conventions, and isolation strategies used in HabitCraft.

## Test Types

| Type | Framework | Location | Purpose |
|------|-----------|----------|---------|
| Backend Unit | Jest + Supertest | `backend/**/*.test.js` (colocated) | API endpoint and middleware testing |
| Backend Integration | Jest + Supertest | `backend/integration/` | Full database workflows; every response validated against `shared/api-spec/openapi.yaml` |
| Frontend Unit | Jest + RTL | `frontend/**/*.test.tsx` | Component and hook testing |
| Mobile Unit | Jest (`jest-expo` preset) + RNTL | `mobile/**/*.test.tsx` | React Native screen, hook, and util testing (80% coverage threshold) |
| Server Unit | `go test` | `server/**/*_test.go` | The Go server (the rebuild, habitcraft-vxln): request validation against the spec, handlers with the database faked |
| E2E | Playwright | `frontend/e2e/` | Full user journey testing |
| Acceptance | Playwright (TypeScript) | `acceptance/` | Four-layer ATDD: domain-language test cases run unchanged through each protocol driver. See [Acceptance Tests](#acceptance-tests-four-layer-atdd) |
| Mobile E2E | Detox | `mobile/e2e/` | The real app on a simulator or emulator against the test backend. CI runs the `@smoke` subset on Android. See [Mobile E2E (Detox)](#mobile-e2e-detox) |
| Doc Links | lychee | all tracked `*.md` | Relative links still resolve after files move |
| CI Path Filters | plain node + picomatch | `scripts/verify-ci-filters.js` | `ci.yml` path filters select the right jobs |
| Dependency Advisories | plain node + `npm audit` | `scripts/audit-advisories.js` | Weekly report of advisories new since `scripts/audit-baseline.json`; never gates a push |
| Beads Wiring | plain POSIX sh | `scripts/beads-doctor.test.sh` | `scripts/beads-doctor.sh` catches each way the beads hooks have broken |
| Database Backup | bash + docker | `scripts/db-backup.test.sh` | A backup restores into an empty database with the same rows; pruning and failures behave. See [Database Backup Round Trip](#database-backup-round-trip) |
| Test Collection | plain node + each runner's listing | `scripts/verify-test-collection.js` | Every `*.test.*` / `*.spec.*` file is collected by some runner |

### CI Path Filter Verification

The `detect-changes` filter block in `.github/workflows/ci.yml` decides which
jobs run. Its defects are invisible on inspection and never fail loudly — a
filter that matches nothing, or a file that triggers the workflow while matching
no filter, both produce a green run that tested nothing. Two such defects
shipped before this check existed.

```bash
npm run verify:ci-filters      # from the repo root
node scripts/verify-ci-filters.js [path/to/ci.yml]
```

It parses the live `filters: |` block, the `predicate-quantifier`, the `push` and
`pull_request` triggers' `paths-ignore` lists, and the job gates out of `ci.yml`
(rather than duplicating them, which would drift), evaluates patterns with
picomatch — the library `dorny/paths-filter` uses — and asserts five things:

1. A table of representative files yields the expected trigger decision and the
   expected set of true filter outputs.
2. No filter is dead: every filter matches at least one case.
3. No tracked file triggers the workflow while matching zero filters
   (`git ls-files` sweep).
4. No deploy job is gated on a filter that a test file can satisfy. Jobs that
   build, push or submit an artifact are detected from their own bodies, and
   every filter their `if:` reads is checked against the tracked test files. A
   deploy gated on a test-inclusive filter means a test-only commit ships a
   revision identical to the previous one (habitcraft-irq, -2db, -688).
5. The `push` and `pull_request` triggers declare identical `paths-ignore` lists,
   as the comment on the `pull_request` copy claims. Checks 1–4 evaluate the
   `push` list, so a path dropped from only the `pull_request` copy would leave
   them all passing while PRs fired the workflow for files `push` ignores
   (habitcraft-8mn). Only `paths-ignore` is compared — `push` also carries
   `branches: ['**']` and `tags: ['mobile-v*']` where `pull_request` carries
   `branches: [main, master]`, and that asymmetry is intentional.

Runs in CI as the `verify-ci-filters` job, gated on the `tooling` and `workflow`
filters — so it gates both itself and the config it checks.

**Limitation:** this verifies *pattern semantics* only. It cannot exercise
GitHub's own `paths-ignore` evaluation or the action's git diff behaviour, so it
complements a real push rather than replacing one.

### Doc Link Checking

Docs link between packages with depth-encoded relative paths (e.g.
`../../README.md`). Moving a directory up or down a level silently breaks
them, and a grep for the old path does not catch it. `lychee` verifies every
relative link still resolves.

Run locally the same way CI does:

```bash
docker run --rm -v "$PWD:/input" -w /input lycheeverse/lychee:latest \
  --config lychee.toml './**/*.md'
```

Configured in `lychee.toml`; runs via `.github/workflows/link-check.yml`, which
is separate from `ci.yml` because that workflow ignores markdown changes. Only
local files are checked — external URLs are skipped deliberately, since they
fail for reasons unrelated to this repo and would make the gate flaky.

**Limitation:** only markdown *links* are checked. Relative paths inside fenced
code blocks (shell commands like `cd ../..` or
`docker compose -f ../../docker-compose.test.yml`) are invisible to any link
checker and must still be updated by hand when a directory moves.

### Dependency Advisory Reporting

`npm audit` counts were never read by anything, which is how 132 advisories
accumulated across four packages before anyone noticed (habitcraft-ibob.5).
`scripts/audit-advisories.js` closes that, and the shape of it was a deliberate
decision rather than a default.

**It reports; it does not block.** An advisory appears when a third party
publishes, not when this repo changes. A gate on a push would redden the trunk
on a stranger's schedule for something nobody here can fix in the moment, and
that gate gets muted within a month. So the check runs on a weekly schedule via
`.github/workflows/dependency-audit.yml`, and a scheduled run that finds
something exits non-zero — GitHub emails the repo owner on a failed scheduled
run, and the findings land in the job summary. Runs triggered by a push to
`master` pass `--report-only`, so a lockfile change can never put master red.

**It compares against a baseline, not a threshold.** Raw counts are not a usable
signal here. `mobile/` reports dozens of advisories on its "production" surface
because npm marks `expo` as a production dependency, dragging the whole
Expo/Metro/Babel build toolchain in — almost none of which reaches a device. A
count gate would be permanently red or tuned until it said nothing. An allowlist
would need dozens of hand-written entries on day one and would itself rot. So
`scripts/audit-baseline.json` records what is currently accepted, and the script
answers the question that matters: what appeared since somebody last looked?

```bash
node scripts/audit-advisories.js            # what is new since the baseline
node scripts/audit-advisories.js --json     # same, machine-readable
node scripts/audit-advisories.js --update   # accept today's set as the baseline
```

Exit codes are 0 for nothing new, 1 for new advisories, 2 for an error. Every
package is audited with `--omit=dev`: a dev-only advisory is reachable solely by
someone already running this repo's code on their own machine, which is a
different risk from what a user's browser or phone touches.

The audited packages are `root`, `backend`, `frontend`, `mobile` and `web` (the
`PACKAGES` list in the script). `web/` is there because its build is embedded in
the Go server and runs in users' browsers. `acceptance/` is left out on purpose,
since it is test tooling that ships to nobody (habitcraft-pr1h). The Go `server/`
module is not covered by `npm audit` at all; govulncheck for it is habitcraft-vxln.21.

The baseline is generated — refresh it with `--update` after triaging, and do
not hand-edit it. `npm audit` reads the lockfile and queries the registry, so no
`npm ci` is needed to run any of this.

**Not part of `scripts/test-all.sh`.** That script exists to predict a CI run,
and this check deliberately never gates one. Advisory findings depend on the
registry rather than on the working tree, so a phase there would make a local
run fail for reasons the diff did not cause.

### Beads Wiring Check

`scripts/beads-doctor.sh` checks that the beads git hooks are really wired up,
because `bd doctor` does not run in embedded mode (habitcraft-gl9). What it
checks and where it runs are in CLAUDE.md, "Checking the wiring".

```bash
scripts/beads-doctor.test.sh
```

Each case builds a throwaway git repo, copies in the real `.husky/` hooks and
husky's `h` dispatcher, breaks one thing, and runs the doctor. It needs
`npm install` at the repo root, for `node_modules/husky/husky`. The real `bd` is
kept off PATH, and the last case asserts the recording stand-in was never
called.

**Shell trap it hit:** in POSIX `sh`, `VAR=value some_function` leaves `VAR`
set after the function returns. The harness sets and clears its knobs on their
own lines for that reason.

Runs in CI as the `verify-beads-doctor` job, gated on the `tooling` and
`workflow` filters. `tooling` covers both `scripts/**` and `.husky/**`, so a
hook edit that breaks the doctor's assumptions is caught on the commit that
makes it. It is also phase 11 of `scripts/test-all.sh`. It needs only `sh`, `git`
and the root `npm ci`, never `bd`, and it must stay that way, because CI has no
`bd` (habitcraft-308j).

### Database Backup Round Trip

`scripts/db-backup.sh` and `scripts/db-restore.sh` back the database up to
S3-compatible object storage and restore it (habitcraft-vxln.9.3; the
procedure is in [DEPLOYMENT.md](DEPLOYMENT.md#database-backups)). A backup
that has never been restored is not a backup, so the test does the whole trip:

```bash
scripts/db-backup.test.sh
```

It seeds a throwaway Postgres with the real migrations and
`shared/database/test-fixtures.sql`, backs it up to a throwaway RustFS
container (an S3-compatible store; MinIO no longer publishes a pullable
image), restores into an empty database, and compares every table's rows and
the schema as the catalogs describe it. It then checks retention pruning
(only the newest `BACKUP_KEEP` dumps stay, other objects are untouched) and
that a rejected upload, a missing bucket, an unreachable store, a failed
`pg_dump`, and a restore over existing data all exit non-zero without
changing what was there.

`pg_dump --schema-only` output is not compared, because Postgres deparses
some `CHECK` constraints differently after a dump: the same constraint,
written two ways.

It needs only docker and curl, with both images pinned by digest, and takes
about ten seconds. It runs in CI as the `verify-db-backup` job, gated on
`db`, `server`, `tooling` and `workflow`, and as phase 12 of
`scripts/test-all.sh`.

### Test Collection Check

Test files are named `*.test.*` in every package. Three of the repo's configs
match only that suffix (`backend/jest.config.js`, `mobile/jest.config.js`,
`mobile/e2e/jest.config.js`), so a file named `*.spec.*` there, or a test
dropped in a directory its package ignores, is never collected and the run goes
green without it (habitcraft-hxw3).

```bash
npm run verify:test-collection                    # from the repo root
node scripts/verify-test-collection.js [package...]  # backend frontend mobile web acceptance root
```

It finds every tracked or not-yet-added file matching `*.{test,spec}.{js,ts,...}`
and asks each runner of the owning package what it really collects —
`jest --listTests` for every jest config, `playwright test --list` for every
Playwright config, `vitest list` for `web/` — so the live configs are tested rather than a copy of their
globs. It fails on a test-shaped file that no runner collects, and on a runner
that collects nothing. `root` is everything outside the packages, where
no runner exists, so any test-shaped file there fails. Playwright lists only
files that contain tests, so an empty `frontend/e2e/*.test.ts` is reported too.

**Adding a test config?** Add it to `PACKAGES` in the script, or the files only
it collects are reported as orphans. `mobile/e2e/jest.smoke.config.js` is not
listed because it narrows by test name, not by file.

Phase 13 of `scripts/test-all.sh`. In CI, each package's unit-test job runs it
for that package and `root` after `npm ci`, and the `verify-ci-filters` job
runs it for `root` alone, so no job installs a package it does not already
need.

## Acceptance Tests (four-layer ATDD)

> **Status:** the DSL and the API and web protocol drivers are in
> [`acceptance/`](../acceptance/README.md). The behaviour the integration and
> E2E suites check has been ported to it (habitcraft-ccpl): accounts, sessions,
> profile, habits and completions, the spec's length limits, and the Node
> backend's known bugs as expected failures. It is green against the Node
> backend and the Next.js app, and it is a gate: the `acceptance-tests` CI job
> and phases 14, 25 and 26 of [`scripts/test-all.sh`](#all-tests) (habitcraft-a8dg).
> The `api` project also runs against the Go server, and passes there too
> (habitcraft-8ml9, habitcraft-vxln.5). The `spa` project drives the Vite app
> the Go server serves (habitcraft-vxln.8).
> It is the parity harness for the Node → Go rewrite. The Playwright E2E and
> integration suites below still run alongside it until they are retired.

HabitCraft follows Dave Farley's acceptance-test-driven development. **Every
user-facing bead starts with a failing acceptance test**, and the implementation
follows outside-in, with unit TDD underneath. The tests are written in
TypeScript and split into four layers:

| Layer | Knows about | Example |
|---|---|---|
| **Test cases** | The problem domain only. No selectors, URLs, status codes or fixtures | `habits.create("Morning run"); habits.checkOff("Morning run", today); today.shouldNotList("Morning run")` |
| **DSL** | Translating domain calls into driver calls; test isolation | Turns the alias `"Morning run"` into a unique name per test run, so tests never share data |
| **Protocol drivers** | One channel each: **API** (HTTP), **web** and **spa** (Playwright, one per web app), later native apps (WebdriverIO + Appium) | The web driver clicks; the API driver POSTs |
| **System under test** | — | The Node backend today, the Go server after the rebuild; the Next.js app today, the Vite SPA after |

Rules:

- A test case must run unchanged against every driver. If a scenario only makes
  sense on one channel, that's a sign it's written at the wrong level.
- Tests create everything they need through the DSL. **No shared fixtures**, so
  any test can run in any order or in parallel. This replaces the
  fixture-plus-`Date.now()` strategy described in
  [E2E Test Isolation Strategy](#e2e-test-isolation-strategy).
- The suite runs against **both** backends during the rebuild. Green on both
  is the cutover criterion.
- Call them **acceptance tests**, not "executable specifications": "spec" is
  already overloaded here (habitcraft-a8lq).
- **One exception: features whose user is a Go program.** The embedding API
  (habitcraft-vxln.6) has no HTTP or UI channel of its own to drive, so its
  acceptance test is Go: [`server/habitcraft/embed_test.go`](../server/habitcraft/embed_test.go)
  is a host app, outside the package, that migrates a Postgres schema of its
  own, mounts the handler and checks the events real requests produce. It
  still starts the bead, failing, and still speaks in the host's terms.
- **Not an exception, but a limit: state no public channel can make.** Users
  whose password the Node backend hashed after its XSS filter
  (habitcraft-ti91) cannot be created through the Go server's API, and the
  suite has no back door. So their sign-in is tested at the Go handler level,
  in `server/habitcraft/legacy_passwords_test.go`, which stores the user as
  Node left them. The port of Node's filter is checked against
  `server/habitcraft/testdata/node-password-transform.json`, which the real
  library wrote. Regenerate it with `node scripts/password-transform-fixture.js`
  while `backend/` exists. `--check` fails if it is stale. xss is pinned to
  the version that wrote it, and a backend unit test fails if the pin and the
  fixture's `xssVersion` disagree (habitcraft-xpd1).

## Post-deploy Smoke Check

`/health` passes on a `SELECT 1` while every habits request can 500
(habitcraft-0jq), so a deploy is checked by using the product once:

```bash
scripts/smoke-check.sh https://staging.example.org   # any base URL
scripts/smoke-check.sh http://localhost:3020         # server-test
```

It registers a throwaway `smoke-<ms>-<hex>@smoke.example.com` user, creates a
habit, checks it off today (UTC), reads both back, then deletes the account
and confirms it no longer answers. **The deletion runs whether or not the round
trip passed**: the old GCP smoke suite leaked a user on every run
(habitcraft-whs). If the deletion itself fails, the error starts with
`LEFT A USER BEHIND:` and names the email to remove by hand. It exits 0 only
when every step passed and the user is gone.

One run makes one register call and no logins, so it stays under the login
rate limit (5 per 15 minutes), and it is never retried, since a retry would
register a second user. Every response is checked against `openapi.yaml`, as
in the acceptance suite.

It reuses the acceptance suite's API protocol driver
([`acceptance/smoke/`](../acceptance/smoke/)) but is not part of that suite,
which assumes a disposable database. It needs `acceptance/` installed (`npm
ci`) and no browser. Its own tests,
`acceptance/smoke/smokeCheck.test.ts`, run the real command through a proxy in
front of `server-test` (`SMOKE_TEST_TARGET_URL`, default `:3020`): it passes,
it fails when the proxy turns every habits request into a 500, it leaves no
user behind either way, and it makes no logins. They are phase 27 of
[`scripts/test-all.sh`](#all-tests) and a step of CI's `acceptance-tests` job.
CI's `deploy-server-gcp` job runs the command against the staging hostname
after every deploy, and rolls back when it fails (habitcraft-vxln.9.5;
[DEPLOYMENT.md](DEPLOYMENT.md#routine-deploy)).

## Test Infrastructure

### Test Database

A separate Docker container runs the test database to avoid conflicts with development:

| Property | Value |
|----------|-------|
| Container | `docker-compose.test.yml` |
| Database | `habitcraft_test` |
| Port | 5433 (dev uses 5432) |
| Schema | Built from `server/schema/migrations/` by `habitcraft migrate` — the same migrations dev and production run (production applies them with dbmate until cutover) |

### Setup Scripts

Located in `scripts/`:

| Script | Purpose |
|--------|---------|
| `test-db-start.sh` | Start test database container |
| `test-db-stop.sh` | Stop test database container |
| `test-db-reset.sh` | Reset to clean state with fixtures |
| `test-db-fresh.sh` | Remove all data and start fresh |
| `db-recreate.sh` | Recreate the dev **and** test databases from `server/schema/migrations/` and check both reached the newest migration — the step for testing a new migration |

### Test Fixtures

Located in `shared/database/test-fixtures.sql`:

| User | Email | Password | UUID |
|------|-------|----------|------|
| Test User 1 | `test@example.com` | `Test1234!` | `11111111-...` |
| Test User 2 | `test2@example.com` | `Test1234!` | `22222222-...` |

Both users have sample habits with predictable UUIDs and sample completions.

### Environment Variables

| File | Purpose |
|------|---------|
| `backend/.env.test` | Test database connection, test JWT secret |
| `frontend/.env.test` | Test API URL |

## Running Tests

### All Tests

```bash
scripts/test-all.sh              # Run every gate CI runs, sequentially
scripts/test-all.sh --rebuild    # Rebuild containers first
scripts/test-all.sh --keep-going # Don't stop when a static check fails
```

The script runs **27 phases, one per CI step**, so a green local run predicts a
green CI run (habitcraft-19a). They are ordered cheapest-first:

| # | Phase | Command | Needs docker? |
|---|-------|---------|---------------|
| 1 | Backend Lint | `backend: npm run lint` | no |
| 2 | Frontend Lint | `frontend: npm run lint` | no |
| 3 | Frontend Typecheck | `frontend: npm run typecheck` | no |
| 4 | Mobile Lint | `mobile: npm run lint` | no |
| 5 | Mobile Typecheck | `mobile: npm run typecheck` | no |
| 6 | Web Lint | `web: npm run lint` | no |
| 7 | Web Typecheck | `web: npm run typecheck` | no |
| 8 | Generated Schema Check | `scripts/schema-dump.sh --check` | daemon only |
| 9 | Generated API Artifacts Check | `npm run api:codegen -- --check` | no |
| 10 | OpenAPI Breaking Changes | `scripts/openapi-breaking.sh` | daemon only |
| 11 | Beads Wiring Tests | `scripts/beads-doctor.test.sh` | no |
| 12 | Database Backup Round Trip | `scripts/db-backup.test.sh` | daemon only |
| 13 | Test Collection Check | `scripts/verify-test-collection.js` | no |
| 14 | Acceptance Typecheck | `acceptance: npm run typecheck` | no |
| 15 | Acceptance Review Page | `acceptance: npm run review:check && npm run test:review` | no |
| 16 | Server Lint | `scripts/go-lint.sh` (gofmt, go vet), then `scripts/go-api-check.sh` (apidiff against the last `server/v*` tag) | no |
| 17 | Mobile Unit Tests | `mobile: npm run test:coverage` | no |
| 18 | Web Unit Tests | `web: npm run test:coverage` | no |
| 19 | Server Unit Tests | `server: go test -race ./...` | no |
| 20 | Server Store Tests | `server: go test` of the store, `Migrate` and embedding tests on the test database | yes |
| 21 | Backend Unit Tests | `backend: npm test` | yes |
| 22 | Frontend Unit Tests | `frontend: npm test` | yes |
| 23 | Backend Integration Tests | `backend: npm run test:integration` | yes |
| 24 | E2E Tests | `frontend: playwright, 3 shards` | yes |
| 25 | Acceptance Tests | `acceptance: playwright test --project api --project web` | yes |
| 26 | Acceptance Tests (Go server) | `acceptance: playwright test --project api --project spa` against `server-test` | yes |
| 27 | Post-deploy Smoke Check Tests | `acceptance: playwright test -c playwright.smoke-test.config.ts` against `server-test` | yes |

Notes on that table:

- **Phases 1–16 fail fast.** All sixteen always run (so you see every static error
  at once), but if any failed the script stops before starting containers and
  marks the remaining phases `⏭️ (not run)`. Lint and typecheck are seconds of work and
  the docker phases are many minutes, so this is the main practical win of the
  ordering. `--keep-going` runs everything regardless.
- **Phases 8, 10 and 12 need the docker *daemon*, but not the compose stack.**
  `scripts/schema-dump.sh` starts a throwaway postgres of its own, applies
  the migrations with `habitcraft migrate`, dumps the result, and diffs it
  against the committed `server/schema/schema.sql`; the whole phase is about
  ten seconds. It sits in the
  fail-fast group deliberately — a docker daemon that is down should be
  reported here rather than after several minutes of lint and typecheck. In CI
  the same check is the `verify-schema-dump` job. See
  [db/README.md](../db/README.md#the-generated-schema-dump-schemasql) for why
  the dump is generated rather than hand-maintained. Phase 12,
  `scripts/db-backup.test.sh`, likewise brings up its own postgres and S3
  store; see [Database Backup Round Trip](#database-backup-round-trip).
- **Phases 9 and 10 are the API contract's two halves.** Phase 9 regenerates
  each consumer's `api.generated.ts` and `apiLimits.generated.ts`, the
  backend's CommonJS `apiLimits.generated.js` and the Go server's
  `server/internal/api/api.gen.go`, from
  `shared/api-spec/openapi.yaml` and diffs them against the committed files, so
  a spec edit that skipped `npm run api:codegen` fails here — the same idea as
  phase 8, one layer up. The limits a migration states in SQL are held to the
  same numbers by `backend/validators/apiLimits.test.js`, which runs with the
  backend unit tests rather than here. Phase 10 asks the different question of whether the
  spec change is safe to ship at all: it runs oasdiff (in a pinned container,
  hence the daemon) against `origin/master` and fails on a change that would
  break a client already deployed. In CI these are the `verify-api-codegen` and
  `verify-openapi-breaking` jobs. See
  [shared/api-spec/README.md](../shared/api-spec/README.md).
- **Backend has no typecheck** — it is plain JS with no `typecheck` script. Its
  absence is correct, not a gap.
- **Mobile runs `test:coverage`, not `test`.** `mobile/jest.config.js` enforces
  an 80% `coverageThreshold`, and that threshold only applies under `--coverage`
  — plain `npm test` would silently skip a gate CI enforces. Backend and
  frontend have no thresholds, so they use plain `npm test` and skip the
  instrumentation cost. Web runs `test:coverage` too, as its CI job does.
- **The web app's build has no phase of its own.** `server/Dockerfile` builds
  it and embeds it in the Go binary. The script rebuilds `server-test` when it
  starts the docker services, before phase 20, and stops there if the web app
  does not build. In CI the `web-unit-tests` job runs `npm run build` as its
  last step.
- **The Go server needs Go installed**, for phases 9, 16, 19 and 20
  (oapi-codegen runs as a `go tool` pinned in `server/go.mod`). The script
  checks for it up front, alongside each package's `node_modules`.
- **Phase 20 runs the Go server's store tests against Postgres.** Phase 19
  runs the same tests against an in-memory fake; with
  `HABITCRAFT_TEST_DATABASE_URL` set they also run against the real schema, so
  the SQL and the fake are held to one set of rules (habitcraft-vxln.4). They
  make their own users and need no reset. The phase also runs the `Migrate`
  tests and the embedding acceptance test (`embed_test.go`), which each work
  in a throwaway Postgres schema. In CI the `server-unit-tests` job
  starts a migrated Postgres of its own and runs both in one `go test`.
- **Phase 25 runs the acceptance suite against the stack phases 21–24 already
  use**, with no database reset: the DSL makes a fresh user for every test.
  It needs `acceptance/` installed (`npm ci`) and, once, `npx playwright install
  chromium` there for the `web` project. In CI it is the `acceptance-tests` job,
  which `run-migrations-gcp` waits on, so it gates every deploy.
- **Phase 26 runs the `api` project again, against the Go server**
  (`server-test` on :3020, same database and JWT secret, habitcraft-8ml9),
  and the `spa` project, which drives the Vite app that server serves
  (habitcraft-vxln.8). The web project stays on Node, because `frontend-test`
  talks to `backend-test`. A feature Go or the SPA has not built yet is marked
  with `knownBug('<its bead>')` and expected to fail there (see
  [acceptance/README.md](../acceptance/README.md#known-bugs)).
  The script rebuilds `server-test` on every run, since the
  dependency hash only covers the `package-lock.json` files. In CI it is a
  second step of the same `acceptance-tests` job.
- **Phase 27 tests the post-deploy smoke check** against `server-test`, the
  image a deploy ships (see [Post-deploy Smoke Check](#post-deploy-smoke-check)).
  In CI it is a third step of the `acceptance-tests` job.
- **Every phase must report exactly one result.** The summary count is asserted
  against `TOTAL_PHASES` before exit; if they disagree the run fails with an
  internal error rather than reporting green. That guard exists because the E2E
  phase sits inside a conditional wrapper (see the shard guard below), and a
  phase edited across that boundary would otherwise vanish silently.

Each phase runs under a wall-clock timeout (see `TIMEOUT_*` at the top of
`scripts/test-all.sh`), so a wedged or leaked handle fails that phase instead of
stalling the whole suite. A phase killed this way is reported as
`⏱️  TIMEOUT: phase exceeded Ns` and is distinct from an ordinary test failure.
Raise the relevant `TIMEOUT_*` value if a phase legitimately outgrows its budget.

Each watchdog is spawned under job control (`set -m`) so it is its own process
group leader, and cancelling one uses `kill -- -$PID` to take the group. Killing
only the watchdog subshell would leave its `sleep` running as an orphan holding
the script's stdout open, which makes any piped or captured invocation
(`| tail`, `| tee`, `$(...)`, a CI log collector) hang silently for the full
timeout *after* the suite has already finished — habitcraft-da5. Keep both
halves if you touch the watchdogs.

### Backend

```bash
cd backend
npm test                      # Unit tests
npm run test:integration      # Integration tests (requires test db)
```

### Frontend

```bash
cd frontend
npm test                      # Unit tests
npm run typecheck             # Type check (Jest/SWC does NOT check types)
npm run test:e2e              # E2E tests (headless)
npm run test:e2e:ui           # E2E tests with Playwright UI
npm run test:e2e:headed       # E2E tests in visible browser
npm run test:e2e:report       # View last test report
```

### Mobile

```bash
cd mobile
npm test                      # Unit tests
npm run test:coverage         # Unit tests + the 80% threshold CI enforces
npm run typecheck             # Type check
npm run lint                  # ESLint
```

For the device suite, see [Mobile E2E (Detox)](#mobile-e2e-detox).

## Mobile E2E (Detox)

`mobile/e2e/tests/` holds 37 cases: `auth.test.ts` 14, `habits.test.ts` 10,
`logout.test.ts` 8, `offline.test.ts` 5. They drive the built app on an iOS
simulator or Android emulator. Every request goes to the real backend from
`docker-compose.test.yml`.

### Before the first run

1. **Start the backend.** The app talks to `localhost:3010`.
   ```bash
   docker compose -f docker-compose.test.yml up -d --wait backend-test
   ```
   On Android, Detox reverses port 3010 into the emulator (`reversePorts` in
   `mobile/.detoxrc.js`), so `localhost` works there too.
2. **Generate the native project.** `mobile/android/` and `mobile/ios/` are
   gitignored. Run `npx expo prebuild -p android` or `-p ios` in `mobile/`.
   Prebuild also applies `@config-plugins/detox`, which the Android test APK
   needs (habitcraft-bqhe.1).
3. **Platform tools.**
   - iOS: `applesimutils` (`brew tap wix/brew && brew install applesimutils`).
     Pick the simulator with `DETOX_IOS_DEVICE` (default `iPhone 17`).
   - Android: `ANDROID_HOME` or `ANDROID_SDK_ROOT` must be set. Gradle needs it,
     and so does `clearDeviceSession()` in `mobile/e2e/config/testSetup.ts`,
     which shells out to `adb`. Use JDK 17–24. Gradle 8.14.3 rejects JDK 25;
     Android Studio's bundled JBR 21 works. Pick the AVD with `DETOX_AVD_NAME`
     (default `Pixel_7_API_34`). Give it 4 cores and 4 GB. A 1-core, 2 GB AVD
     ANRs on app startup.

### Building and running

**Build before you test.** Expo inlines `EXPO_PUBLIC_*` variables into the JS
bundle at build time. The `e2e:build:*` scripts set `EXPO_PUBLIC_E2E=1` and
`EXPO_PUBLIC_API_BASE_URL`. To point the suite at another backend, set
`E2E_API_URL` and **rebuild**. Re-running the tests does not change the URL.

```bash
cd mobile

# Android: use release. A debug build ANRs on startup under instrumentation
# (habitcraft-bqhe.19).
npm run e2e:build:android:release
npm run e2e:test:android:release:smoke   # the CI gate
npm run e2e:test:android:release         # all 37

# iOS: release needs nothing else running.
npm run e2e:build:ios:release
npm run e2e:test:ios:release

# iOS debug loads its bundle from Metro, so start Metro first.
npm run e2e:metro                        # in another terminal
npm run e2e:build:ios
npm run e2e:test:ios:smoke
```

`e2e:test:ios*` runs `e2e:prepare:ios` first
(`mobile/scripts/prepare-ios-simulator.sh`). It turns off the AutoFill
password prompt and clears the keychain. Both would otherwise fail the suite.

### The smoke gate and the full suite

CI runs 12 of the 37 cases: `auth` 2, `habits` 5, `logout` 5. Selection is by
test name:

- A case is in the gate when its name contains `@smoke`.
- `mobile/e2e/jest.smoke.config.js` sets `testNamePattern: '@smoke'`.
  `mobile/e2e/jest.config.js` runs everything.
- `DETOX_JEST_CONFIG` picks the config. `mobile/.detoxrc.js` reads it. The
  `:smoke` scripts set it.

**A new test is not in the CI gate unless you tag it `@smoke`.** What the gate
leaves out, and why, is recorded on habitcraft-bqhe.12.

Do not filter with `detox test -t '<pattern>'`. Detox re-invokes jest through a
shell. An unescaped `|` in the pattern kills the run with EPIPE, exit 127
(habitcraft-bqhe.17). Put the pattern in a jest config instead.

### In CI

The `mobile-e2e-tests` job in `.github/workflows/ci.yml` runs
`e2e:test:android:release:smoke` on `ubuntu-latest`. It uses an Android
emulator because macOS runners have no Docker, and the job needs the
`docker-compose.test.yml` backend (habitcraft-bqhe).

- **When it runs:** any change under `mobile/`, `backend/`, `db/` or `shared/`,
  to the docker test infrastructure, or to `ci.yml`. A frontend-only change
  skips it.
- **What waits on it:** `run-migrations-gcp`, and through it both GCP deploys,
  and `build-mobile-preview`.
- **The emulator:** `google_apis`, API 34, x86_64, `pixel_6` screen. The Play
  Store image was starved by Play services on first boot (habitcraft-bqhe.19).
  Without a screen profile the AVD is 320x640, and the habit form's submit
  button falls below the fold (habitcraft-bqhe.21). On a cache
  miss the job boots it, runs `mobile/scripts/settle-android-emulator.sh`, and
  caches the snapshot. Later runs restore that settled snapshot.
- **On failure:** Detox logs and screenshots of the failing cases are uploaded
  as the `detox-artifacts` artifact, kept for 30 days. A failure before any
  test runs, such as the emulator failing to boot, leaves nothing to upload.

### Writing a test

- **Sign in with `launchAuthenticated()`, not the login form.** It passes
  tokens as launch arguments (`mobile/src/lib/e2eSession.ts`). Typing a
  password on iOS raises the AutoFill prompt, which stalls Detox
  (habitcraft-bqhe.11). Type credentials only when the form is the subject:
  `auth.test.ts`, and the log-in-again case in `logout.test.ts`.
- **"On the dashboard" means `waitForDashboard()`.** It waits on
  `dashboard-header`. Do not assert `toBeVisible()` on `dashboard-screen` or
  `habit-list`. Detox counts the habit cards as covering their container, so
  those checks fail once enough habits exist. Assert visibility on a small,
  fixed-size element, not on a container whose content grows.
- **Form testIDs are composed.** `mobile/src/components/FormField.tsx` builds
  four ids from one `testID`: the input itself, `<id>-error`, `<id>-hint` and
  `<id>-reveal`. Grepping `mobile/src/` for `register-password-input-error`
  finds nothing, because the string is built from a template. It is not a
  broken reference. `-error` and `-hint` never appear together, so asserting
  one of them is an assertion about the form's state.
- **Every file starts logged out.** `mobile/e2e/config/perFileSetup.ts` calls
  `clearDeviceSession()` once per file. On iOS that is `simctl keychain reset`.
  On Android it is `adb shell pm clear`. Restoring the screen between tests is
  covered under [UI State Isolation](#ui-state-isolation).
- **Offline means the device is offline.** The app reads connectivity from
  NetInfo, so `device.setURLBlacklist()` cannot make it go offline. Use
  `setDeviceOnline()` from `mobile/e2e/config/testSetup.ts`, which runs
  `adb shell svc wifi|data disable|enable` (habitcraft-bqhe.10). Do not use
  airplane mode: on the emulator it briefly brings a network back while it is
  still on, and that blip puts the app online partway through a test file.
  `offline.test.ts` runs on Android only. On iOS it shows as skipped, because
  the simulator shares the Mac's network and has no switch to turn off.
- **Check the backend for anything that has to sync.** `fetchHabitsViaApi()`
  reads what the server actually holds. Seeing the change on screen proves only
  that the app's cache agrees with itself.

The mobile auth screens themselves are described in
[AUTHENTICATION.md](../AUTHENTICATION.md#mobile-implementation-react-native--expo).

### When a run fails for no visible reason

- **A cold-booted Android emulator is not ready at `sys.boot_completed=1`.**
  For about 15 minutes its load average stays high. The symptoms are a
  `beforeAll` timeout, or `Waited for the root of the view hierarchy to have
  window focus`. Neither points at the emulator. Run
  `mobile/scripts/settle-android-emulator.sh` first. It waits for the load to
  stay low and closes stray ANR dialogs.
- **`PID still not available` on Android.** `am instrument` exited without
  starting the app, and Detox spent about 100s polling for a process that never
  appeared. It shows up as a `launchApp` failure, often inside a `beforeEach`.
  Every launch in `mobile/e2e/config/testSetup.ts` retries this once and logs
  `[e2e] launch attempt 1/2 failed` when it does (`launchRetry.ts`,
  habitcraft-nu7h). A crash after the app starts is not retried. If that warning
  turns up regularly in CI logs, find the cause instead of adding attempts.
- **`Can't find service: package` on Android.** The emulator's
  `system_server` has died. Run `adb emu kill` and let Detox cold-boot it.
- **iOS build fails in the Hermes script phase with `No such file or
  directory`.** `mobile/ios/.xcode.env.local` pins `NODE_BINARY` to an absolute
  path. Point it at your current `node`.
- **Duplicate `libhermestooling.so` on an Android build.** The Gradle tasks in
  `mobile/.detoxrc.js` are scoped to `:app:` on purpose. A bare
  `assembleAndroidTest` builds every library module's test APK, and
  `react-native-worklets-core` fails that build.

## E2E Sharding (and why the shard count is not arbitrary)

`scripts/test-all.sh` and the CI matrix both run the E2E suite in **3 parallel
shards**. That number is a constraint, not a preference.

`playwright.config.ts` sets `fullyParallel: false`, so **Playwright shards by
file, not by test**, and it assigns each test file to the shard its *first* test
falls into. There are 4 eligible test files of very uneven size — `auth` (30),
`completions` (33), `habits` (11), `landing` (10) — so asking for more shards
than the layout can fill leaves one with nothing to do. At 4 shards the split
was `30 / 33 / 0 / 21`: shard 3 ran no tests for weeks (habitcraft-u1o).

An empty shard fails silently in both directions:

- it **exits 0**, so the runner prints `✅ Shard 3/4 passed`;
- it prints **no `N passed` line at all**, so it contributes nothing to the
  summary and its absence looks like a dropped grep match rather than a shard
  that never ran (habitcraft-7oz was filed as exactly that misreading).

`--pass-with-no-tests` does **not** protect against this. Playwright's
no-tests-found failure applies to discovery, *before* sharding; an empty shard
slice still exits 0 (verified on Playwright 1.57.0).

### The guard

`scripts/check-e2e-shards.sh` is what catches drift:

```bash
./scripts/check-e2e-shards.sh 3      # every shard 1..3 has tests, and they sum to the full suite
./scripts/check-e2e-shards.sh 3 2    # just shard 2 (used per CI matrix job)
```

`test-all.sh` runs the all-shards form before launching any shard, and each CI
matrix job runs the single-shard form before downloading browsers or starting
containers. Both fail the run if a shard is empty.

**If you add, remove, split, or substantially resize a test file, re-run the
guard.** When it fails, adjust the shard count in `E2E_SHARDS`
(`scripts/test-all.sh`) and the `shard:` matrix (`.github/workflows/ci.yml`)
**together** — they must stay in sync.

## E2E Test Isolation Strategy

A test must not depend on anything the test before it left behind. There are
two kinds of leftover, and they need different answers:

| Leftover | Answer |
|---|---|
| **Data** — habits, completions, profile fields | Create unique entities; never modify fixtures. Covered directly below. |
| **UI state** — the screen, an open modal, the selected tab | Restore a known screen in a `beforeEach` hook. See [UI State Isolation](#ui-state-isolation). |

Both apply to the Playwright suite (`frontend/e2e/`) and the Detox suite
(`mobile/e2e/`).

### The Problem

Tests that modify fixture data (habits, user profile, completions) without restoration cause:
- Cross-test dependencies
- Failures when test order changes
- Flaky tests in parallel execution

### The Solution

**Create unique test data instead of modifying fixtures.**

### Data Strategy

| User | Role | Usage |
|------|------|-------|
| User 1 (`test@example.com`) | **READ ONLY** | Login for read-only operations, fixture habit viewing |
| User 2 (`test2@example.com`) | **Validation reference** | Never logged in as; only used for "email already taken" checks |

**Key rule:** All data-modifying tests create unique entities with `Date.now()` timestamps.

### Implementation by Test File

#### `e2e/habits.test.ts` — Habit Update Tests

```typescript
// Helper creates unique habits with timestamp
async function createTestHabit(page: Page, name: string) {
  const uniqueName = `${name}-${Date.now()}`;
  // ... create habit via UI
  return uniqueName;
}

// Each test creates its own habit before testing
test('should update habit title', async ({ page }) => {
  const habitName = await createTestHabit(page, 'Update Title Test');
  // ... test the update
});
```

All 5 update tests create their own habits before testing.

#### `e2e/auth.test.ts` — Profile Management Tests

- Profile update tests register unique users before testing
- "Email already taken" tests create unique users, then check against User 1's email
- Profile Modal describe block creates unique users for each test
- The delete-account test registers its own user and destroys it; it never
  deletes a fixture user

```typescript
test('should show error when email already taken', async ({ page }) => {
  // Register a unique user
  const uniqueEmail = `unique-${Date.now()}@example.com`;
  await registerUser(page, uniqueEmail, 'password');

  // Try to change to User 1's email (fixture user)
  await updateEmail(page, 'test@example.com');
  await expect(page.getByText('Email already in use')).toBeVisible();
});
```

#### `e2e/completions.test.ts` — Completion Tracking Tests

- Toggle tests create unique habits using `createTestHabit` helper
- "Track completions independently" test creates two unique habits
- Navigation/display tests use fixture habits (read-only, safe)

### UI State Isolation

A test that navigates leaves the app somewhere. If the next test assumes it is
back where it started, the two are coupled, and the first failure knocks over
every test after it.

**Restore the screen in a hook, not in each test.** A hook is what makes the
precondition a guarantee; restating it per test leaves it one new test away
from being forgotten. `mobile/e2e/config/testSetup.ts` exports three, one per
starting point: `returnToLoggedOut()`, `returnToDashboard()` and
`relaunchAuthenticated()`.

**Restore by resetting, not by navigating back.** Tapping a back control encodes
a guess about where the previous test finished, which is the coupling being
removed. Reloading the app is state-independent: an open modal, a pushed screen
and a switched tab all go away together. Reach for a full relaunch only when a
reload cannot restore the precondition — in `mobile/e2e/tests/logout.test.ts`
the tests log out, and the session is seeded at process start, so only a
relaunch brings it back. On Android `returnToLoggedOut()` relaunches too:
clearing the stored session there means `adb shell pm clear`, which kills the
process, so there is nothing left to reload (habitcraft-bqhe.20).

**A test whose subject is the session must not be handed one.** The Detox
suite signs in by passing tokens as launch arguments, which the app writes to
storage at startup (`mobile/src/lib/e2eSession.ts`) — no password is typed, so
iOS never offers its AutoFill prompt. Launch arguments belong to the process,
though, and a reload restarts only the JS bundle, so seeding on every mount put
the session back after a test had deliberately ended it. The app now seeds once
per launch, keyed by an id the helpers generate per `launchApp()` call
(habitcraft-bqhe.16). The session-persistence tests go further and restart
through `relaunchWithoutSeeding()`, which passes no tokens at all, so what comes
back is only what the app itself had stored.

**Match elements by testID when a label is not unique.** A label that is
unique on one screen may not be on the next: the Profile tab and the Profile
screen's own heading share their text, so `by.text('Profile')` starts failing
with "Multiple elements found" the moment a test is already on that screen.
That failure names neither the test nor the defect. Tab buttons carry testIDs
for this reason (`tabBarButtonTestID` in `mobile/src/navigation/MainTabNavigator.tsx`),
and a habit is matched through its card with `habitCard(name)` rather than by
its name alone.

**Why this is worth the seconds it costs.** Both mechanisms above were found in
the Detox suite, where 10 of 11 habit tests and 6 of 7 logout tests failed as
one cascade from a single open modal and a single ambiguous matcher
(habitcraft-bqhe.14). A wall of red that hides which test actually broke is
more expensive than the reload.

### Guidelines for New E2E Tests

1. **Never modify fixture users or their existing data**
2. **Create unique entities for any test that modifies data:**
   ```typescript
   const uniqueName = `Test Entity ${Date.now()}`;
   ```
3. **For user-specific tests, register a new user:**
   ```typescript
   const email = `test-${Date.now()}@example.com`;
   await registerUser(page, email, 'SecurePass123!');
   ```
4. **Read-only operations can use fixture data safely**
5. **Clean up is handled by `test-db-reset.sh` between full test runs**
6. **Restore the starting screen in a `beforeEach`** — never assume the previous
   test left the app where you need it (see [UI State Isolation](#ui-state-isolation))

## Backend Integration Tests

Located in `backend/integration/`:

### The database reset runs once per test file

`jest.integration.setup.js`'s `beforeAll` calls `resetTestDatabase()`, so every
file drops and recreates `habitcraft_test` — one reset per test file. Locally
that shells out to `scripts/test-db-reset.sh`; under `CI` it instead deletes and
re-seeds the tables in-process.

**If a whole file fails at once with "Failed to reset test database", it is not
your code.** `beforeAll` failing makes jest report every test in the file as
failed, so one broken reset reads as e.g. "28 of 99 failed" — all of
`auth.test.js`, wearing 28 hats.

The known cause of that was a race, fixed in habitcraft-lb3: the reset used to
terminate connections and then `DROP DATABASE` from a *later* psql session,
leaving a ~1s window. `backend-test` has a 30s healthcheck on `/health`, which
runs `SELECT 1` against `habitcraft_test` and parks that connection in the pool
for 30s; one landing in the window made the drop fail with `database
"habitcraft_test" is being accessed by other users`. It reproduced at roughly
4% of suite runs. The reset now uses a single `DROP DATABASE IF EXISTS
habitcraft_test WITH (FORCE)` (PG13+; the test image is postgres:14-alpine),
which terminates those sessions inside the same statement, plus up to 3 attempts
in case one still slips in. Retries are logged — if you see them, say so, don't
ignore them.

To force the race deliberately, poll `curl http://localhost:3010/health` every
0.1s while running `scripts/test-db-reset.sh` repeatedly. Before the fix that
failed 4 times in 5; after it, 20 in 20 succeeded with no retry needed.

**Only one thing may drive the test stack at a time.** Two suites — or a suite
and a bare `scripts/test-db-reset.sh` — running against `docker-compose.test.yml`
together will wreck each other, because each reset drops the database the other
is using and `habitcraft migrate` recreates it. That produces a *different* set of errors,
and none of them are the race above:

| Error | Meaning |
|---|---|
| `database "habitcraft_test" is being accessed by other users` | the healthcheck race (fixed) |
| `CREATE DATABASE ... already exists` / `duplicate key ... pg_database_datname_index` | something else recreated the database mid-reset |
| fixture load: `database "habitcraft_test" does not exist` | something else dropped it after your `CREATE` |

The bottom two mean a second runner, not a bug. This cost real time twice —
habitcraft-duf and habitcraft-lb3 were measured concurrently against the same
stack and each corrupted the other's numbers. Before trusting any flake
measurement, check for a competing runner:
`docker compose -f docker-compose.test.yml exec -T postgres-test psql -U habituser
-d postgres -c "SELECT client_addr, query FROM pg_stat_activity WHERE datname =
'habitcraft_test'"` — connections from anything but `backend-test` are someone
else's suite. `ALTER SYSTEM SET log_statement='ddl'` plus a `pg_reload_conf()`
makes every `CREATE`/`DROP DATABASE` show up in `docker logs habitcraft-db-test`
with its client, which settles the question outright.

### A stalled reset fails fast and names itself

Every test's `beforeEach` runs `quickReset()` on the test pool in
`integration/setup.js`. That pool sets `connectionTimeoutMillis`, `lock_timeout`
and `statement_timeout` (habitcraft-l3r). Without them, anything blocking the
reset — a lock held by another session, a connect stalled in Docker Desktop's
port forward — waited forever, and jest blamed whichever test happened to be
next with a bare 30000ms timeout. That was the unexplained signature on
habitcraft-duf: one trivial test timing out while the rest of its file passed.

The same stall now fails within seconds, prefixed with the statement it was
running:

```
DELETE FROM completions: canceling statement due to lock timeout
```

`timeout exceeded when trying to connect` means the connect stalled, not a
query. Either one is about the test database, not the test it is reported
against. `integration/setup.test.js` provokes both. The values sit well above
normal query time (observed max ~1s) and well below the 30000ms test timeout,
so they never fire on a healthy run.

A bare `Exceeded timeout of 30000 ms` whose reported duration is far *longer*
than 30000ms usually means the machine slept. Node's timers pause during
sleep, but jest measures duration by the wall clock, and Docker's database
sleeps along with the tests. In habitcraft-ed7s, `setup.test.js` reported
660478 ms during a 661 s idle sleep. Run `pmset -g log | grep -E ' (Sleep|Wake) '`
and compare the timestamps before you debug the test. The drain loop holds
`caffeinate -i` for this reason
([scripts/drain/README.md](../scripts/drain/README.md#the-mac-must-stay-awake)).

### Use the shared test server, not the app

Integration tests must issue requests against the shared server from
`getTestServer()`, never against the bare app:

```javascript
const { getTestServer } = require('./setup');

const testServer = getTestServer();

// Correct
await request(testServer).get('/api/v1/habits');

// Wrong — reintroduces the hang described below
await request(app).get('/api/v1/habits');
```

`request(app)` makes supertest start a throwaway server per request and close it
when the response ends. If a request never returns — a test that times out
mid-flight — that server is never closed, its handle keeps the event loop
alive, and jest idles forever after the run completes ("Jest did not exit one
second after the test run has completed"). A single such test turns a 20-second
failing run into an indefinite stall.

The shared server is started once per suite and torn down in `afterAll` with
`closeAllConnections()` followed by `close()`. The `closeAllConnections()` call
is load-bearing: `close()` on its own waits for in-flight connections and would
hang on exactly the request that caused the problem.

### Test servers bind 127.0.0.1, never a bare `listen(0)`

supertest sends every request to `127.0.0.1`, so every server a test starts
listens there too: `server.listen(0, '127.0.0.1')`. A bare `listen(0)` binds
every interface (`::`). On macOS another process can then bind `127.0.0.1` on
that same port, and the more specific bind wins. The request goes to that
process, and the test fails on a response nothing in this repo wrote.

In habitcraft-oft7, `routes/auth.test.js` got a 401 whose `body.error` was an
object. Every handler here writes `error` as a string. The kernel never hands
out a port that is already bound this way, so the other process must have
picked a port itself, as "find a free port" helpers do. With a loopback bind,
that process gets `EADDRINUSE` instead. supertest 7.3.1 binds its own
per-request servers to loopback. Two tests keep both halves in place:
`backend/supertest.test.js` checks the supertest version, and
`integration/setup.test.js` checks the shared integration server.

`supertest.test.js` also **replays** oft7 on purpose instead of waiting for it.
An impostor server tries to bind `127.0.0.1` on supertest's port and answers in
oft7's shape. The test then checks that the real auth route still answers. It
failed every time on supertest 7.1.4 (`Received: {"type": "impostor"}`) and
passes on 7.3.1. That is the evidence the fix works: one green run of the
original test would prove nothing. The replay can only fail on macOS. Linux
refuses the impostor's bind even when the server binds every interface, so CI
passes either way.

A failure like this has a clear tell. `expect(x).toContain(...)` throwing
`received is not iterable` means `x` was a non-null object, not a missing
string. Check whether the response came from this app at all before you look
for the code path that sent it.

### Every response is checked against the OpenAPI spec

`integration/setup.js` wraps the shared test server so that every response the
suite provokes is validated against `shared/api-spec/openapi.yaml` on its way
out, and `globalTeardown` fails the run if any operation the spec documents was
never exercised. That makes the spec load-bearing rather than decorative — it
had zero code references before habitcraft-34d.2, and had drifted from the
handlers in every layer.

What this means day to day:

- **Changing a response shape fails the suite until you change the spec too.**
  A renamed field, an added field, a removed field, a status code the spec does
  not document — all of them turn the specific test that provoked the response
  red, with the offending body in the failure message.
- **A new endpoint needs both halves.** Document it in `openapi.yaml` *and* add
  an integration test that calls it. The spec alone fails the coverage check;
  the test alone fails as an undocumented path.
- **Failures are attributed to the test that caused them**, by an `afterEach` in
  `jest.integration.setup.js`, not thrown inside the response — a throw there
  would surface as a 500 from the route and blame the wrong thing.
- **Running a subset is still fine.** `npm run test:integration -- habits.test.js`
  reports missing coverage without failing on it, because `globalTeardown` only
  enforces once every integration test file has reported.

`backend/openapi/README.md` covers the mechanism, including the two JSON Schema
traps it has to work around (`allOf` versus `additionalProperties: false`, and
ajv silently ignoring OpenAPI's `nullable`).

### `auth.test.js` — Authentication Flows
- Register → Login → Access Protected Route
- Login → Token Refresh → Continue Session
- Invalid Credentials → Proper Error Response
- User isolation verification
- Logout and session invalidation
- Token expiration handling

### `habits.test.js` — Habit CRUD
- Full CRUD cycle with real database
- User isolation (can't access other users' data)
- Cascading deletes (habits → completions)
- Status filtering with real data
- Update validations with database constraints

### `completions.test.js` — Completion Tracking
- Create completion → Verify in database
- Date filtering with real data
- Delete completion → Verify removal
- Duplicate prevention (409 Conflict)
- Habit ownership validation

### `health.test.js` — Health and Hello

- `GET /health` reports the service healthy with a live database connection
- `GET /hello` returns its message

Trivial, but both are part of the contract, and the OpenAPI coverage check
fails the run for any documented operation no integration test exercises.

### `users.test.js` — Profile Update and Account Deletion
- Update name, email (stored lowercased; login works with it), or both;
  each persisted. Re-submitting your own email is allowed
- Another user's email → 409, account unchanged
- Empty body, over-limit name/email (limits from `apiLimits.generated.js`),
  malformed email → 400; unauthenticated → 401

The profile-update unit tests mock the database, so these are the only cases
whose responses reach the OpenAPI response validation (habitcraft-0m77).

- Delete account → Verify every FK-chained row is gone, other users untouched
- Wrong password rejected, account left intact
- Password confirmation and authentication required
- Pooled client released on both success and failure (more requests than the
  pool size; a leak would exhaust it)
- Session unusable after deletion

These cases must stay **integration** tests. The endpoint they cover was broken
in production for seven months behind green unit tests (habitcraft-3h9) because
the unit mock fabricated the pool method the route called — see "Mocking the
Database Pool" above. Only the real pool can catch that.

## Test Patterns

### Extract Logic for Testability

See `CLAUDE.md` for the full pattern documentation. In brief:

**Problem:** React component logic using closures captures state at render time, making edge cases hard to test.

**Solution:** Extract logic to pure utility functions:

```typescript
// utils/habitUtils.ts (testable)
export function findHabitById(habits: Habit[], id: string): Habit | undefined {
  return habits.find((h) => h.id === id);
}

// Component (uses the utility)
const habit = findHabitById(habits, habitId);
```

### Mocking the Database Pool (backend)

Backend unit tests mock the pg pool and queue one result per query, in order:

```javascript
jest.mock('../db/pool');
const pool = require('../db/pool');

pool.query.mockResolvedValueOnce({ rows: [habit] });
```

**Trap:** the mock chain is positional, so adding code that issues a *new*
query — e.g. middleware doing a `COUNT` before an `INSERT` — shifts every
subsequent result by one and breaks **all** existing tests that mock that
route, not just the new one. When you add a query, update the mock chains
across the whole suite, not only the test you are working on.

**Never assign a method onto the mocked module.** `db/pool` exports exactly
`{ getPool, query, closePool }`. A line like `pool.connect = jest.fn()` does not
mock anything — it *invents* an API the real module has never had, and every
test written against it passes while production throws
`TypeError: pool.connect is not a function`.

That is not hypothetical: it is what habitcraft-3h9 was. `DELETE
/api/v1/users/me` called `pool.connect()` to open a transaction, 500'd on every
request for seven months, and eight green unit tests certified it the whole
time. Transaction clients come from the pg Pool *behind* the module:

```javascript
// Route: reach through getPool() for a transaction client
const client = await pool.getPool().connect();

// Test: mock the exported function, never a fabricated one
pool.getPool.mockReturnValue({ connect: jest.fn().mockResolvedValue(mockClient) });
```

`backend/routes/users.test.js` builds its mock from the real module's key set
and `Object.seal`s it, so the mock cannot grow a method the module lacks. Prefer
that factory when mocking `db/pool`.

**A sealed mock is a backstop, not proof.** Only a test driving the real pool
can show a route actually works, so any route taking a transaction client needs
integration coverage — see `users.test.js` below.

### Validator Chain Ordering

`express-validator` chains run **in declaration order**, and the first failure
short-circuits the rest. On the register email field
(`backend/routes/auth.js`), `.isEmail()` precedes `.isLength({ max: 255 })`, so
a 300-character malformed email fails on *format*, never on *length*.

When testing a length validator on an email, either use a valid-format address
that exceeds the limit, or assert that the response matches **either** error
message. Otherwise the test passes for the wrong reason.

For the 255-character email limit, a valid-format address over the limit does
not exist: `isEmail` itself rejects anything over 254 characters. The
profile-update chain (`backend/routes/users.js`) does not bail, so its 400
lists both the format and the length error; `integration/users.test.js`
asserts the length error is among them (habitcraft-0m77).

### Mocking API Calls

Frontend tests mock the API client:

```typescript
jest.mock('@/lib/api', () => ({
  fetchHabits: jest.fn(),
  createHabit: jest.fn(),
  // ...
}));
```

### Mocking Auth Context

Always build `useAuth()` return values with the shared factory in
`frontend/test-utils/mockAuthContext.ts` — never hand-roll the object literal:

```typescript
import { createMockAuth } from '@/test-utils/mockAuthContext';

mockUseAuth.mockReturnValue(createMockAuth()); // logged out
mockUseAuth.mockReturnValue(createMockAuth({ isLoading: true })); // still checking session
mockUseAuth.mockReturnValue(createMockAuth({ user: mockUser })); // logged in
mockUseAuth.mockReturnValue(createMockAuth({ logout: mockLogout })); // assert on a call
```

`isAuthenticated` defaults to `user != null`, mirroring `AuthProvider`'s own
derivation, so you rarely pass it. Overrides are applied last and always win, so
pass it explicitly to model an inconsistent state.

The factory's return type is annotated as `AuthContextType`, so adding a field to
the context fails compilation in that one file instead of silently drifting across
every test that mocks auth. Hand-rolled literals are how 29 type errors accumulated
unnoticed (habitcraft-b28) — SWC strips types during Jest runs without checking them,
so a green test suite proves nothing about types. Run `npm run typecheck` from
`frontend/` to check them; CI runs the same step, so type errors now fail the build
(habitcraft-chm).

### Testing Loading States

```typescript
it('shows loading state while fetching', async () => {
  mockFetchHabits.mockImplementation(() => new Promise(() => {})); // Never resolves
  render(<Component />);
  expect(screen.getByText('Loading...')).toBeInTheDocument();
});
```

### Flush a Mocked Promise with `act`, Don't Poll for It

When an event handler awaits a mocked call that is already settled, wrap
the event in an async `act`. It flushes the promise and the state updates
that follow it, so the assertions after it are synchronous. Polling with
`waitFor` races its 1s default timeout and loses under `test-all.sh`'s load,
even though the file passes alone (habitcraft-r62m):

```typescript
await act(async () => {
  fireEvent.press(getByTestId('save-profile-button'));
});
expect(queryByTestId('profile-name-input')).toBeNull();
```

Keep `waitFor` for things that really are asynchronous outside your control.

## Current Test Coverage

- **E2E Tests:** 84 tests across authentication (30), completions (33), habits (11), and landing (10).
  `frontend/e2e/gcp-smoke.test.ts` is excluded from this run — it targets deployed GCP
  and has its own config (`playwright.gcp.config.ts`).
- **Target Coverage:** >90% for both backend and frontend

Run coverage reports:

```bash
# Backend
cd backend && npm test -- --coverage

# Frontend
cd frontend && npm test -- --coverage
```

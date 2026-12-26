#!/usr/bin/env node
'use strict';

/**
 * Verifies the path-filter configuration in .github/workflows/ci.yml.
 *
 * The detect-changes filter block is subtle enough that reading it does not
 * reveal defects: patterns that match nothing, and files that trigger the
 * workflow while matching no filter (a green run that tests nothing), both
 * degrade CI silently rather than failing loudly.
 *
 * What this checks:
 *   1. A table of representative files produces the expected trigger decision
 *      and the expected set of true filter outputs.
 *   2. No filter is dead -- every filter is matched by at least one case.
 *   3. No tracked file triggers the workflow while matching zero filters.
 *   4. No job that builds or ships an artifact is gated on a filter that a test
 *      file can satisfy -- otherwise a test-only commit deploys to production.
 *   5. The push and pull_request triggers declare identical paths-ignore lists,
 *      as the comment on the pull_request copy claims. Only paths-ignore: the
 *      two triggers' branches/tags keys are deliberately different.
 *
 * How it works: the live `filters: |` block, the `predicate-quantifier`, both
 * triggers' `paths-ignore` lists and the job gates are parsed out of ci.yml
 * itself, so this tests the real config rather than a copy that can drift.
 * Patterns are evaluated with picomatch (the library dorny/paths-filter uses)
 * with { dot: true }, and per-pattern results are combined with .every() or
 * .some() to mirror the action's own predicate-quantifier handling.
 *
 * Scope: this verifies PATTERN SEMANTICS only. It cannot verify GitHub's own
 * paths-ignore evaluation or the action's git diff behaviour, so it
 * complements a real push rather than replacing one.
 *
 * Usage: node scripts/verify-ci-filters.js [path/to/ci.yml]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const picomatch = require('picomatch');

const REPO_ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PATH = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');

// ---------------------------------------------------------------------------
// Expected behaviour
//
// trigger: does the push/pull_request paths-ignore list let this file start
//          the workflow at all?
// filters: exactly which detect-changes outputs are 'true' for it.
// ---------------------------------------------------------------------------
const CASES = [
  // --- Backend: tests count as a change, but must not ship a revision ------
  ['backend/routes/habits.js', true, ['backend', 'backend-deploy']],
  ['backend/routes/habits.test.js', true, ['backend']],
  ['backend/integration/habits.integration.test.js', true, ['backend']],
  // The OpenAPI enforcement harness (habitcraft-34d.2). Nothing in the running
  // app requires it, so a change there must test but not deploy -- and only
  // apiDescription.js and friends prove that, since the *.test.js beside them
  // would be excluded by '!**/*.test.*' whatever this pattern said.
  ['backend/openapi/apiDescription.js', true, ['backend']],
  ['backend/jest.config.js', true, ['backend']],
  ['backend/.env.test', true, ['backend']],

  // --- Frontend: same split -------------------------------------------------
  ['frontend/app/page.tsx', true, ['frontend', 'frontend-deploy']],
  ['frontend/app/page.test.tsx', true, ['frontend']],
  ['frontend/e2e/auth.test.ts', true, ['frontend']],
  ['frontend/playwright.config.ts', true, ['frontend']],
  ['frontend/.env.test', true, ['frontend']],

  // --- Mobile: same split as backend/frontend -------------------------------
  ['mobile/app/index.tsx', true, ['mobile', 'mobile-deploy']],
  ['mobile/src/hooks/useHabits.test.ts', true, ['mobile']],
  ['mobile/e2e/tests/auth.test.ts', true, ['mobile']],
  ['mobile/e2e/config/testSetup.ts', true, ['mobile']], // not a *.test.* file
  ['mobile/jest.setup.js', true, ['mobile']],

  // --- Go server (habitcraft-vxln.3): tests count as a change, but only what
  // the image is built from may ship a revision (deploy-server-gcp,
  // habitcraft-vxln.9.5) ------------------------------------------------------
  ['server/habitcraft/health.go', true, ['server', 'server-deploy']],
  ['server/habitcraft/habitcraft_test.go', true, ['server']],
  ['server/habitcraft/testdata/node-password-transform.json', true, ['server']],
  ['server/internal/api/api.gen.go', true, ['server', 'server-deploy']], // generated, and verified by verify-api-codegen
  ['server/go.mod', true, ['server', 'server-deploy']],
  ['server/cmd/habitcraft/webapp.go', true, ['server', 'server-deploy']],
  ['server/cmd/habitcraft/spa/README.md', false, []],
  ['server/Dockerfile', true, ['server', 'server-deploy', 'e2e-infra']],
  // The image's context is the repo root; this keeps it to server/ and web/.
  ['server/Dockerfile.dockerignore', true, ['server', 'server-deploy', 'e2e-infra']],
  // The dev image and its live reloader never reach production.
  ['server/Dockerfile.dev', true, ['server', 'e2e-infra']],
  ['server/.air.toml', true, ['server']],
  ['scripts/go-lint.sh', true, ['tooling']],
  ['scripts/go-api-check.sh', true, ['tooling']],
  ['server/CHANGELOG.md', false, []], // docs: the API check reads it, but no job needs to run for it

  // --- Web app (habitcraft-vxln.8): embedded by the server, so its shipped
  // files are in server-deploy -----------------------------------------------
  ['web/src/App.tsx', true, ['web', 'server-deploy']],
  ['web/src/App.test.tsx', true, ['web']],
  ['web/src/test/fakeServer.ts', true, ['web']], // test helpers, not a *.test.* file
  ['web/src/types/api.generated.ts', true, ['web', 'server-deploy']], // verified by verify-api-codegen
  ['web/package-lock.json', true, ['web', 'server-deploy']], // not root tooling
  ['web/index.html', true, ['web', 'server-deploy']],
  ['web/vite.config.ts', true, ['web', 'server-deploy']],
  ['web/eslint.config.js', true, ['web']],
  ['web/.prettierrc', true, ['web']],
  ['web/Dockerfile.dev', true, ['web', 'e2e-infra']],
  ['web/README.md', false, []],

  // --- Other packages -------------------------------------------------------
  // --- Schema (habitcraft-vxln.6.1): the migrations live in the Go module, and
  // `db` gates run-migrations-gcp, so a migration must match it or it never
  // reaches prod. Under 'every' and an extglob, '**' is one segment deep:
  // these cases are the proof that the nested migrations/ still match.
  // Both are embedded in the Go binary, so either ships a server revision too.
  ['server/schema/migrations/20250101000000_init.sql', true, ['db', 'server', 'server-deploy']],
  ['server/schema/schema.sql', true, ['db', 'server', 'server-deploy']],
  ['server/schema/schema.go', true, ['server', 'server-deploy']], // ships nothing to the database, but is in the binary
  ['db/Dockerfile', true, ['db', 'e2e-infra']], // production's migrations image
  ['db/Dockerfile.dockerignore', true, ['db', 'e2e-infra']],
  ['db/entrypoint.sh', true, ['db']],
  ['shared/database/test-fixtures.sql', true, ['shared']],
  ['shared/api-spec/openapi.yaml', true, ['shared']],

  // --- e2e-infra ------------------------------------------------------------
  // Regression: under predicate-quantifier 'every' these three alternatives
  // were once three separate patterns, which no file could satisfy at once --
  // the filter matched NOTHING. They must stay a single extglob.
  ['docker-compose.test.yml', true, ['e2e-infra']],
  ['docker-compose.yml', true, ['e2e-infra']],
  ['docker-bake.test.hcl', true, ['e2e-infra']],
  ['backend/Dockerfile', true, ['backend', 'backend-deploy', 'e2e-infra']],
  ['frontend/Dockerfile.dev', true, ['frontend', 'frontend-deploy', 'e2e-infra']],

  // --- tooling: repo-level files that belong to no single package -----------
  ['scripts/test-all.sh', true, ['tooling']],
  ['scripts/verify-ci-filters.js', true, ['tooling']], // this harness gates itself
  ['.husky/pre-commit', true, ['tooling']], // dotfile: requires { dot: true }
  ['package.json', true, ['tooling']],
  ['package-lock.json', true, ['tooling']],
  ['backend/package.json', true, ['backend', 'backend-deploy']], // not root tooling

  // --- workflow -------------------------------------------------------------
  ['.github/workflows/ci.yml', true, ['workflow']],

  // --- acceptance -----------------------------------------------------------
  ['acceptance/tests/habits.test.ts', true, ['acceptance']],
  ['acceptance/drivers/api/apiDriver.ts', true, ['acceptance']],
  ['acceptance/README.md', false, []],
  // Regression: link-check.yml triggered ci.yml while matching no filter --
  // a green run that tested nothing. It must be in paths-ignore.
  ['.github/workflows/link-check.yml', false, []],

  // --- Markdown: ignored at the trigger, and matched by no filter -----------
  // The five READMEs that live inside package directories. Each matches a
  // package pattern on path alone, so only '!**/*.md' plus paths-ignore keeps
  // a README edit from firing migrations and deploys.
  ['backend/README.md', false, []],
  ['backend/db/README.md', false, []],
  ['frontend/README.md', false, []],
  ['db/README.md', false, []],
  ['shared/database/README.md', false, []],
  ['README.md', false, []],
  ['docs/architecture.md', false, []],

  // --- Other paths that must not start the workflow -------------------------
  // A tracked file, deliberately: issues.jsonl used to stand here but was
  // untracked in habitcraft-fa3, and a case naming a path that can no longer
  // appear in any diff asserts less than it looks like it does.
  ['.beads/config.yaml', false, []],
  ['infrastructure/main.tf', false, []],
  ['.claude/settings.json', false, []],
  ['scripts/drain/drain.sh', false, []], // nested: tooling's extglob '**' is one segment
  ['.gitattributes', false, []],
  ['.git-blame-ignore-revs', false, []],
  ['.dbmaterc', false, []],
  ['lychee.toml', false, []],
  ['LICENSE', false, []],
  ['.gitignore', false, []],
  ['docker-compose.override.yml.example', false, []],
];

// ---------------------------------------------------------------------------
// Deploy-gate safety (check 4)
//
// A filter is "deploy-unsafe" if some tracked TEST file matches it: gating a
// job that builds or ships an artifact on such a filter means a commit touching
// only tests produces a new production revision that cannot differ from the
// previous one. This is derived from the working tree rather than declared, so
// adding a test file under a path no deploy filter excludes fails the check.
//
// The patterns below are the definition of "test file" for that sweep. A
// convention missing here makes the check under-report, so extend it when a new
// test layout appears.
// ---------------------------------------------------------------------------
const TEST_FILE_PATTERNS = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/*_test.go',
  '**/__tests__/**',
  '**/__mocks__/**',
  'backend/integration/**',
  'frontend/e2e/**',
  'mobile/e2e/**',
  '**/jest*',
  '**/playwright*.config.ts',
  '**/.env.test',
  'shared/database/test-fixtures.sql',
  '**/testdata/**',
  'web/src/test/**',
];

// A job is a deploy job if it builds, pushes or submits an artifact. Detected
// from the job body rather than listed, so a new deploy job is covered the day
// it lands; EXPECTED_DEPLOY_JOBS then guards against a marker going stale and
// silently emptying the set.
const DEPLOY_MARKERS = /docker push|gcloud run deploy|eas-cli (build|submit)/;
const EXPECTED_DEPLOY_JOBS = [
  'run-migrations-gcp',
  'deploy-backend-gcp',
  'deploy-frontend-gcp',
  'deploy-server-gcp',
  'build-mobile-preview',
  'build-mobile-production',
];

// ---------------------------------------------------------------------------
// Parsing ci.yml
// ---------------------------------------------------------------------------

/** Indentation width of a line, or null for blank/comment-only lines. */
function indentOf(line) {
  if (line.trim() === '' || line.trim().startsWith('#')) return null;
  return line.length - line.trimStart().length;
}

function fail(message) {
  throw new Error(`${message}\n  (workflow: ${WORKFLOW_PATH})`);
}

/** Lines of the block that follows `header`, i.e. all lines indented deeper. */
function blockAfter(lines, headerIndex) {
  const headerIndent = indentOf(lines[headerIndex]);
  const block = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const indent = indentOf(lines[i]);
    if (indent === null) {
      block.push(lines[i]);
      continue;
    }
    if (indent <= headerIndent) break;
    block.push(lines[i]);
  }
  return block;
}

function unquote(value) {
  const trimmed = value.trim();
  const quoted = /^'(.*)'$/.exec(trimmed) || /^"(.*)"$/.exec(trimmed);
  return quoted ? quoted[1] : trimmed;
}

/** The `paths-ignore:` list inside the named trigger ('push' | 'pull_request'). */
function parsePathsIgnore(lines, trigger) {
  const triggerIndex = lines.findIndex((l) =>
    new RegExp(`^ {2}${trigger}:\\s*$`).test(l)
  );
  if (triggerIndex === -1) fail(`Could not find the '${trigger}:' trigger`);

  const triggerBlock = blockAfter(lines, triggerIndex);
  const ignoreIndex = triggerBlock.findIndex((l) => /^\s*paths-ignore:\s*$/.test(l));
  if (ignoreIndex === -1) {
    fail(`Could not find 'paths-ignore:' under the ${trigger} trigger`);
  }

  const patterns = blockAfter(triggerBlock, ignoreIndex)
    .filter((l) => indentOf(l) !== null)
    .map((l) => {
      const item = /^\s*-\s+(.*)$/.exec(l);
      if (!item) fail(`Unparsable ${trigger} paths-ignore entry: ${l}`);
      return unquote(item[1]);
    });

  if (patterns.length === 0) fail(`${trigger} paths-ignore list parsed as empty`);
  return patterns;
}

function parseQuantifier(text) {
  const match = /predicate-quantifier:\s*'?([a-z]+)'?/.exec(text);
  if (!match) fail("Could not find 'predicate-quantifier'");
  if (match[1] !== 'every' && match[1] !== 'some') {
    fail(`Unknown predicate-quantifier: ${match[1]}`);
  }
  return match[1];
}

/** The `filters: |` block scalar, as { name: [patterns] } in file order. */
function parseFilters(lines) {
  const filtersIndex = lines.findIndex((l) => /^\s*filters:\s*\|\s*$/.test(l));
  if (filtersIndex === -1) fail("Could not find the 'filters: |' block");

  const filters = new Map();
  let current = null;

  for (const line of blockAfter(lines, filtersIndex)) {
    if (indentOf(line) === null) continue;

    const name = /^\s*([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (name) {
      current = name[1];
      filters.set(current, []);
      continue;
    }

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) {
      if (!current) fail(`Pattern outside any filter: ${line}`);
      filters.get(current).push(unquote(item[1]));
      continue;
    }

    fail(`Unparsable line in filters block: ${line}`);
  }

  if (filters.size === 0) fail('filters block parsed as empty');
  for (const [name, patterns] of filters) {
    if (patterns.length === 0) fail(`Filter '${name}' has no patterns`);
  }
  return filters;
}

/** Top-level jobs as { name: body-text }. */
function parseJobs(lines) {
  const jobsIndex = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsIndex === -1) fail("Could not find the 'jobs:' block");

  const jobsBlock = blockAfter(lines, jobsIndex);
  const jobs = new Map();
  for (let i = 0; i < jobsBlock.length; i++) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(jobsBlock[i]);
    if (header) jobs.set(header[1], blockAfter(jobsBlock, i).join('\n'));
  }

  if (jobs.size === 0) fail('jobs block parsed as empty');
  return jobs;
}

/** Filter outputs a job's `if:` expression reads, e.g. ['backend', 'shared']. */
function gateFilters(jobBody) {
  const names = new Set();
  const reference = /needs\.detect-changes\.outputs\.([A-Za-z0-9_-]+)/g;
  let match;
  while ((match = reference.exec(jobBody)) !== null) names.add(match[1]);
  return [...names];
}

// ---------------------------------------------------------------------------
// Evaluation -- mirrors dorny/paths-filter
// ---------------------------------------------------------------------------

const matcherCache = new Map();
function matches(pattern, file) {
  if (!matcherCache.has(pattern)) {
    matcherCache.set(pattern, picomatch(pattern, { dot: true }));
  }
  return matcherCache.get(pattern)(file);
}

function makeEvaluator(config) {
  const combine = config.quantifier === 'every' ? 'every' : 'some';
  return {
    /** Does GitHub start the workflow for a push touching only this file? */
    triggers(file) {
      return !config.pathsIgnore.some((pattern) => matches(pattern, file));
    },
    /** Which detect-changes outputs are 'true' for this file. */
    filtersFor(file) {
      const matched = [];
      for (const [name, patterns] of config.filters) {
        if (patterns[combine]((pattern) => matches(pattern, file))) matched.push(name);
      }
      return matched;
    },
  };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const failures = [];
function check(ok, message) {
  if (!ok) failures.push(message);
}

function sameSet(actual, expected) {
  const a = [...actual].sort();
  const b = [...expected].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function trackedFiles() {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return output.split('\0').filter(Boolean);
}

function main() {
  const text = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const lines = text.split('\n');

  const config = {
    pathsIgnore: parsePathsIgnore(lines, 'push'),
    pullRequestPathsIgnore: parsePathsIgnore(lines, 'pull_request'),
    quantifier: parseQuantifier(text),
    filters: parseFilters(lines),
  };
  const evaluator = makeEvaluator(config);
  const filterNames = [...config.filters.keys()];

  console.log(`Parsed ${path.relative(REPO_ROOT, WORKFLOW_PATH)}:`);
  console.log(`  predicate-quantifier: ${config.quantifier}`);
  console.log(`  filters: ${filterNames.join(', ')}`);
  console.log(
    `  paths-ignore entries: ${config.pathsIgnore.length} (push), ` +
      `${config.pullRequestPathsIgnore.length} (pull_request)`
  );
  console.log('');

  // 1. Case table.
  const exercised = new Set();
  for (const [file, expectedTrigger, expectedFilters] of CASES) {
    for (const name of expectedFilters) {
      check(
        filterNames.includes(name),
        `case '${file}' expects unknown filter '${name}' -- filter renamed or removed?`
      );
    }

    const actualTrigger = evaluator.triggers(file);
    check(
      actualTrigger === expectedTrigger,
      `${file}: expected workflow trigger=${expectedTrigger}, got ${actualTrigger}`
    );

    const actualFilters = evaluator.filtersFor(file);
    actualFilters.forEach((name) => exercised.add(name));
    check(
      sameSet(actualFilters, expectedFilters),
      `${file}: expected filters [${[...expectedFilters].sort().join(', ')}], ` +
        `got [${[...actualFilters].sort().join(', ')}]`
    );
  }
  console.log(`Checked ${CASES.length} filter cases.`);

  // 2. No dead filters.
  for (const name of filterNames) {
    check(
      exercised.has(name),
      `filter '${name}' matched none of the ${CASES.length} cases -- it is dead ` +
        `(or needs a case). Under 'every', multiple positive patterns can never ` +
        `all match one file; express alternatives as one extglob '@(a|b|c)'.`
    );
  }
  console.log(`Checked ${filterNames.length} filters for dead patterns.`);

  // 3. No tracked file triggers the workflow while matching zero filters.
  const tracked = trackedFiles();
  const orphans = tracked.filter(
    (file) => evaluator.triggers(file) && evaluator.filtersFor(file).length === 0
  );
  check(
    orphans.length === 0,
    `${orphans.length} tracked file(s) trigger CI but match no filter, so every ` +
      `job is skipped -- a green run that verified nothing. Add them to ` +
      `paths-ignore, or widen a filter:\n    ` +
      orphans.slice(0, 20).join('\n    ') +
      (orphans.length > 20 ? `\n    ... and ${orphans.length - 20} more` : '')
  );
  console.log(`Swept ${tracked.length} tracked files for no-op triggers.`);

  // 4. No deploy job is gated on a filter that a test file can satisfy.
  const testFiles = tracked.filter((file) =>
    TEST_FILE_PATTERNS.some((pattern) => matches(pattern, file))
  );
  check(
    testFiles.length >= 20,
    `only ${testFiles.length} tracked files matched TEST_FILE_PATTERNS -- the ` +
      `deploy-gate check is near-vacuous. Did the test layout move?`
  );

  // filter -> an example test file proving it is deploy-unsafe.
  const unsafeFilters = new Map();
  for (const file of testFiles) {
    for (const name of evaluator.filtersFor(file)) {
      if (!unsafeFilters.has(name)) unsafeFilters.set(name, file);
    }
  }

  const jobs = parseJobs(lines);
  const deployJobs = [...jobs].filter(([, body]) => DEPLOY_MARKERS.test(body));
  for (const name of EXPECTED_DEPLOY_JOBS) {
    check(
      deployJobs.some(([job]) => job === name),
      `job '${name}' was not detected as a deploy job -- it was renamed, removed, ` +
        `or DEPLOY_MARKERS no longer matches how it ships. Deploy gates for it ` +
        `are going unchecked.`
    );
  }

  for (const [job, body] of deployJobs) {
    for (const name of gateFilters(body)) {
      check(
        !unsafeFilters.has(name),
        `deploy job '${job}' is gated on filter '${name}', which matches the test ` +
          `file '${unsafeFilters.get(name)}'. A commit touching only tests would ` +
          `ship a new revision identical to the last one. Gate it on a *-deploy ` +
          `filter that subtracts test paths, or drop the filter if it cannot ` +
          `affect the artifact.`
      );
    }
  }
  console.log(
    `Checked ${deployJobs.length} deploy job(s) against ${testFiles.length} test files.`
  );

  // 5. The two triggers' paths-ignore lists agree.
  //
  // Only paths-ignore is claimed to be in sync -- push also carries
  // branches ['**'] and tags ['mobile-v*'] where pull_request carries
  // branches [main, master], and that asymmetry is intentional.
  //
  // Everything above evaluates the push list; a path dropped from only the
  // pull_request copy would leave every check passing while PRs fire the
  // workflow (or skip it) for files the push trigger treats the other way.
  const pushOnly = config.pathsIgnore.filter(
    (pattern) => !config.pullRequestPathsIgnore.includes(pattern)
  );
  const pullRequestOnly = config.pullRequestPathsIgnore.filter(
    (pattern) => !config.pathsIgnore.includes(pattern)
  );
  check(
    pushOnly.length === 0 && pullRequestOnly.length === 0,
    `the push and pull_request triggers declare different paths-ignore lists, ` +
      `but the pull_request copy claims to be in sync with push:` +
      (pushOnly.length > 0 ? `\n    push only: ${pushOnly.join(', ')}` : '') +
      (pullRequestOnly.length > 0
        ? `\n    pull_request only: ${pullRequestOnly.join(', ')}`
        : '') +
      `\n    Add the missing entr(ies) to the other trigger. Only paths-ignore ` +
      `must match -- the branches/tags difference is deliberate.`
  );
  console.log(
    `Checked push and pull_request paths-ignore for drift ` +
      `(${config.pathsIgnore.length} entries).`
  );
  console.log('');

  if (failures.length > 0) {
    console.error(`FAIL: ${failures.length} problem(s) in ci.yml path filters:\n`);
    failures.forEach((message, i) => console.error(`  ${i + 1}. ${message}\n`));
    process.exit(1);
  }
  console.log('OK: ci.yml path filters behave as expected.');
}

try {
  main();
} catch (error) {
  console.error(`FAIL: ${error.message}`);
  process.exit(1);
}

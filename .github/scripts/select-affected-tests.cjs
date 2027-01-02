const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { loadTiers, selectJobs, selectUnitTests } = require('../../scripts/test-tiers/select.mjs');
const { discoverWorkspacePackages, selectWorkspacePackages } = require('./ci-routing.cjs');
const { dependencyAffectedTests } = require('./dependency-test-routing.cjs');
const { experimentWorkerE2eChanged } = require('./experiment-worker-routing.cjs');
const { studioE2eChanged } = require('./studio-e2e-routing.cjs');

// Prebuild's test routing: which tests and suites a diff needs. Run by the
// "Compute affected test files" step in .github/workflows/prebuild.yml.

const ROUTING_FILES = ['.github/workflows/prebuild.yml', '.github/scripts/select-affected-tests.cjs'];
const EXPERIMENT_ENTRY_FILES = ['packages/cli/src/commands/index.ts', 'packages/cli/src/index.ts'];
// Affected selections lean on heavy core suites and run ~300 files in about seven minutes per job.
const UNIT_FILES_PER_SHARD = 300;
const MAX_UNIT_SHARDS = 8;
const WORKSPACE_DOCKER_PACKAGES = ['s3', 'gcs', 'azure'];
const TEST_FILE_RE = /\.(?:test|spec)(?:-d)?\.tsx?$/;
const TYPE_TEST_RE = /\.(?:test|spec)-d\.tsx?$/;
const FIXTURE_RE = /__fixtures__|\/fixtures\//;
const STORE_PATH_RE = /^stores\/([^/]+)\//;
// Jobs of e2e-tests.yml tiered as a whole (job:e2e/<name>); experiments is tiered on its own.
const E2E_TIER_JOBS = [
  'monorepo',
  'kitchen-sink',
  'deployers',
  'create-mastra',
  'commonjs',
  'no-bundling',
  'mcp-compat',
  'client-js',
  'type-check',
];

// Must match the `e2e:<dir>/*` projects in test-suite.yml's e2e-test matrix, or the file runs nowhere.
const isPackageE2eTest = file =>
  ((file.startsWith('packages/') || file.startsWith('client-sdks/')) && file.includes('.e2e.')) ||
  file.startsWith('packages/evals/src/scorers/llm/') ||
  file.startsWith('packages/rag/src/');
// These call the real voice services, so they need API keys that PR checks don't have. Vitest All Tests runs
// them by hand (`e2e:voice/*`); the other voice tests are `unit:voice/*` and run with the unit tests.
const isLiveVoiceTest = file => file.startsWith('voice/') && file.includes('.e2e.');
const isExternalE2eTest = file => file.startsWith('e2e-tests/') || file.startsWith('packages/playground/e2e/');

/**
 * Discovers store packages under `stores/` (excluding `_test-utils`) along with their
 * declared dependencies so store routing can include transitive dependent stores
 * (for example, `turso` depending on `@mastra/libsql`).
 */
function discoverStorePackages(rootDir = process.cwd()) {
  const storesDir = path.join(rootDir, 'stores');
  if (!fs.existsSync(storesDir)) return [];
  const entries = fs.readdirSync(storesDir, { withFileTypes: true });
  const packages = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === '_test-utils') continue;
    const pkgPath = path.join(storesDir, entry.name, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      packages.push({ id: entry.name, name: '', dependencies: {} });
      continue;
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    packages.push({
      id: entry.name,
      name: pkg.name || '',
      dependencies: {
        ...pkg.dependencies,
        ...pkg.devDependencies,
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies,
      },
    });
  }
  return packages.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Reads `vitest.dist-tests.json` from `headSha` (the exact revision `test-suite.yml` checks out),
 * falling back to the working tree when `headSha` is absent or unavailable.
 */
function readDistTestPaths(git, headSha) {
  if (headSha) {
    try {
      const raw = git('show', `${headSha}:vitest.dist-tests.json`);
      return Object.keys(JSON.parse(raw));
    } catch {
      // Fall back to the working tree if headSha isn't available locally.
    }
  }
  return fs.existsSync('vitest.dist-tests.json')
    ? Object.keys(JSON.parse(fs.readFileSync('vitest.dist-tests.json', 'utf-8')))
    : [];
}

/**
 * Turns the changed files and the selected tests into the routing Prebuild's jobs read.
 *
 * @param {{
 *   changedFiles: string[],
 *   affectedTests: string[],
 *   fullSuite: boolean,
 *   workspacePackages: ReturnType<typeof discoverWorkspacePackages>,
 *   experimentEntryDiff?: string,
 *   tiers?: { tiers: object | null, problem?: string | null, fullTestsLabel: boolean },
 *   storeNames?: string[],
 *   storePackages?: ReturnType<typeof discoverStorePackages>,
 *   distTestPaths?: string[],
 * }} input
 */
function routeTests({
  changedFiles,
  affectedTests,
  fullSuite,
  workspacePackages,
  experimentEntryDiff = '',
  tiers = { tiers: null, problem: 'no tiers given', fullTestsLabel: false },
  storeNames = [],
  storePackages = null,
  distTestPaths = [],
}) {
  const codeFiles = changedFiles.filter(file => !file.endsWith('.md'));
  const changed = predicate => codeFiles.some(predicate);
  const affected = predicate => affectedTests.some(predicate);
  const routingChanged = changed(file => ROUTING_FILES.includes(file));
  const lockfileChanged = changed(file => file === 'pnpm-lock.yaml');

  const workspaceSelection = selectWorkspacePackages({
    affectedTests,
    changedFiles,
    runFull: fullSuite,
    workspacePackages,
  });

  const normalizedStorePackages = storePackages ?? storeNames.map(id => ({ id, name: '', dependencies: {} }));
  const effectiveStoreNames = storePackages ? storePackages.map(pkg => pkg.id) : storeNames;

  const allStoresChanged =
    fullSuite ||
    routingChanged ||
    changed(file => file === '.github/workflows/test-combined-stores.yml' || file.startsWith('stores/_test-utils/'));
  const storeNameSet = new Set(effectiveStoreNames);
  const routedStoreNames = new Set();
  for (const file of [...codeFiles, ...affectedTests]) {
    const match = STORE_PATH_RE.exec(file);
    if (!match || match[1] === '_test-utils') continue;
    if (effectiveStoreNames.length === 0 || storeNameSet.has(match[1])) routedStoreNames.add(match[1]);
  }
  // Include transitive dependent stores (e.g. turso depends on @mastra/libsql, libsql on @mastra/pg).
  if (routedStoreNames.size > 0 && normalizedStorePackages.length > 0) {
    const pkgById = new Map(normalizedStorePackages.map(pkg => [pkg.id, pkg]));
    const selectedPkgNames = new Set([...routedStoreNames].map(id => pkgById.get(id)?.name).filter(Boolean));
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const pkg of normalizedStorePackages) {
        if (routedStoreNames.has(pkg.id)) continue;
        const deps = pkg.dependencies || {};
        if (Object.keys(deps).some(dep => selectedPkgNames.has(dep))) {
          routedStoreNames.add(pkg.id);
          if (pkg.name) selectedPkgNames.add(pkg.name);
          expanded = true;
        }
      }
    }
  }
  const candidateStores = allStoresChanged ? [...effectiveStoreNames] : [...routedStoreNames].sort();

  const flags = {
    stores_changed: allStoresChanged || routedStoreNames.size > 0,
    workspaces_changed: workspaceSelection.packages.length > 0,
    memory_changed:
      fullSuite ||
      routingChanged ||
      affected(file => file.startsWith('packages/memory/integration-tests/')) ||
      changed(file => file.startsWith('packages/memory/')),
    // Registry/CLI/packaging/MCP E2E suites (publish-e2e-registry, e2e-monorepo, e2e-light,
    // e2e-mcp-compat, e2e-client-js). Studio-only edits run e2e-kitchen-sink via studio_e2e_changed
    // without publishing the local registry or running CLI/monorepo suites.
    e2e_changed:
      fullSuite ||
      lockfileChanged ||
      affected(file => file.startsWith('e2e-tests/')) ||
      changed(
        file =>
          (file.startsWith('e2e-tests/') && !file.startsWith('e2e-tests/experiment-worker/')) ||
          file.startsWith('server-adapters/hono/') ||
          file.startsWith('packages/server/') ||
          // e2e-mcp-compat: the core MCP/tool contract must keep published @mastra/mcp 1.x working.
          file.startsWith('packages/core/src/mcp/') ||
          file.startsWith('packages/core/src/tools/') ||
          file.startsWith('packages/mcp/integration-tests/') ||
          file === '.github/workflows/e2e-tests.yml',
      ),
    studio_e2e_changed:
      fullSuite ||
      lockfileChanged ||
      studioE2eChanged(codeFiles) ||
      affected(file => file.startsWith('packages/playground/e2e/')) ||
      changed(
        file =>
          file.startsWith('packages/playground/e2e/') ||
          file.startsWith('packages/playground-ui/') ||
          file.startsWith('server-adapters/hono/') ||
          file.startsWith('packages/server/') ||
          file.startsWith('packages/mcp/src/') ||
          file.startsWith('packages/core/src/mcp/') ||
          file.startsWith('packages/core/src/tools/') ||
          file === '.github/workflows/e2e-tests.yml',
      ),
    experiment_worker_e2e_changed: fullSuite || experimentWorkerE2eChanged(codeFiles, experimentEntryDiff),
    // Only Mastra Code's own changes (or the full-tests label) start its E2E; core and dependency
    // changes reach Mastra Code through its unit tests in the affected-unit job.
    mastracode_e2e_changed:
      fullSuite ||
      tiers.fullTestsLabel ||
      changed(file => file.startsWith('mastracode/') || file === '.github/workflows/mastracode-e2e.yml'),
    // The worker-takeover suite drives real child processes against Redis streams and a
    // Postgres workflow store; it only exercises the paths that matter when lease
    // ownership, evented delivery, or the workflow store change.
    durable_streams_changed:
      fullSuite ||
      lockfileChanged ||
      routingChanged ||
      changed(
        file =>
          file.startsWith('packages/core/src/agent/') ||
          file.startsWith('packages/core/src/events/') ||
          file.startsWith('packages/core/src/mastra/') ||
          file.startsWith('packages/core/src/workflows/evented/') ||
          file.startsWith('pubsub/redis-streams/') ||
          file.startsWith('pubsub/_test-utils/') ||
          file.startsWith('stores/pg/') ||
          file.startsWith('packages/memory/') ||
          file === '.github/workflows/test-durable-streams.yml' ||
          file === '.github/workflows/test-suite.yml',
      ),
    // The Valkey Streams suite runs the broker and Mastra's evented workflow workers, but no agents,
    // memory or Postgres, so unlike the Redis one it skips those changes. Its Valkey client is pinned
    // in package.json, so lockfile changes don't start it either.
    valkey_streams_changed:
      fullSuite ||
      routingChanged ||
      changed(
        file =>
          file.startsWith('packages/core/src/events/') ||
          file.startsWith('packages/core/src/mastra/') ||
          file.startsWith('packages/core/src/worker/') ||
          file.startsWith('packages/core/src/workflows/evented/') ||
          file.startsWith('pubsub/valkey-streams/') ||
          file.startsWith('pubsub/_test-utils/') ||
          file === '.github/workflows/test-durable-streams.yml' ||
          file === '.github/workflows/test-suite.yml',
      ),
  };

  // Test tiers (scripts/test-tiers/select.mjs): drop `out` files and skip `out` jobs unless
  // this is a full suite, the PR has the full-tests label, or the PR edits the file or the
  // job's own paths. Any problem with tiers.json drops nothing.
  const tierInput = { ...tiers, changedFiles, fullSuite };
  // The full suite runs every test itself, so it carries no selection.
  const unitTiers = selectUnitTests({
    files: fullSuite
      ? []
      : affectedTests.filter(file => !isPackageE2eTest(file) && !isExternalE2eTest(file) && !isLiveVoiceTest(file)),
    ...tierInput,
  });
  const e2eTiers = selectUnitTests({ files: fullSuite ? [] : affectedTests.filter(isPackageE2eTest), ...tierInput });
  const unitTestFiles = unitTiers.kept;

  const workspaceDockerPackages = workspaceSelection.packages.filter(pkg => WORKSPACE_DOCKER_PACKAGES.includes(pkg));
  const jobs = selectJobs({
    keys: [
      ...effectiveStoreNames.map(name => `job:store/${name}`),
      'job:memory',
      ...workspaceSelection.packages.map(name => `job:workspace-unit/${name}`),
      ...workspaceDockerPackages.map(name => `job:workspace-docker/${name}`),
      ...E2E_TIER_JOBS.map(name => `job:e2e/${name}`),
      'job:e2e/experiments',
      'job:mastracode-e2e',
      'job:mastracode-om',
    ],
    ...tierInput,
  });
  const runs = key => !jobs.skipped.includes(key);
  // The workspace-tests job runs only when the PR edits workspaces/ or its routing, or has the
  // full-tests label; packages that upstream changes reach still run their unit tests in the
  // affected-unit job.
  const workspacesEdited =
    tiers.fullTestsLabel ||
    workspaceSelection.reason !== 'affected-packages' ||
    changed(file => file.startsWith('workspaces/'));
  // A gate whose every job is skipped turns off, so its workflow doesn't start at all.
  const workspaceUnitRun = workspacesEdited
    ? workspaceSelection.packages.filter(name => runs(`job:workspace-unit/${name}`))
    : [];
  const workspaceDockerRun = workspacesEdited
    ? workspaceDockerPackages.filter(name => runs(`job:workspace-docker/${name}`))
    : [];
  const storesRun = candidateStores.filter(name => runs(`job:store/${name}`));
  flags.stores_changed &&= effectiveStoreNames.length === 0 || storesRun.length > 0;
  // Empty array means "run all discovered stores" in test-combined-stores.yml (full suite,
  // _test-utils, or routing changes).
  const selectedStores = allStoresChanged ? [] : storesRun;
  flags.memory_changed &&= runs('job:memory');
  // e2e_changed stays as routed: E2E npm import is not tiered, so the workflow always has a job to run.
  flags.studio_e2e_changed &&= runs('job:e2e/kitchen-sink');
  flags.experiment_worker_e2e_changed &&= runs('job:e2e/experiments');
  flags.mastracode_e2e_changed &&= runs('job:mastracode-e2e') || runs('job:mastracode-om');
  flags.workspaces_changed = workspaceUnitRun.length + workspaceDockerRun.length > 0;

  const isDistTest = file => distTestPaths.some(dist => file === dist || file.startsWith(`${dist}/`));
  const hasBuildRequiredTests = fullSuite || unitTestFiles.some(file => TYPE_TEST_RE.test(file) || isDistTest(file));

  return {
    runFull: fullSuite,
    unitTestFiles,
    hasBuildRequiredTests,
    selectedStores,
    // One job per ~300 files, capped at eight, so core-touching PRs (2,000+ files) don't run on one machine.
    unitShards: Array.from(
      { length: Math.min(MAX_UNIT_SHARDS, Math.max(1, Math.ceil(unitTestFiles.length / UNIT_FILES_PER_SHARD))) },
      (_, i) => i + 1,
    ),
    e2eTestFiles: e2eTiers.kept,
    workspaceSelection,
    workspaceDockerPackages,
    // What the workspace-tests job runs; workspaceSelection stays whole for the cloud tests.
    workspaceUnitRun,
    workspaceDockerRun,
    tiers: {
      reason: unitTiers.reason,
      droppedFiles: [...unitTiers.dropped, ...e2eTiers.dropped],
      skippedJobs: jobs.skipped,
    },
    flags,
  };
}

/**
 * The lockfiles at both ends of the PR diff. Dependency routing compares their resolved
 * trees. A pull_request checkout is the merge commit, so the working-tree lockfile also
 * holds lockfile changes that reached main after the branch point.
 *
 * @param {(...args: string[]) => string} git
 * @param {{ baseSha: string, headSha: string, changedFiles: string[] }} diff
 */
function diffLockfiles(git, { baseSha, headSha, changedFiles }) {
  const headLockfile = git('show', `${headSha}:pnpm-lock.yaml`);
  if (!changedFiles.includes('pnpm-lock.yaml')) return { baseLockfile: '', headLockfile };
  const mergeBase = git('merge-base', baseSha, headSha).trim();
  return { baseLockfile: git('show', `${mergeBase}:pnpm-lock.yaml`), headLockfile };
}

function main() {
  const { BASE_SHA, HEAD_SHA, FULL_SUITE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, TIERS_PATH, FULL_TESTS_LABEL } =
    process.env;
  // A shallow checkout of the PR merge commit diffs against its first parent instead
  // (prebuild.yml); BASE_SHA and HEAD_SHA still identify the PR in the artifact.
  const diffBase = process.env.DIFF_BASE || BASE_SHA;
  const diffHead = process.env.DIFF_HEAD || HEAD_SHA;
  const requestedFullSuite = FULL_SUITE === 'true';
  const git = (...args) => execFileSync('git', args, { encoding: 'utf-8', maxBuffer: 1 << 28 });
  const lines = text => text.split(/\r?\n/).filter(Boolean);
  const summary = text => fs.appendFileSync(GITHUB_STEP_SUMMARY, text);
  const outDir = '/tmp/affected-outputs';

  // The full suite ignores the diff, and a workflow_call has no PR base to diff against.
  const range = `${diffBase}...${diffHead}`;
  const changedFiles = requestedFullSuite ? [] : lines(git('diff', '--name-only', range));
  const addedOrRemovedFiles = requestedFullSuite
    ? []
    : lines(git('diff', '--name-status', '--find-renames', range))
        .filter(line => /^[ADR]/.test(line))
        .flatMap(line => line.split('\t').slice(1));

  const testFiles = lines(git('ls-files')).filter(
    file => TEST_FILE_RE.test(file) && !FIXTURE_RE.test(file) && !file.includes('node_modules'),
  );

  const changedSources = changedFiles.filter(file => /\/src\/.*\.(ts|tsx)$/.test(file) && !FIXTURE_RE.test(file));
  let graphTests = [];
  if (changedSources.length > 0) {
    console.error(`Changed source files:\n${changedSources.join('\n')}`);
    const output = execFileSync(
      'node',
      ['scripts/affected-tests.mjs', '--json', '--base-ref', diffBase, ...changedSources],
      {
        encoding: 'utf-8',
        maxBuffer: 1 << 28,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    graphTests = JSON.parse(output).affectedTests || [];
  } else {
    console.error('No source file changes found; the import graph selects no tests.');
  }

  // The import graph misses dependency bumps and tests that scan their package's files.
  const dependencySelection = requestedFullSuite
    ? null
    : dependencyAffectedTests({
        changedFiles,
        addedOrRemovedFiles,
        ...diffLockfiles(git, { baseSha: diffBase, headSha: diffHead, changedFiles }),
        testFiles,
        readTest: file => fs.readFileSync(file, 'utf-8'),
      });
  if (dependencySelection && dependencySelection.reason !== 'none') {
    console.error(`Dependency routing: ${dependencySelection.reason}`);
    for (const { dir, reason } of dependencySelection.packages) console.error(`  ${dir}: ${reason}`);
    const packages = dependencySelection.packages.map(pkg => `\`${pkg.dir}\``).join(', ') || 'none';
    summary(`## Dependency test routing\n\n- Reason: \`${dependencySelection.reason}\`\n- Packages: ${packages}\n`);
  }

  const affectedTests = [...new Set([...graphTests, ...(dependencySelection?.tests || [])])].sort();
  const changedEntryFiles = changedFiles.filter(file => EXPERIMENT_ENTRY_FILES.includes(file));
  const distTestPaths = readDistTestPaths(git, HEAD_SHA);
  const routing = routeTests({
    changedFiles,
    affectedTests,
    // Only the release PR, workflow calls and wide dependency changes run the full suite.
    // A regular PR runs its affected tests, however many there are.
    fullSuite: requestedFullSuite || Boolean(dependencySelection?.runFull),
    workspacePackages: discoverWorkspacePackages(),
    experimentEntryDiff: changedEntryFiles.length ? git('diff', '--unified=0', range, '--', ...changedEntryFiles) : '',
    tiers: {
      ...(TIERS_PATH ? loadTiers(TIERS_PATH) : { tiers: null, problem: 'TIERS_PATH not set' }),
      fullTestsLabel: FULL_TESTS_LABEL === 'true',
    },
    storePackages: discoverStorePackages(),
    distTestPaths,
  });

  const { workspaceSelection } = routing;
  const outputs = {
    ...routing.flags,
    run_full: routing.runFull,
    // The unit list can reach hundreds of KB, so it travels in the artifact; the job
    // output only says whether there is one.
    has_unit_tests: routing.unitTestFiles.length > 0,
    has_build_required_tests: routing.hasBuildRequiredTests,
    unit_shards: JSON.stringify(routing.unitShards),
    selected_stores: routing.selectedStores.length > 0 ? JSON.stringify(routing.selectedStores) : '',
    workspace_packages: JSON.stringify(routing.workspaceUnitRun),
    workspace_docker_packages: JSON.stringify(routing.workspaceDockerRun),
    tier_skip_jobs: JSON.stringify(routing.tiers.skippedJobs),
  };
  fs.appendFileSync(
    GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([name, value]) => `${name}=${value}\n`)
      .join('') +
      `e2e_test_files<<AFFECTED_EOF\n${routing.e2eTestFiles.map(file => `${file}\n`).join('')}AFFECTED_EOF\n`,
  );

  // Read by test-suite.yml (unit list) and secrets.test-workspaces.yml (the rest).
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(`${outDir}/unit_test_files.txt`, routing.unitTestFiles.map(file => `${file}\n`).join(''));
  // The cloud workspace tests tier their own packages (secrets.test-workspaces.yml).
  fs.writeFileSync(`${outDir}/workspace_packages.json`, `${JSON.stringify(workspaceSelection.packages)}\n`);
  fs.writeFileSync(`${outDir}/base_sha.txt`, `${BASE_SHA}\n`);
  fs.writeFileSync(`${outDir}/head_sha.txt`, `${HEAD_SHA}\n`);

  const { droppedFiles, skippedJobs, reason } = routing.tiers;
  console.error(`Tier filter: dropped ${droppedFiles.length} files, skipped ${skippedJobs.length} jobs (${reason})`);
  summary(
    `## Test tier filter\n\n- ${reason}\n- Dropped ${droppedFiles.length} test files (add the \`full-tests\` label and re-run to run them)\n` +
      `- Skipped ${skippedJobs.length} jobs${skippedJobs.length ? `: ${skippedJobs.map(key => `\`${key}\``).join(', ')}` : ''}\n` +
      (droppedFiles.length
        ? `\n<details><summary>Dropped files</summary>\n\n${droppedFiles.map(file => `- \`${file}\``).join('\n')}\n\n</details>\n`
        : '') +
      '\n',
  );
  const packages = workspaceSelection.packages.map(pkg => `\`${pkg}\``).join(', ') || 'none';
  summary(`## Workspace test routing\n\n- Reason: \`${workspaceSelection.reason}\`\n- Packages: ${packages}\n`);
  console.error(`Affected: ${affectedTests.length}/${testFiles.length} tests`);
  console.error(`Affected unit/type tests: ${routing.unitTestFiles.length}`);
  console.error(`Affected package E2E tests: ${routing.e2eTestFiles.length}`);
  console.error(
    `Workspace packages (${workspaceSelection.reason}): ${workspaceSelection.packages.join(', ') || 'none'}`,
  );
  console.error(routing.runFull ? 'Running the full suite.' : `Running ${affectedTests.length} affected tests.`);
}

if (require.main === module) main();

module.exports = { routeTests, diffLockfiles, discoverStorePackages, readDistTestPaths };

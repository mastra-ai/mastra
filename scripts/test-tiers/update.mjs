#!/usr/bin/env node
// Keeps tiers.json on the ci/test-tiers branch current (see .github/workflows/test-tiers.yml).
//
//   node scripts/test-tiers/update.mjs versioning --tiers=<file> --run-id=<id> [--date=YYYY-MM-DD]
//     Every unit test file that failed in a versioning-PR Prebuild run moves `in`.
//   node scripts/test-tiers/update.mjs daily --tiers=<file> [--days=14] [--date=YYYY-MM-DD] [--budget-minutes=45]
//     Failures on PRs in the last 14 days that the PR then fixed in source (a catch)
//     restart the file's 30-day clock, each failure counted once; deleted files leave; files clean for 30 days move `out`.
//     Runs whose failures are all settled are remembered and never fetched again; past the time
//     budget the rest wait for the next day, and nothing moves out that day.
//
// The pure functions below hold the rules; the CLI only gathers GitHub data for them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapedFiles } from './attribute.mjs';
import { WINDOW_DAYS, isExternalE2eTest, isJobKey } from './select.mjs';

// PR failures are looked at for this long, so a fix that lands days later still counts.
export const LOOKBACK_DAYS = 14;
// The daily update stops inspecting runs after this long (listing included) and saves what it has,
// inside the workflow's 60-minute job timeout. The next day picks up the runs it didn't reach.
export const DAILY_BUDGET_MINUTES = 45;
// No GitHub call starts, waits or keeps running past the budget plus this, so the day's results
// are still written and committed inside the job timeout.
const GH_GRACE_MINUTES = 8;

// Same file classes E4 used to call the fix a test-only change or a source change.
const TEST_PATH =
  /\.(test|spec)\.(ts|tsx|mts|js|mjs)$|\/__tests__\/|\/test-utils\/|\/_test-utils\/|\/fixtures?\/|\/__fixtures__\/|vitest\.config|__mocks__|\/test\/|\.snap$|^e2e-tests\//;
const NON_CODE = /\.md$|^\.changeset\/|\.mdx$/;
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mts|js|mjs)$/;

const daysBefore = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
};
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/** Files that failed on a versioning PR run on every PR again, from today. */
export function applyVersioningFailures(tiers, files, date) {
  const moved = [];
  for (const file of new Set(files)) {
    if (isExternalE2eTest(file)) continue;
    const { admitted_by: _admittedBy, prior_last_failure: _priorLastFailure, ...rest } = tiers.files[file] ?? {};
    tiers.files[file] = {
      ...rest,
      tier: 'in',
      since: date,
      last_failure: date,
      reason: 'versioning-fail',
    };
    moved.push(file);
  }
  return moved.sort();
}

/**
 * Classifies one failing file on a PR the way E4 did.
 * - `flake`: the same head passed on a rerun.
 * - `unresolved`: no later head on the branch has passed yet.
 * - `catch`: the diff to the next passing head changed non-test source in the file's package
 *   (or in packages/core, which most packages build on).
 * - `test-fix`: that diff changed only tests. `other`: it didn't touch the package.
 */
export function classifyPrFailure({ pkgDir, rerunPassed, nextGreenHead, diffFiles }) {
  if (rerunPassed) return 'flake';
  if (!nextGreenHead || !diffFiles) return 'unresolved';
  const inScope = f =>
    f.startsWith(`${pkgDir}/`) || (!pkgDir.startsWith('packages/core') && f.startsWith('packages/core/'));
  const touched = diffFiles.filter(inScope);
  if (touched.some(f => !TEST_PATH.test(f) && !NON_CODE.test(f))) return 'catch';
  if (touched.some(f => TEST_PATH.test(f))) return 'test-fix';
  return 'other';
}

/**
 * Classifies one failing whole-job key (`job:*`) on a PR using the same PR-fix signal as
 * file-level tests:
 * - `flake`: the job passed on a retry or later green run of the same head.
 * - `unresolved`: no later green run on the branch yet (abandoned/unfixed PRs don't promote).
 * - `fail`: the PR's own diff to the next green run changed non-test, non-doc code.
 * - `test-fix`: that diff changed only tests.
 * - `other`: that diff changed only docs or nothing of the PR's own (e.g. merged a fix from main).
 */
export function classifyJobFailure({ rerunPassed, nextGreenHead, diffFiles }) {
  if (rerunPassed) return 'flake';
  if (!nextGreenHead || !diffFiles) return 'unresolved';
  if (diffFiles.some(f => !TEST_PATH.test(f) && !NON_CODE.test(f))) return 'fail';
  if (diffFiles.some(f => TEST_PATH.test(f))) return 'test-fix';
  return 'other';
}

// A single PR run failing this many distinct whole-job keys failed as a whole (broken build,
// E2E registry failure, infra outage), not suite by suite.
export const RUN_WIDE_JOBS = 6;

/**
 * Rewrites non-flake, non-unresolved whole-job failures within one PR run to `job-wide`
 * when at least `threshold` distinct `job:*` keys failed in that run.
 */
export function markRunWideJobFailures(failures, threshold = RUN_WIDE_JOBS) {
  const jobKeys = new Set(failures.filter(f => isJobKey(f.file) && f.verdict !== 'flake').map(f => f.file));
  if (jobKeys.size < threshold) return failures;
  return failures.map(f =>
    isJobKey(f.file) && f.verdict !== 'flake' && f.verdict !== 'unresolved' ? { ...f, verdict: 'job-wide' } : f,
  );
}

/**
 * Retroactively scrubs `catch` verdicts from job IDs that tripped >= `threshold` files in
 * `tiers.json` (for example, broken-main runs recorded before JOB_WIDE_FILES existed).
 * Rewrites those verdicts to `job-wide` and recomputes each affected entry's `last_failure`
 * and tier: files with explicit `admitted_by === 'pr-catch'` provenance (or legacy entries when
 * `revertLegacy` is explicitly enabled and not in `addedSinceCutoff`) return to `out` when no
 * other failure remains, while files already `in` earlier keep their `since` so `moveOut`
 * retires them only after the full clean window.
 */
export function scrubJobWideCatches(
  tiers,
  today,
  threshold = JOB_WIDE_FILES,
  { revertLegacy = false, addedSinceCutoff = null } = {},
) {
  const countsByJob = new Map();
  for (const [file, entry] of Object.entries(tiers.files)) {
    if (isJobKey(file) || !entry.pr_failures) continue;
    for (const [jobId, info] of Object.entries(entry.pr_failures)) {
      if (info.verdict === 'catch' || info.verdict === 'job-wide') {
        countsByJob.set(jobId, (countsByJob.get(jobId) ?? 0) + 1);
      }
    }
  }
  const wideJobs = new Set([...countsByJob.entries()].filter(([, n]) => n >= threshold).map(([id]) => id));
  if (!wideJobs.size) return { jobs: 0, verdicts: 0, revertedOut: [], updated: [] };

  let verdicts = 0;
  const scrubbedJobs = new Set();
  const revertedOut = [];
  const updated = [];
  for (const [file, entry] of Object.entries(tiers.files)) {
    if (isJobKey(file) || !entry.pr_failures) continue;
    // Leave legacy entries (no recorded admission provenance) untouched during routine daily
    // runs so a later opt-in `scrub --revert-legacy=true` still sees their wide catches and dates.
    if (!revertLegacy && entry.admitted_by === undefined) continue;
    let scrubbedDate = null;
    for (const [jobId, info] of Object.entries(entry.pr_failures)) {
      if (info.verdict === 'catch' && wideJobs.has(jobId)) {
        info.verdict = 'job-wide';
        scrubbedDate = later(scrubbedDate, info.date);
        scrubbedJobs.add(jobId);
        verdicts++;
      }
    }
    if (!scrubbedDate || entry.tier !== 'in' || entry.reason !== 'pr-catch') continue;
    if (entry.last_failure && entry.last_failure > scrubbedDate) continue;

    let latestRemainingCatch = null;
    for (const info of Object.values(entry.pr_failures)) {
      if (info.verdict === 'catch') latestRemainingCatch = later(latestRemainingCatch, info.date);
    }
    const latestRemainingFailure = later(entry.prior_last_failure, latestRemainingCatch);
    if (latestRemainingFailure && entry.last_failure && latestRemainingFailure >= entry.last_failure) continue;

    const oldLastFailure = entry.last_failure;
    const admittedOnlyByCatch =
      entry.admitted_by === 'pr-catch' ||
      (revertLegacy &&
        entry.admitted_by === undefined &&
        entry.since === oldLastFailure &&
        !addedSinceCutoff?.has(file));

    if (!latestRemainingFailure && admittedOnlyByCatch) {
      const { admitted_by: _admittedBy, prior_last_failure: _priorLastFailure, ...rest } = entry;
      tiers.files[file] = {
        ...rest,
        tier: 'out',
        since: today,
        last_failure: null,
        reason: 'scrub-job-wide',
      };
      revertedOut.push(file);
    } else {
      const restoredReason = latestRemainingCatch
        ? 'pr-catch'
        : entry.admitted_by && entry.admitted_by !== 'pr-catch'
          ? entry.admitted_by
          : 'scrub-job-wide';
      tiers.files[file] = {
        ...entry,
        last_failure: latestRemainingFailure,
        reason: restoredReason,
      };
      updated.push(file);
    }
  }
  return { jobs: scrubbedJobs.size, verdicts, revertedOut: revertedOut.sort(), updated: updated.sort() };
}

/** A catch on a PR restarts the file's clock and keeps (or brings) it `in`. */
export function applyCatches(tiers, catches) {
  const changed = [];
  for (const { file, date } of catches) {
    if (isExternalE2eTest(file)) continue;
    const entry = tiers.files[file];
    if (entry?.tier === 'in' && entry.last_failure && entry.last_failure >= date) continue;
    const reason = isJobKey(file) ? 'pr-job-fail' : 'pr-catch';
    const wasIn = entry?.tier === 'in';
    const admittedBy = wasIn
      ? (entry.admitted_by ??
        (entry.reason === 'pr-catch' || entry.reason === 'pr-job-fail' ? undefined : entry.reason))
      : reason;
    // Preserve any existing `last_failure` that isn't represented by an active pr_failures catch/fail
    // (for example, a versioning-fail or a legacy failure before catch retention) so scrubbing a later
    // job-wide catch never drops an earlier real failure.
    const recordedCatchMatchesLast =
      entry?.last_failure &&
      Object.values(entry.pr_failures ?? {}).some(
        v => (v.verdict === 'catch' || v.verdict === 'fail') && v.date === entry.last_failure,
      );
    const priorLastFailure =
      wasIn && entry.last_failure && !recordedCatchMatchesLast
        ? later(entry.prior_last_failure, entry.last_failure)
        : entry?.prior_last_failure;
    tiers.files[file] = {
      ...entry,
      tier: 'in',
      since: wasIn ? entry.since : date,
      last_failure: later(entry?.last_failure, date),
      reason,
      ...(admittedBy ? { admitted_by: admittedBy } : {}),
      ...(priorLastFailure ? { prior_last_failure: priorLastFailure } : {}),
    };
    changed.push(file);
  }
  return changed.sort();
}

/**
 * Settles PR failures from the lookback window, once each.
 *
 * A failure is (failing job, file). Its verdict is recorded on the file's entry under
 * `pr_failures[<job id>]` the first time it is final (anything but `unresolved`), so a later
 * run over the same window never counts it again; an unresolved failure is retried each day
 * until its branch goes green or it leaves the window. Non-catch verdicts older than the
 * lookback window are pruned, while `catch`/`fail` verdicts are retained for the full
 * `WINDOW_DAYS` tier window so scrubbing a job-wide catch still sees earlier real catches.
 * Only catches change a tier; other verdicts are recorded only on files the list already has
 * (an unlisted file runs on every PR anyway).
 *
 * A failed job tiered as a whole (`job:<key>`) arrives with its verdict already set: `flake`
 * when the same job passed on a later attempt or run of that head, `unresolved` while that
 * can still happen, otherwise `fail`, which brings the job `in` like a catch.
 */
export function recordPrFailures(tiers, failures, today, lookbackDays = LOOKBACK_DAYS) {
  const windowStart = daysBefore(today, lookbackDays);
  const catchRetentionStart = daysBefore(today, Math.max(lookbackDays, WINDOW_DAYS));
  const tally = {};
  const catches = [];
  const record = (file, jobId, date, verdict) => {
    const entry = tiers.files[file];
    if (!entry) return;
    entry.pr_failures = { ...entry.pr_failures, [jobId]: { date, verdict } };
  };
  for (const failure of failures) {
    if (failure.date < windowStart) continue;
    if (tiers.files[failure.file]?.pr_failures?.[failure.jobId]) {
      tally.settled = (tally.settled ?? 0) + 1;
      continue;
    }
    const verdict = failure.verdict ?? classifyPrFailure(failure);
    tally[verdict] = (tally[verdict] ?? 0) + 1;
    if (verdict === 'unresolved' || isExternalE2eTest(failure.file)) continue;
    if (verdict === 'catch' || verdict === 'fail') catches.push({ ...failure, verdict });
    else record(failure.file, failure.jobId, failure.date, verdict);
  }
  // applyCatches may create the entry, so catches are recorded after it.
  const caught = applyCatches(tiers, catches);
  for (const c of catches) record(c.file, c.jobId, c.date, c.verdict);
  for (const entry of Object.values(tiers.files)) {
    if (!entry.pr_failures) continue;
    for (const [jobId, v] of Object.entries(entry.pr_failures)) {
      const cutoff = v.verdict === 'catch' || v.verdict === 'fail' ? catchRetentionStart : windowStart;
      if (v.date < cutoff) delete entry.pr_failures[jobId];
    }
    if (!Object.keys(entry.pr_failures).length) delete entry.pr_failures;
  }
  return { tally, caught };
}

/**
 * Drops entries for deleted files. On the `all` scope, test files the list doesn't know
 * yet join as `in` from today; on `core-list` the list stays the seeded files (an unlisted
 * file always runs).
 */
export function syncFiles(tiers, testFiles, date) {
  const present = new Set(testFiles);
  const removed = Object.keys(tiers.files).filter(file => !isJobKey(file) && !present.has(file));
  for (const file of removed) delete tiers.files[file];
  const added = [];
  if (tiers.scope === 'all') {
    for (const file of testFiles) {
      if (tiers.files[file] || isExternalE2eTest(file)) continue;
      tiers.files[file] = { tier: 'in', since: date, last_failure: null, reason: 'new' };
      added.push(file);
    }
  }
  return { removed: removed.sort(), added: added.sort() };
}

/** `in` files that have been in, and clean, for WINDOW_DAYS move `out`. */
export function moveOut(tiers, today, days = WINDOW_DAYS) {
  const cutoff = daysBefore(today, days);
  const moved = [];
  for (const [file, entry] of Object.entries(tiers.files)) {
    if (entry.tier !== 'in') continue;
    if (entry.since > cutoff) continue;
    if (entry.last_failure && entry.last_failure > cutoff) continue;
    const { admitted_by: _admittedBy, prior_last_failure: _priorLastFailure, ...rest } = entry;
    tiers.files[file] = {
      ...rest,
      tier: 'out',
      since: today,
      last_failure: entry.last_failure,
      reason: `clean-${days}-days`,
    };
    moved.push(file);
  }
  return moved.sort();
}

const E2E_JOB_LABELS = {
  monorepo: 'monorepo',
  'kitchen-sink': 'kitchen-sink',
  deployers: 'deployers',
  'create-mastra': 'create-mastra',
  CommonJS: 'commonjs',
  'no-bundling': 'no-bundling',
  'MCP compatibility': 'mcp-compat',
  'client-js': 'client-js',
  'Type check': 'type-check',
  experiments: 'experiments',
};
const NAMED_JOBS = {
  'Prebuild\tMemory Tests': 'job:memory',
  'Prebuild\tMastra Code E2E / Mastra Code E2E': 'job:mastracode-e2e',
  'Prebuild\tMastra Code E2E / Mastra Code web host OM scenarios': 'job:mastracode-om',
  // Before r308 E merged it into `Validate repository files`; runs in the window still use it.
  'Quality assurance\tValidate changeset packages': 'job:qa/changeset-check',
};
const CHANGESET_STEPS = new Set([
  'Test changeset package validator',
  'Reject unknown or ignored changeset packages',
  'Check whether this PR adds changesets',
  'Validate changeset release plan',
]);

const MASTRACODE_E2E_STEPS = new Set([
  'Build Mastra Code',
  'Typecheck Code SDK',
  'Run ACP unit tests',
  'Check built SDK ACP conformance',
  'Upload ACP conformance reports',
  'Run Mastra Code E2E',
]);

/**
 * Keys of a job that runs several tiered suites as steps: a suite ran when one of its steps ran.
 * `isTest` names each suite's test step. `isGate` names steps that only run to fail a suite whose
 * prerequisites failed: skipped, they say nothing about the suite.
 */
function stepKeys(steps, keyOf, isTest, isGate = () => false) {
  const ran = new Set();
  const failed = new Set();
  const unfinished = new Set();
  const tested = new Set();
  for (const step of steps) {
    const key = keyOf(step.name);
    if (!key) continue;
    if (step.conclusion === 'skipped' && isGate(step.name)) continue;
    if (step.conclusion !== 'success') unfinished.add(key);
    else if (isTest(step.name)) tested.add(key);
    if (!step.conclusion || step.conclusion === 'skipped') continue;
    ran.add(key);
    if (step.conclusion === 'failure') failed.add(key);
  }
  // A suite passed only when its test step succeeded and none of its steps (installs, builds)
  // failed, skipped or was cancelled; an install alone, or a missing test step, is not a pass.
  const passed = [...tested].filter(key => !unfinished.has(key)).sort();
  return { ran: [...ran].sort(), failed: [...failed].sort(), passed };
}

/** A job running several tiered suites as steps (its keys carry `passed`). */
const isMergedSuiteJob = job => Boolean(jobKeysFor(job.workflow_name, job.name, () => '', job.steps ?? []).passed);

/**
 * The tier keys one CI job ran, and which of them failed. `log` is only read for the jobs that
 * run several packages with `pnpm -r` (light stores, workspace unit tests): a package whose
 * script started (`stores/lance test$ …`) but never printed `Done` failed. Jobs that aren't
 * tiered as a whole (unit and package-E2E file lists, builds, gates) return nothing. `steps` (the
 * jobs API's) is only read for the merged light E2E and Mastra Code jobs, for `Validate repository
 * files` and for the grouped container-store jobs. Each merged suite's install and test steps are
 * named after it (`E2E <label>…`, `Mastra Code web host OM scenarios…`), so a suite ran when one of
 * its steps ran and failed when one failed. In `Validate repository files` just the changeset steps
 * belong to job:qa/changeset-check (`passed` when every one that ran succeeded). A grouped store
 * ran when its `Run <store> tests` step ran and failed when that step failed; a cancelled step
 * didn't run, and a failed checkout, setup or group build fails every store the job name lists
 * (`prerequisite`).
 * @returns {{ ran: string[], failed: string[], passed?: string[], prerequisite?: string[] }}
 */
export function jobKeysFor(workflow, name, log = () => '', steps = []) {
  const one = key => ({ ran: [key], failed: [key] });
  if (workflow === 'Prebuild' && name === 'Mastra Code E2E / Mastra Code E2E' && steps.length)
    return stepKeys(
      steps,
      step =>
        step.startsWith('Mastra Code web host OM scenarios')
          ? 'job:mastracode-om'
          : MASTRACODE_E2E_STEPS.has(step)
            ? 'job:mastracode-e2e'
            : null,
      step => step === 'Run Mastra Code E2E' || step === 'Mastra Code web host OM scenarios',
    );
  const named = NAMED_JOBS[`${workflow}\t${name}`];
  if (named) return one(named);
  if (workflow === 'Quality assurance' && name === 'Validate repository files') {
    const own = steps.filter(
      step => CHANGESET_STEPS.has(step.name) && step.conclusion && step.conclusion !== 'skipped',
    );
    // A changeset step with no conclusion is still running, so the attempt hasn't passed yet.
    const pending = steps.some(step => CHANGESET_STEPS.has(step.name) && !step.conclusion);
    const key = ['job:qa/changeset-check'];
    return {
      ran: own.length ? key : [],
      failed: own.some(step => step.conclusion === 'failure') ? key : [],
      passed: !pending && own.length && own.every(step => step.conclusion === 'success') ? key : [],
    };
  }
  let m;
  if (workflow === 'Workspace Cloud Tests' && (m = /^test-cloud \(([\w-]+)\)$/.exec(name)))
    return one(`job:workspace-cloud/${m[1]}`);
  if (workflow !== 'Prebuild') return { ran: [], failed: [] };
  if ((m = /^Combined Store Tests \/ test \(containers \d+(?:: ([\w -]+))?\)$/.exec(name))) {
    const keysOf = stores =>
      stores
        .filter(Boolean)
        .map(store => `job:store/${store}`)
        .sort();
    const firstTest = steps.findIndex(step => /^Run [\w-]+ tests$/.test(step.name));
    const prerequisites = firstTest < 0 ? [] : steps.slice(0, firstTest);
    // Checkout, setup or the shared build failed, so no store test ran: each selected store failed
    // its prerequisite, as its own job used to. The job name lists the selected stores (older runs:
    // the build step's name).
    if (prerequisites.some(step => step.conclusion === 'failure')) {
      const build = steps.find(step => /^Build grouped storage packages \(/.test(step.name));
      const listed = m[1] ?? /\(([\w -]+)\)$/.exec(build?.name ?? '')?.[1] ?? '';
      const keys = keysOf(listed.split(' '));
      return { ran: keys, failed: keys, passed: [], prerequisite: keys };
    }
    const ran = [];
    const failed = [];
    const passed = [];
    for (const step of steps) {
      const store = /^Run ([\w-]+) tests$/.exec(step.name)?.[1];
      // A cancelled step was killed by the job's time cap before it finished: it didn't run.
      if (!store || !step.conclusion || step.conclusion === 'skipped' || step.conclusion === 'cancelled') continue;
      ran.push(`job:store/${store}`);
      if (step.conclusion === 'failure') failed.push(`job:store/${store}`);
      if (step.conclusion === 'success') passed.push(`job:store/${store}`);
    }
    return { ran: ran.sort(), failed: failed.sort(), passed: passed.sort() };
  }
  if ((m = /^Combined Store Tests \/ test \(([\w-]+)\)$/.exec(name))) return one(`job:store/${m[1]}`);
  if ((m = /^Workspace Tests \/ test-unit \(([\w-]+)\)$/.exec(name))) return one(`job:workspace-unit/${m[1]}`);
  if ((m = /^Workspace Tests \/ test-docker \(([\w-]+)\)$/.exec(name))) return one(`job:workspace-docker/${m[1]}`);
  if (name === 'E2E Tests / E2E light suites')
    return stepKeys(
      steps,
      step => {
        const label = E2E_JOB_LABELS[/^E2E (.+?)(?::.*)?$/.exec(step)?.[1]];
        return label && `job:e2e/${label}`;
      },
      step => !step.includes(':'),
      step => step.endsWith(': not run, a prerequisite failed'),
    );
  if ((m = /^E2E Tests \/ E2E (.+?)(?: \(\d+\/\d+\)| \(optional\))?$/.exec(name)) && E2E_JOB_LABELS[m[1]])
    return one(`job:e2e/${E2E_JOB_LABELS[m[1]]}`);
  const folded =
    name === 'Combined Store Tests / test (light stores)'
      ? ['stores', 'test', 'store']
      : name === 'Workspace Tests / test-unit'
        ? ['workspaces', 'test:unit', 'workspace-unit']
        : null;
  if (!folded) return { ran: [], failed: [] };
  const [dir, script, group] = folded;
  const started = new Set();
  const done = new Set();
  const text = log().replace(/\x1b\[[0-9;]*m/g, '');
  const re = new RegExp(`\\b${dir}/([\\w-]+) ${script}(\\$|: Done)`, 'g');
  for (const [, pkg, mark] of text.matchAll(re)) (mark === '$' ? started : done).add(pkg);
  const ran = [...started].sort().map(pkg => `job:${group}/${pkg}`);
  const failed = [...started]
    .filter(pkg => !done.has(pkg))
    .sort()
    .map(pkg => `job:${group}/${pkg}`);
  return { ran, failed };
}

/** Job keys seen running that the list doesn't have yet join `in` from today (`all` scope only). */
export function addJobKeys(tiers, keys, date) {
  if (tiers.scope !== 'all') return [];
  const added = [];
  for (const key of new Set(keys)) {
    if (tiers.files[key]) continue;
    tiers.files[key] = { tier: 'in', since: date, last_failure: null, reason: 'new' };
    added.push(key);
  }
  return added.sort();
}

/** PR runs, oldest first. Runs on this repository's own main are not PR runs; a fork's main is. */
export function prRuns(runs, repo) {
  return runs
    .filter(r => !(r.head_branch === 'main' && r.head_repo === repo))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

// GitHub's run listing reads at most this many runs per query, whatever total_count says.
export const RUN_LIST_CAP = 1000;
const isoSecond = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Every run created from `since` through `until` (UTC days, inclusive), listed a day at a
 * time so each query stays under the cap. A day over the cap is halved until each part fits.
 * listRange takes a `created` range (from..to, inclusive) and returns { total, runs }.
 */
export function listRunsByDay(listRange, since, until, cap = RUN_LIST_CAP) {
  const runs = new Map();
  const list = (from, to) => {
    const { total, runs: listed } = listRange(`${isoSecond(from)}..${isoSecond(to)}`);
    if (total > cap && to - from >= 2000) {
      const mid = from + Math.floor((to - from) / 2000) * 1000;
      list(from, mid);
      list(mid + 1000, to);
      return;
    }
    if (total > cap) console.error(`warning: ${total} runs created in one second, only ${cap} listed`);
    for (const run of listed) runs.set(run.id, run);
  };
  const end = Date.parse(`${until}T00:00:00Z`);
  for (let day = Date.parse(`${since}T00:00:00Z`); day <= end; day += 86_400_000) {
    list(day, day + 86_399_000);
  }
  return [...runs.values()];
}

/**
 * Finished runs that did not pass, and green reattempts: a merged job's earlier attempt may have
 * failed a suite the green attempt skipped. A skipped run never started a job, so fetching its jobs
 * (one serial API call each, hundreds a day) cannot find a failure.
 */
export function runsToInspect(runs) {
  return runs.filter(
    r => r.conclusion && r.conclusion !== 'skipped' && (r.conclusion !== 'success' || r.run_attempt > 1),
  );
}

/**
 * Fetches each run's failures, newest first, until the deadline (a backlog then drains from its
 * newest end while each new day is covered at once). A run whose current attempt is in
 * `tiers.inspected_runs` is skipped: either every failure it held was settled, or it is `waiting`
 * on a later green head and `ready` says nothing could settle it now. So runs that stay unresolved
 * are not fetched again every day, and cannot use up the budget ahead of runs never looked at. A
 * rerun keeps the run id but bumps the attempt, so it is inspected again. A run whose transient
 * GitHub error outlasts the retries is tried once more after the rest; one still failing then is
 * `deferred`: left for the next day, like a run the deadline cut off, so no files move out
 * (settleDay counts the days in a row and stops waiting on it after MAX_DEFERRALS). A deferred run
 * is tried again the next day; one marked `unreadable` is not, until a rerun bumps its attempt.
 * Returns the failures, the runs that settled, the runs still waiting, the deferred runs with the
 * error, and how many were left (missing a job log, deferred or cut off by the deadline).
 */
export function inspectRuns(tiers, runs, inspectRun, { deadline, now = Date.now, ready = () => true }) {
  const pending = runs
    .filter(r => {
      const seen = tiers.inspected_runs?.[r.id];
      if (seen?.attempt !== r.run_attempt) return true;
      if (seen.unreadable) return false;
      return Boolean(seen.deferred) || (seen.waiting && ready(r, seen));
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const failures = [];
  const settled = [];
  const waiting = [];
  const deferred = [];
  const queue = pending.map(run => ({ run, retry: false }));
  let missingLogs = 0;
  const stop = i => ({ failures, settled, waiting, deferred, left: queue.length - i + deferred.length + missingLogs });
  for (const [i, { run, retry }] of queue.entries()) {
    if (now() >= deadline) return stop(i);
    if (i % 50 === 0 && !retry) console.error(`  run ${i + 1}/${pending.length}`);
    let found;
    try {
      found = inspectRun(run);
    } catch (error) {
      if (error instanceof MissingJobLog) {
        // Keep the whole run pending. Unlike transient deferrals, missing evidence must never allow move-out.
        console.error(`Warning: skipping run ${run.id}: ${error.message}`);
        missingLogs++;
        continue;
      }
      // Retries already ran out; keep what is settled rather than lose the whole day.
      if (!isTransientGhError(error)) throw error;
      const reason = String(error.stderr ?? error.message).trim();
      if (now() >= deadline) {
        console.error(`GitHub kept failing (${reason}) at the time limit; stopping early`);
        return stop(i);
      }
      if (retry) {
        console.error(`GitHub kept failing on run ${run.id} again (${reason}); leaving it for the next run`);
        deferred.push({ run, reason });
      } else {
        console.error(`GitHub kept failing on run ${run.id} (${reason}); trying it again after the rest`);
        queue.push({ run, retry: true });
      }
      continue;
    }
    failures.push(...found);
    const open = found.filter(f => (f.verdict ?? classifyPrFailure(f)) === 'unresolved');
    if (!open.length) settled.push(run);
    else waiting.push({ run });
  }
  return stop(queue.length);
}

// A run GitHub keeps failing on is left for the next day; on its third day in a row it is marked
// unreadable and stops holding back move-out. Without this one run with a log GitHub can't serve
// (run 44846258617 returned 502 every night from Nov 21) stopped every move-out for two weeks.
// The cost is bounded: a catch held only in that run is lost, and the versioning-run
// attribution still catches a real break.
export const MAX_DEFERRALS = 3;

/**
 * Records the day's failures and settled runs, then syncs the file list. Files move out (and
 * job-wide catches are scrubbed) only when every run was inspected: a run left for tomorrow may
 * hold the catch that keeps a file in.
 * A run GitHub failed on (`deferred`) is remembered with how many days in a row that happened;
 * on the MAX_DEFERRALS-th it is `unreadable`, skipped from then on for that attempt, and no
 * longer counts as left. Runs the deadline cut off never count as deferred.
 */
export function settleDay(tiers, { failures, settled, waiting = [], deferred = [], left }, date, days, testFiles) {
  const windowStart = daysBefore(date, days);
  const { tally, caught } = recordPrFailures(tiers, failures, date, days);
  const remembered = { ...tiers.inspected_runs };
  for (const run of settled) remembered[run.id] = { day: run.created_at.slice(0, 10), attempt: run.run_attempt };
  for (const { run } of waiting)
    remembered[run.id] = {
      day: run.created_at.slice(0, 10),
      attempt: run.run_attempt,
      waiting: true,
    };
  const unreadable = [];
  for (const { run, reason } of deferred) {
    const seen = remembered[run.id];
    const before = seen?.attempt === run.run_attempt && seen.deferred ? seen : undefined;
    // Re-runs of the daily update on one date count once, so a burst of re-runs can't skip the wait.
    const count = before?.last_deferred === date ? before.deferred : (before?.deferred ?? 0) + 1;
    remembered[run.id] = {
      day: run.created_at.slice(0, 10),
      attempt: run.run_attempt,
      deferred: count,
      first_deferred: before?.first_deferred ?? date,
      last_deferred: date,
      ...(count >= MAX_DEFERRALS && { unreadable: true }),
    };
    if (count >= MAX_DEFERRALS) unreadable.push({ run, reason });
  }
  for (const [id, seen] of Object.entries(remembered)) if (!seen.day || seen.day < windowStart) delete remembered[id];
  tiers.inspected_runs = remembered;
  const { removed, added } = syncFiles(tiers, testFiles, date);
  const stillLeft = left - unreadable.length;
  const scrubbed = stillLeft
    ? { jobs: 0, verdicts: 0, revertedOut: [], updated: [] }
    : scrubJobWideCatches(tiers, date);
  const out = stillLeft ? [] : moveOut(tiers, date);
  return { tally, caught, removed, added, out, left: stillLeft, unreadable, scrubbed };
}

/** The first later green run of the same workflow on the same branch of the same repository, at a new head. */
export function nextGreenRun(runs, run) {
  return runs.find(
    r =>
      r.workflow_id === run.workflow_id &&
      r.head_repo === run.head_repo &&
      r.head_branch === run.head_branch &&
      r.created_at > run.created_at &&
      r.head_sha !== run.head_sha &&
      r.conclusion === 'success',
  );
}

/**
 * Whether a run left `waiting` could settle now: its branch has a later green run (a fix to
 * diff against, or a pass that makes it a flake).
 */
export function waitingRunReady(runs, run) {
  return runs.some(
    r =>
      r.workflow_id === run.workflow_id &&
      r.head_repo === run.head_repo &&
      r.head_branch === run.head_branch &&
      r.created_at > run.created_at &&
      r.conclusion === 'success',
  );
}

/** GitHub's compare API lists at most this many changed files. */
const COMPARE_FILE_CAP = 300;

/**
 * Changed files from the pages of `gh api --paginate compare/<a>...<b>`. Only the first page
 * carries `files` (later pages page the commits and have `files: null`), and GitHub stops the
 * list at 300 files, so a capped or missing list returns null and the caller diffs with git instead.
 */
export function compareFiles(pages) {
  if (!pages.some(p => Array.isArray(p.files))) return null;
  const files = pages.flatMap(p => p.files ?? []).map(f => f.filename);
  return files.length >= COMPARE_FILE_CAP ? null : files;
}

/**
 * Whether a failed `gh api` call is worth repeating: a GitHub 5xx, a rate limit, or a dropped or
 * timed-out connection. A 404, a bad flag or bad JSON fails the same way every time.
 */
export function isTransientGhError(error) {
  const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  return /HTTP 5\d\d|HTTP 429|rate limit|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|connection reset|\bEOF\b|stream error: stream ID/i.test(
    text,
  );
}

export const GH_RETRY_DELAYS_MS = [5_000, 20_000, 60_000];
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Calls fn, repeating it after each delay while it throws a transient GitHub error, but never
 * waiting past `stopAt`.
 */
export function retryTransient(
  fn,
  delays = GH_RETRY_DELAYS_MS,
  sleep = sleepSync,
  { stopAt = Infinity, now = Date.now } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      if (attempt >= delays.length || !isTransientGhError(error)) throw error;
      if (now() + delays[attempt] >= stopAt) throw error;
      console.warn(
        `gh api failed (${String(error.stderr ?? error.message).trim()}); retrying in ${delays[attempt]} ms`,
      );
      sleep(delays[attempt]);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// GitHub glue (not unit tested; exercised only in the workflow).

/**
 * One `gh api` call, retried on transient errors, that neither starts, waits nor runs past
 * `stopAt`: a call still running then is killed. Either way it throws a transient error. While
 * runs are inspected, `inspectRuns` then retries that run after the rest, or ends the day early
 * once its own deadline has passed; other callers fail. A --paginate call is repeated
 * whole, so a retry never mixes pages from two attempts.
 */
export function boundedGh(args, { stopAt = Infinity, now = Date.now, exec = execFileSync, delays, sleep } = {}) {
  return retryTransient(() => boundedExec('gh', ['api', ...args], { stopAt, now, exec }), delays, sleep, {
    stopAt,
    now,
  });
}

/**
 * Runs a command that must not start or keep running past `stopAt`; past it, or killed at it,
 * it throws an error `isTransientGhError` accepts, so the day ends early instead of timing out.
 */
function boundedExec(cmd, args, { cwd, stopAt = Infinity, now = Date.now, exec = execFileSync } = {}) {
  const remaining = stopAt - now();
  if (remaining <= 0) throw new Error(`${cmd} not started: the daily time limit has passed (ETIMEDOUT)`);
  return exec(cmd, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    ...(Number.isFinite(remaining) && { timeout: remaining }),
  });
}

const repo = process.env.GITHUB_REPOSITORY ?? 'mastra-ai/mastra';
let ghStopAt = Infinity;
const gh = (...args) => boundedGh(args, { stopAt: ghStopAt });
const ghJson = (...args) =>
  gh('--paginate', ...args)
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));

/**
 * Files changed between two commits (three-dot, like compare), fetched without blobs. The workflow
 * checks out at depth 1, and a head rebased onto that checkout stops fetching at its boundary while
 * the merge base lies below it, so a shallow clone is unshallowed first. -z keeps paths literal.
 */
export const gitDiffFiles = (base, head, cwd, { stopAt = Infinity, now = Date.now, exec = execFileSync } = {}) => {
  const git = args => boundedExec('git', args, { cwd, stopAt, now, exec });
  const shallow = git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
  git([
    'fetch',
    '--quiet',
    '--no-tags',
    '--filter=blob:none',
    ...(shallow ? ['--unshallow'] : []),
    'origin',
    base,
    head,
  ]);
  return git(['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`])
    .split('\0')
    .filter(Boolean);
};

const fetchedBases = new Set();

/**
 * Files the PR itself changed at `sha`: the diff from its merge base with main, so changes the
 * branch only picked up by merging or rebasing onto main drop out. Fetched like gitDiffFiles,
 * once per commit by the caller's cache. Without a merge base (unrelated history, a commit
 * GitHub can't serve) it logs and returns null, and the caller keeps the whole diff; a call cut
 * off at the hard limit still throws, so the run is left for the next day like any GitHub call.
 */
export const ownChangedFiles = (
  sha,
  cwd,
  { base = 'main', stopAt = Infinity, now = Date.now, exec = execFileSync } = {},
) => {
  const git = args => boundedExec('git', args, { cwd, stopAt, now, exec });
  try {
    const shallow = git(['rev-parse', '--is-shallow-repository']).trim() === 'true';
    const baseRef = `refs/remotes/origin/${base}`;
    const fetchBase = !fetchedBases.has(`${cwd}\0${base}`);
    git([
      'fetch',
      '--quiet',
      '--no-tags',
      '--filter=blob:none',
      ...(shallow ? ['--unshallow'] : []),
      'origin',
      ...(fetchBase ? [`+refs/heads/${base}:${baseRef}`] : []),
      sha,
    ]);
    fetchedBases.add(`${cwd}\0${base}`);
    return git(['diff', '--name-only', '-z', '--no-renames', `${baseRef}...${sha}`])
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    if (isTransientGhError(error)) throw error;
    console.error(
      `no merge base with ${base} for ${sha} (${String(error.stderr ?? error.message).trim()}); keeping its whole diff`,
    );
    return null;
  }
};

/**
 * The part of the diff between a failing head and the next green head that the PR made itself:
 * files in either head's own changes (ownChangedFiles). A change main brought in when the author
 * merged or rebased (a break on main fixed on main) is not the PR fixing its own failure. When
 * either side is unknown the whole diff is kept, as before.
 */
export function onlyOwnChanges(diffFiles, ownHead, ownNext) {
  if (!diffFiles || !ownHead || !ownNext) return diffFiles;
  const own = new Set([...ownHead, ...ownNext]);
  return diffFiles.filter(f => own.has(f));
}

// A unit job failing this many files failed as a whole (build, install, environment), not file
// by file. On Dec 2 the jobs holding catches split cleanly: 499 held fewer than 5 files, none
// held 10 to 49, and all 42 at 50 or more came from two windows when main itself was broken
// (Nov 26, and Nov 30 between #31744 and #31975), so 20 sits well inside the gap.
export const JOB_WIDE_FILES = 20;

/**
 * One failure per failing file of a file-list job (`failure` holds the job's shared fields).
 * A job with JOB_WIDE_FILES or more gets verdict `job-wide`: recorded, but it moves no file.
 */
export function fileListFailures(files, failure) {
  const jobWide = files.length >= JOB_WIDE_FILES;
  return files.map(file => ({ ...failure, file, ...(jobWide && { verdict: 'job-wide' }) }));
}

/** How many jobs, and files in them, failed job-wide. */
export function jobWideSummary(failures) {
  const wide = failures.filter(f => f.verdict === 'job-wide');
  return { jobs: new Set(wide.map(f => f.jobId)).size, files: wide.length };
}

/**
 * Failing test files in a unit job's log, as repo paths (same parsing as the E4 crawl).
 * Vitest prints a project name, which is not always the package directory
 * (unit:packages/core-isolated runs files from packages/core), so each file is
 * resolved against the tracked test files and dropped when it matches none.
 */
export function failingFilesFromLog(log, tracked = repoTestFiles(), roots = repoProjectRoots()) {
  const { known, bySuffix } = trackedIndex(tracked);
  const files = new Set();
  const resolved = new Map();
  const keep = file => {
    if (known.has(file)) files.add(file);
  };
  for (const raw of log.split('\n')) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
    if (!/^[0-9TZ:.-]+ +FAIL /.test(line)) continue;
    let m = /\[ ([^\]]+\.(?:test|spec)\.[a-z]+) \]/.exec(line);
    if (m) {
      keep(m[1]);
      continue;
    }
    m = /FAIL +(\S+) +(\S+\.(?:test|spec)\.[a-z]+)/.exec(line);
    if (m) {
      const pair = `${m[1]}\0${m[2]}`;
      if (!resolved.has(pair)) resolved.set(pair, projectFile(m[1], m[2], known, bySuffix, roots));
      const file = resolved.get(pair);
      if (file) files.add(file);
      continue;
    }
    m = /FAIL +(\S+\.(?:test|spec)\.[a-z]+)/.exec(line);
    if (m) keep(m[1]);
  }
  return [...files].filter(f => TEST_FILE.test(f)).sort();
}

// The tracked file a project-relative path belongs to: under the directory of the
// vitest config that names the project (unit:mastracode-core → mastracode/sdk), else
// under the project name read as a directory, else the longest package directory the
// name starts with (packages/core-isolated → packages/core). Only a project with no
// known location (no config names it, and its name is not a path) falls back to the
// only tracked file with that relative path, so a deleted file is never pinned on
// another package that happens to share its relative path.
function projectFile(name, rel, known, bySuffix, roots) {
  for (const root of roots.get(name) ?? []) {
    if (known.has(`${root}/${rel}`)) return `${root}/${rel}`;
  }
  const project = name.split(':').slice(1).join(':') || name;
  if (known.has(`${project}/${rel}`)) return `${project}/${rel}`;
  const matches = bySuffix.get(rel) ?? [];
  const prefixed = matches
    .filter(f => project.startsWith(f.slice(0, -rel.length - 1)))
    .sort((a, b) => b.length - a.length);
  if (prefixed.length) return prefixed[0];
  if (roots.has(name) || project.includes('/')) return undefined;
  return matches.length === 1 ? matches[0] : undefined;
}

// The tracked files as a set, and by every path tail after a "/" (src/a.test.ts →
// [packages/core/src/a.test.ts, …]), built once per file list so a log with many
// FAIL lines costs a lookup per line rather than a scan of every tracked file.
const trackedIndexes = new WeakMap();
function trackedIndex(tracked) {
  let index = trackedIndexes.get(tracked);
  if (index) return index;
  const known = new Set(tracked);
  const bySuffix = new Map();
  for (const file of known) {
    for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) {
      const tail = file.slice(i + 1);
      if (!bySuffix.has(tail)) bySuffix.set(tail, []);
      bySuffix.get(tail).push(file);
    }
  }
  index = { known, bySuffix };
  trackedIndexes.set(tracked, index);
  return index;
}

/** Vitest project name → directories of the tracked configs that declare it. */
export function projectRootsFromConfigs(configs) {
  const roots = new Map();
  for (const [file, source] of configs) {
    const dir = path.posix.dirname(file);
    for (const [, name] of source.matchAll(/\bname:\s*['"`]([^'"`$]+)['"`]/g)) {
      if (!roots.has(name)) roots.set(name, []);
      if (!roots.get(name).includes(dir)) roots.get(name).push(dir);
    }
  }
  return roots;
}

let projectRoots;
function repoProjectRoots() {
  projectRoots ??= projectRootsFromConfigs(
    execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 1 << 28 })
      .split('\n')
      .filter(f => /(^|\/)vitest[^/]*\.config\.[cm]?[jt]s$/.test(f) && !f.includes('node_modules/'))
      .map(f => [f, fs.readFileSync(f, 'utf8')]),
  );
  return projectRoots;
}

const runJobs = runId =>
  ghJson(`repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100`, '-q', '.jobs[]|@json');
// Jobs whose log names the failing test files: the unit lists and the package E2E list.
const isFileListJob = name => /UNIT Test|\/ E2E Test \(/.test(name);
// Grouped container-store jobs: their store steps keep completed failures if the job ended early.
const isGroupedJob = name => /^Combined Store Tests \/ test \(containers \d+/.test(name);
const ENDED_EARLY = new Set(['cancelled', 'timed_out']);
// Workflows with jobs tiered as a whole, beside Prebuild's.
const JOB_WORKFLOWS = ['prebuild.yml', 'secrets.test-workspaces.yml', 'lint.yml'];
class MissingJobLog extends Error {}

export function jobLog(jobId, request = gh) {
  const url = `repos/${repo}/actions/jobs/${jobId}/logs`;
  const read = (...flags) => {
    try {
      return request(...flags, url);
    } catch (error) {
      if (/\bHTTP 404\b/.test(error.stderr)) {
        throw new MissingJobLog(`log for job ${jobId} not found (HTTP 404)`, { cause: error });
      }
      throw error;
    }
  };
  // Job logs contain terminal colour codes; newer gh refuses to print them without
  // --allow-escape-sequences, older gh doesn't know the flag.
  try {
    return read('--allow-escape-sequences');
  } catch (error) {
    if (!/unknown flag/.test(String(error.stderr))) throw error;
    return read();
  }
}

function packageDir(file) {
  const parts = file.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const dir = parts.slice(0, i).join('/');
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return parts.slice(0, 2).join('/');
}

let trackedTestFiles;
function repoTestFiles() {
  trackedTestFiles ??= execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 1 << 28 })
    .split('\n')
    .filter(f => TEST_FILE.test(f) && !f.includes('node_modules/'));
  return trackedTestFiles;
}

/**
 * The keys a job failed. A job tiered as a whole blames its key only when the job failed; a
 * grouped job (its keys carry `passed`) keeps the store steps that completed with a failure even
 * when a later step's timeout or a cancellation ended the job.
 */
export function failedJobKeys(job, keys) {
  return job.conclusion === 'failure' || keys.passed ? keys.failed : [];
}

/**
 * Whether a failed job's tier key passed on a later attempt of the job or in a later green run of
 * the same head (`candidates` holds those runs' jobs; the caller keeps them to the same workflow
 * and head). Grouped jobs are judged by the key's own store step in any grouped job, since a
 * group's name lists the stores it selected and that can change between runs; a sibling's new
 * failure doesn't hide a recovery and a skipped or cancelled retry isn't one. Jobs tiered as a
 * whole go by the conclusion of the job with the same name.
 */
export function passedOnRetry(job, key, candidates, keysOf) {
  const grouped = Boolean(keysOf(job).passed);
  return candidates.some(j => {
    if (j === job) return false;
    if (j.run_id === job.run_id && !(j.run_attempt > job.run_attempt)) return false;
    const { passed } = keysOf(j);
    if (grouped) return Boolean(passed?.includes(key));
    return j.name === job.name && !passed && j.conclusion === 'success';
  });
}

/**
 * The verdict for each tier key a failed PR job failed: `flake` when the key passed on a later
 * attempt or in a later green run of the same head (`candidates`, see passedOnRetry). When
 * `diffContext` is provided (`{ nextGreenHead, diffFiles }`), non-flake failures are classified
 * with `classifyJobFailure` so only PRs that fixed source code promote a job; without it,
 * falls back to `settled ? 'fail' : 'unresolved'`.
 */
export function failureVerdicts(job, keys, candidates, keysOf, settled, diffContext) {
  return failedJobKeys(job, keys).map(key => {
    const rerunPassed = passedOnRetry(job, key, candidates, keysOf);
    if (diffContext) {
      return { key, verdict: classifyJobFailure({ rerunPassed, ...diffContext }) };
    }
    return {
      key,
      verdict: rerunPassed ? 'flake' : settled ? 'fail' : 'unresolved',
    };
  });
}

function versioningCommand(tiers, { runId, date, escapesOut }) {
  const jobs = runJobs(runId).filter(j => j.conclusion && j.conclusion !== 'skipped');
  const files = jobs
    .filter(j => j.conclusion === 'failure' && isFileListJob(j.name))
    .flatMap(j => failingFilesFromLog(jobLog(j.id)));
  const ran = [];
  const failedJobs = [];
  for (const job of jobs) {
    const keys = jobKeysFor(job.workflow_name, job.name, () => jobLog(job.id), job.steps);
    ran.push(...keys.ran);
    failedJobs.push(...failedJobKeys(job, keys));
  }
  // The versioning PR runs every job, so this is where new jobs join the list.
  const added = addJobKeys(tiers, ran, date);
  const before = structuredClone(tiers);
  const moved = applyVersioningFailures(tiers, [...files, ...failedJobs], date);
  if (escapesOut) {
    const escaped = escapedFiles(before, moved);
    fs.writeFileSync(escapesOut, `${JSON.stringify({ run_id: runId, ...escaped })}\n`);
    console.error(`escaped (out before this run): ${escaped.files.length} files, ${escaped.jobs.length} jobs`);
  }
  console.error(`versioning run ${runId}: ${moved.length} files and jobs in; new jobs: ${added.length}`);
  for (const f of moved) console.error(`  in ${f}`);
  for (const k of added) console.error(`  new ${k}`);
}

function dailyCommand(tiers, { days, date, budgetMinutes }) {
  const startedAt = Date.now();
  ghStopAt = startedAt + (Number(budgetMinutes) + GH_GRACE_MINUTES) * 60_000;
  const since = daysBefore(date, Number(days));
  // One page line per page carries total_count, so a range over the cap can be split.
  const listRange = workflow => range => {
    const lines = ghJson(
      `repos/${repo}/actions/workflows/${workflow}/runs?created=${range}&per_page=100`,
      '-q',
      '{total:.total_count}, (.workflow_runs[]|select(.event=="pull_request" or .event=="workflow_run")|{id,head_branch,head_repo:.head_repository.full_name,head_sha,created_at,conclusion,run_attempt,workflow_id})|@json',
    );
    return {
      total: Math.max(0, ...lines.filter(l => 'total' in l).map(l => l.total)),
      runs: lines.filter(l => !('total' in l)),
    };
  };
  const runs = prRuns(
    JOB_WORKFLOWS.flatMap(workflow => listRunsByDay(listRange(workflow), since, date)),
    repo,
  );
  const laterGreenRun = run =>
    runs.some(
      r =>
        r.id !== run.id &&
        r.workflow_id === run.workflow_id &&
        r.head_sha === run.head_sha &&
        r.created_at > run.created_at &&
        r.conclusion === 'success',
    );

  const laterGreenJobsCache = new Map();
  const laterGreenJobs = run => {
    if (!laterGreenJobsCache.has(run.id))
      laterGreenJobsCache.set(
        run.id,
        runs
          .filter(
            r =>
              r.id !== run.id &&
              r.workflow_id === run.workflow_id &&
              r.head_sha === run.head_sha &&
              r.created_at > run.created_at &&
              r.conclusion === 'success',
          )
          .flatMap(r => runJobs(r.id)),
      );
    return laterGreenJobsCache.get(run.id);
  };
  const compareCache = new Map();
  const ownCache = new Map();
  const ownFiles = sha => {
    if (!ownCache.has(sha)) ownCache.set(sha, ownChangedFiles(sha, undefined, { stopAt: ghStopAt }));
    return ownCache.get(sha);
  };
  const toInspect = runsToInspect(runs);
  const ready = (run, seen) => waitingRunReady(runs, run, seen);
  const remembered = toInspect.filter(r => tiers.inspected_runs?.[r.id]?.attempt === r.run_attempt);
  const skipped = remembered.filter(r => {
    const seen = tiers.inspected_runs[r.id];
    return seen.unreadable || (!seen.deferred && (!seen.waiting || !ready(r, seen)));
  });
  console.error(
    `inspecting ${toInspect.length - skipped.length} of ${runs.length} PR runs since ${since} (${skipped.length} settled, still waiting or unreadable)`,
  );
  const diffToNextGreen = (run, next) => {
    if (!next) return null;
    const key = `${run.head_sha}...${next.head_sha}`;
    if (!compareCache.has(key)) {
      const pages = ghJson(`repos/${repo}/compare/${key}?per_page=100`, '-q', '{files}|@json');
      compareCache.set(
        key,
        compareFiles(pages) ?? gitDiffFiles(run.head_sha, next.head_sha, undefined, { stopAt: ghStopAt }),
      );
    }
    return onlyOwnChanges(compareCache.get(key), ownFiles(run.head_sha), ownFiles(next.head_sha));
  };
  const inspectRun = run => {
    const failures = [];
    const jobs = runJobs(run.id);
    const next = nextGreenRun(runs, run);
    const passedLater = job =>
      jobs.some(j => j.name === job.name && j.run_attempt > job.run_attempt && j.conclusion === 'success') ||
      laterGreenRun(run);
    for (const job of jobs.filter(
      j => j.conclusion === 'failure' || (isGroupedJob(j.name) && ENDED_EARLY.has(j.conclusion)),
    )) {
      const failedOn = job.completed_at?.slice(0, 10) ?? run.created_at.slice(0, 10);
      // A green reattempt is inspected only for its merged jobs' suites; first-attempt green
      // policy for everything else is unchanged.
      if (run.conclusion === 'success' && !isMergedSuiteJob(job)) continue;
      if (!isFileListJob(job.name)) {
        const keys = jobKeysFor(job.workflow_name, job.name, () => jobLog(job.id), job.steps);
        const keysOf = j => jobKeysFor(j.workflow_name, j.name, () => '', j.steps);
        const candidates = [...jobs, ...laterGreenJobs(run)];
        const needsDiff = failedJobKeys(job, keys).some(k => !passedOnRetry(job, k, candidates, keysOf));
        const diffFiles = needsDiff ? diffToNextGreen(run, next) : null;
        for (const { key, verdict } of failureVerdicts(job, keys, candidates, keysOf, false, {
          nextGreenHead: next?.head_sha,
          diffFiles,
        }))
          failures.push({ file: key, jobId: String(job.id), date: failedOn, verdict });
        continue;
      }
      const rerunPassed = passedLater(job);
      const diffFiles = next && !rerunPassed ? diffToNextGreen(run, next) : null;
      for (const failure of fileListFailures(failingFilesFromLog(jobLog(job.id)), {
        jobId: String(job.id),
        date: failedOn,
        rerunPassed,
        nextGreenHead: next?.head_sha,
        diffFiles,
      }))
        failures.push({ ...failure, pkgDir: packageDir(failure.file) });
    }
    return markRunWideJobFailures(failures);
  };
  const inspected = inspectRuns(tiers, toInspect, inspectRun, {
    deadline: startedAt + Number(budgetMinutes) * 60_000,
    ready,
  });
  const { tally, caught, removed, added, out, left, unreadable, scrubbed } = settleDay(
    tiers,
    inspected,
    date,
    Number(days),
    repoTestFiles(),
  );
  if (scrubbed.jobs) {
    console.error(
      `scrubbed job-wide catches: ${scrubbed.jobs} jobs, ${scrubbed.verdicts} verdicts (${scrubbed.revertedOut.length} reverted out, ${scrubbed.updated.length} updated)`,
    );
  }
  for (const { run, reason } of unreadable)
    console.error(
      `run ${run.id} unreadable after ${MAX_DEFERRALS} nights (${reason}); ignoring it, files may move out`,
    );
  if (left) {
    console.error(
      `stopped early (time budget ${budgetMinutes} min or GitHub errors): ${left} runs left for the next run; no files move out today`,
    );
  }
  console.error(`unreadable runs ignored: ${unreadable.length}`);
  const jobWide = jobWideSummary(inspected.failures);
  console.error(`job-wide failures: ${jobWide.jobs} jobs, ${jobWide.files} files`);
  console.error(`PR failures since ${since}: ${JSON.stringify(tally)}`);
  console.error(
    `catches and job failures: ${caught.length} in; deleted: ${removed.length}; new: ${added.length}; moved out: ${out.length}`,
  );
  for (const f of caught) console.error(`  in ${f}`);
  for (const f of out) console.error(`  out ${f}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const args = {
    tiers: null,
    runId: null,
    days: String(LOOKBACK_DAYS),
    date: new Date().toISOString().slice(0, 10),
    budgetMinutes: String(DAILY_BUDGET_MINUTES),
    escapesOut: null,
    revertLegacy: 'false',
  };
  for (const arg of rest) {
    const m = /^--([a-z-]+)=(.*)$/.exec(arg);
    const key = m?.[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!m || !(key in args)) throw new Error(`unknown argument ${arg}`);
    args[key] = m[2];
  }
  if (!args.tiers) throw new Error('--tiers=<file> is required');
  const tiers = JSON.parse(fs.readFileSync(args.tiers, 'utf8'));
  if (command === 'versioning') {
    if (!args.runId) throw new Error('--run-id=<id> is required');
    versioningCommand(tiers, args);
  } else if (command === 'daily') {
    dailyCommand(tiers, args);
  } else if (command === 'scrub') {
    const revertLegacy = args.revertLegacy === 'true';
    let addedSinceCutoff = null;
    if (revertLegacy) {
      const cutoff = daysBefore(args.date, WINDOW_DAYS);
      const output = execFileSync(
        'git',
        ['log', `--since=${cutoff}T00:00:00Z`, '--no-renames', '--diff-filter=A', '--name-only', '--pretty=format:'],
        { encoding: 'utf8', maxBuffer: 1 << 28 },
      );
      addedSinceCutoff = new Set(output.split('\n').filter(Boolean));
    }
    const scrubbed = scrubJobWideCatches(tiers, args.date, JOB_WIDE_FILES, { revertLegacy, addedSinceCutoff });
    const out = moveOut(tiers, args.date);
    console.error(
      `scrubbed job-wide catches: ${scrubbed.jobs} jobs, ${scrubbed.verdicts} verdicts (${scrubbed.revertedOut.length} reverted out, ${scrubbed.updated.length} updated); moved out: ${out.length}`,
    );
  } else {
    throw new Error(`unknown command ${command}; use versioning, daily, or scrub`);
  }
  tiers.updated = args.date;
  fs.writeFileSync(args.tiers, `${JSON.stringify(tiers, null, 2)}\n`);
}

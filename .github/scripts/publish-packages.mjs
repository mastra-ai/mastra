#!/usr/bin/env node

// Publishes every non-private workspace package whose version is not on npm
// yet, several at a time.
//
// `pnpm publish -r` publishes one package at a time. Each publish is mostly
// waiting on npm (OIDC token exchange, upload, provenance signing), so a
// 158-package stable release spent ~21 minutes in that loop. This runs the
// same `pnpm publish` per package, in parallel, but keeps dependency order:
// a package is only published after every workspace package it depends on at
// runtime (dependencies, optionalDependencies, peerDependencies) is on npm,
// so nobody can install a version whose dependencies don't exist yet.
//
// Packages already on the registry at their current version are skipped, so
// re-running after a partial failure publishes only what's left — the same
// behavior `pnpm publish -r` has. A failed publish is retried, and an attempt
// that hangs is killed after PUBLISH_TIMEOUT_MS (default 10 minutes).
//
// Provenance signing can fail on its own: the sigstore transparency log
// sometimes answers 409 "an equivalent entry already exists" for minutes at a
// time. After such a failure the registry is polled for up to
// PUBLISH_REGISTRY_LAG_MS (default 30s) in case the version landed anyway, and
// the publish is retried more times with a longer backoff (30s up to 5 minutes).
//
// If a package still fails, every package that doesn't depend on it (directly
// or through another package) is still published; the ones that do are left
// out, and the script exits 1 at the end with a summary. Re-running publishes
// what is left.
//
// --move-latest (for a stable published under a tag other than latest, e.g.
// pre-latest) points `latest` at every package's version once all of them are
// on npm, so nobody installs a half-published release from latest. npm has no
// all-or-nothing tag move, so it runs one `npm dist-tag add` per package and
// skips packages already there: a re-run finishes a partial move. It
// authenticates like the publishes, through OIDC trusted publishing: that
// needs npm 11.21.0+ and "Allow npm dist-tag" on each package's trusted
// publisher.
//
// Before it moves anything, --move-latest waits until npm serves every
// version it is about to point latest at: the install metadata (the
// abbreviated packument npm and pnpm read) lists the version and its tarball
// downloads in full and matches dist.integrity, before the wait runs out.
// npm takes 1-25 minutes after an accepted upload before that is
// true, and a version npm staged instead of publishing never gets there.
// Moving latest earlier sends `npm install <pkg>` to a version that can't be
// installed yet. If a version isn't installable within
// PUBLISH_INSTALLABLE_TIMEOUT_MS (default 40 minutes), latest is not moved
// for any package and the script exits 1; re-running waits again.
//
// Usage:
//   node publish-packages.mjs [--tag <dist-tag>] [--concurrency <n>] [--registry <url>]
//                             [--pnpm-filter-prod <filter>]... [--only-prerelease <id>]
//                             [--pack-dir <dir>] [--reuse-from <registry>]...
//                             [--time-limit <minutes>] [--move-latest] [--dry-run]
//
// --pnpm-filter-prod limits the release to the packages pnpm selects with
// `--filter-prod` (for example '@mastra/playground-ui...' for a package and
// its production dependencies). --dry-run runs every `pnpm publish` with
// --dry-run: packages are packed and checked, nothing is uploaded.
//
// --only-prerelease limits the release to versions whose prerelease starts
// with <id>: `alpha` matches 1.2.0-alpha.3, `my-branch` matches
// 0.0.0-my-branch-20261204120000. Packages left at another version (a stable
// one the run did not bump) are skipped, for a registry that should only get
// the versions this run made.
//
// --pack-dir packs each package once into <dir> and uploads that tarball with
// `npm publish <tarball>`. A later run with the same <dir> (for example against
// a second registry) uploads the same file instead of packing again, so both
// registries serve byte-identical tarballs and lockfiles work against either.
// Packing twice is not enough: pnpm does not write dependency fields in a
// fixed order, so two packs of one build can differ.
//
// --reuse-from (with --pack-dir) covers a re-run that lost <dir>: before
// packing a package, each of these registries is asked for the version. If one
// has it, its tarball is downloaded, checked against its dist.integrity and
// uploaded instead of a fresh pack, so the registries still match. These reads
// are anonymous.
//
// --time-limit stops the run after <minutes>: no attempt starts after that,
// and publishes still running are killed. Packages left out count as failed.
// For a best-effort registry that must not use up the job's time.
//
// Lifecycle scripts (prepack etc.) and env such as NPM_CONFIG_PROVENANCE
// apply exactly as they do for `pnpm publish -r`.
//
// `pnpm publish` authenticates through .npmrc. The script's own registry reads
// (is this version published yet?) are anonymous, which a private registry
// such as Google Artifact Registry answers with 401: set PUBLISH_REGISTRY_TOKEN
// to send it as a bearer token on those reads.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const DEFAULT_CONCURRENCY = 8;
const PUBLISH_ATTEMPTS = 3;
const SIGNING_PUBLISH_ATTEMPTS = 6;
const RETRY_DELAY_MS = Number(process.env.PUBLISH_RETRY_DELAY_MS ?? 15_000);
// Waits after each failed attempt, in RETRY_DELAY_MS units: 15s, 30s for an
// ordinary failure; 30s, 1m, 2m, 4m, 5m for a provenance-signing failure.
const RETRY_STEPS = [1, 2];
const SIGNING_RETRY_STEPS = [2, 4, 8, 16, 20];
const REGISTRY_LAG_MS = Number(process.env.PUBLISH_REGISTRY_LAG_MS ?? 30_000);
const REGISTRY_POLL_MS = 2_000;
const PUBLISH_TIMEOUT_MS = Number(process.env.PUBLISH_TIMEOUT_MS ?? 10 * 60_000);
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 15_000;
const INSTALLABLE_TIMEOUT_MS = Number(process.env.PUBLISH_INSTALLABLE_TIMEOUT_MS ?? 40 * 60_000);
const INSTALLABLE_POLL_MS = Number(process.env.PUBLISH_INSTALLABLE_POLL_MS ?? 15_000);

function parseArgs(argv) {
  const options = {
    tag: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    registry: undefined,
    pnpmFilters: [],
    onlyPrerelease: undefined,
    packDir: undefined,
    reuseFrom: [],
    deadline: undefined,
    moveLatest: false,
    dryRun: false,
  };
  const value = i => {
    if (argv[i] === undefined || argv[i].startsWith('--')) {
      console.error(`Missing value for ${argv[i - 1]}`);
      process.exit(2);
    }
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tag') options.tag = value(++i);
    else if (arg === '--concurrency') options.concurrency = Number(value(++i));
    else if (arg === '--registry') options.registry = value(++i).replace(/\/+$/, '');
    else if (arg === '--pnpm-filter-prod') options.pnpmFilters.push('--filter-prod', value(++i));
    else if (arg === '--only-prerelease') options.onlyPrerelease = value(++i);
    else if (arg === '--pack-dir') options.packDir = path.resolve(value(++i));
    else if (arg === '--reuse-from') options.reuseFrom.push(value(++i).replace(/\/+$/, ''));
    else if (arg === '--time-limit') {
      const minutes = Number(value(++i));
      if (!(minutes > 0)) {
        console.error(`Invalid --time-limit value: ${argv[i]}`);
        process.exit(2);
      }
      // Whole milliseconds: execFile refuses a fractional timeout.
      options.deadline = Date.now() + Math.floor(minutes * 60_000);
    } else if (arg === '--move-latest') options.moveLatest = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (options.reuseFrom.length > 0 && !options.packDir) {
    console.error('--reuse-from needs --pack-dir');
    process.exit(2);
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    console.error(`Invalid --concurrency value: ${options.concurrency}`);
    process.exit(2);
  }
  return options;
}

// Whether `version`'s prerelease (after the first `-`, before any `+build`)
// is `id` or starts with `id.` / `id-`.
function hasPrerelease(version, id) {
  // Build metadata may contain hyphens too, so drop it before looking for the prerelease.
  const core = version.split('+')[0];
  const dash = core.indexOf('-');
  if (dash === -1) return false;
  const prerelease = core.slice(dash + 1);
  return prerelease === id || prerelease.startsWith(`${id}.`) || prerelease.startsWith(`${id}-`);
}

function discoverPublishablePackages(pnpmFilters) {
  const output = execFileSync('pnpm', ['m', 'ls', '--depth', '-1', '--json', ...pnpmFilters], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const packages = new Map();
  for (const pkg of JSON.parse(output)) {
    if (!pkg.name || !pkg.path) continue;
    const manifest = JSON.parse(readFileSync(path.join(pkg.path, 'package.json'), 'utf8'));
    if (manifest.private) continue;
    packages.set(manifest.name, { name: manifest.name, version: manifest.version, directory: pkg.path, manifest });
  }
  return packages;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// npm signs the provenance statement, and records it in the sigstore
// transparency log (Rekor), before it uploads anything.
const isSigningFailure = output => /TLOG_|tlog entry|transparency log|sigstore|fulcio|rekor|provenance/i.test(output);
const isTransient = status => status === 408 || status === 429 || status >= 500;

// The response for a 200, undefined for a 404. Retries transient failures.
// PUBLISH_REGISTRY_TOKEN goes only to the registry being published to.
// `deadline` (a Date.now() value) caps every attempt, including reading the
// body of the response returned.
async function registryGet(url, what, { headers = {}, deadline = Infinity, authenticated = true } = {}) {
  for (let attempt = 1; ; attempt++) {
    let status;
    try {
      const timeout = Math.min(FETCH_TIMEOUT_MS, deadline - Date.now());
      if (timeout <= 0) throw new Error('reached the deadline');
      const response = await fetch(url, {
        headers:
          authenticated && process.env.PUBLISH_REGISTRY_TOKEN
            ? { ...headers, authorization: `Bearer ${process.env.PUBLISH_REGISTRY_TOKEN}` }
            : headers,
        signal: AbortSignal.timeout(timeout),
      });
      status = response.status;
      if (status === 200) return response;
      await response.body?.cancel();
      if (status === 404) return undefined;
    } catch (error) {
      status = error.message;
    }
    if ((typeof status === 'number' && !isTransient(status)) || attempt === FETCH_ATTEMPTS) {
      throw new Error(`Could not check ${what}: ${status}`);
    }
    if (Date.now() + 1000 * attempt >= deadline) throw new Error(`Could not check ${what}: reached the deadline`);
    await sleep(1000 * attempt);
  }
}

const encodeName = name => name.replaceAll('/', '%2f');

async function isPublished(registry, { name, version }, deadline) {
  const url = `${registry}/${encodeName(name)}/${encodeURIComponent(version)}`;
  const response = await registryGet(url, `${name}@${version} on ${registry}`, { deadline });
  await response?.body?.cancel();
  return response !== undefined;
}

async function latestVersion(registry, name) {
  const response = await registryGet(`${registry}/-/package/${encodeName(name)}/dist-tags`, `dist-tags of ${name}`);
  return response ? (await response.json()).latest : undefined;
}

// Whether an install can resolve and download the version right now, from
// what installs see (npm's CDN caches the metadata for up to 5 minutes).
// Whether the install metadata lists the version and its tarball downloads in
// full, matching dist.integrity, before `deadline`.
async function isInstallable(registry, { name, version }, deadline) {
  const response = await registryGet(`${registry}/${encodeName(name)}`, `install metadata of ${name}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    deadline,
  });
  const dist = response && (await response.json()).versions?.[version]?.dist;
  if (!dist?.tarball) return false;
  // The metadata can point anywhere; the token only goes to the registry itself.
  const download = await registryGet(dist.tarball, `tarball of ${name}@${version}`, {
    deadline,
    authenticated: dist.tarball.startsWith(`${registry}/`),
  });
  if (!download) return false;
  const bytes = Buffer.from(await download.arrayBuffer());
  if (!dist.integrity) return true;
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}` === dist.integrity;
}

async function waitUntilInstallable(packages, options, registry) {
  const start = Date.now();
  const deadline = start + INSTALLABLE_TIMEOUT_MS;
  let waiting = packages;
  for (;;) {
    const ready = await mapConcurrent(waiting, options.concurrency, pkg =>
      isInstallable(registry, pkg, deadline).catch(() => false),
    );
    waiting = waiting.filter((_, i) => !ready[i]);
    const elapsed = Math.round((Date.now() - start) / 1000);
    if (waiting.length === 0) {
      console.log(`All ${packages.length} version(s) are installable from ${registry} (${elapsed}s).`);
      return true;
    }
    if (Date.now() - start + INSTALLABLE_POLL_MS > INSTALLABLE_TIMEOUT_MS) {
      console.log(
        `::error::Not installable from ${registry} after ${elapsed}s, so latest was not moved: ${waiting
          .map(pkg => `${pkg.name}@${pkg.version}`)
          .join(', ')}. Re-run to wait again.`,
      );
      return false;
    }
    console.log(`Waiting for npm to serve ${waiting.length} version(s) (${elapsed}s)...`);
    await sleep(INSTALLABLE_POLL_MS);
  }
}

async function moveLatest(packages, options, registry) {
  const all = [...packages.values()];
  const latest = await mapConcurrent(all, options.concurrency, pkg => latestVersion(registry, pkg.name));
  const toMove = all.filter((pkg, i) => latest[i] !== pkg.version);
  if (!options.dryRun && toMove.length > 0 && !(await waitUntilInstallable(toMove, options, registry))) {
    process.exit(1);
  }
  const results = await mapConcurrent(all, options.concurrency, async (pkg, i) => {
    if (latest[i] === pkg.version) return 'already';
    const change = `${pkg.name} ${latest[i] ?? '(none)'} -> ${pkg.version}`;
    if (options.dryRun) {
      console.log(`Would move latest: ${change}`);
      return 'moved';
    }
    try {
      await promisify(execFile)('npm', [
        'dist-tag',
        'add',
        `${pkg.name}@${pkg.version}`,
        'latest',
        '--registry',
        registry,
      ]);
      console.log(`latest: ${change}`);
      return 'moved';
    } catch (error) {
      console.log(
        `::error::npm dist-tag add ${pkg.name}@${pkg.version} latest failed\n${error.stderr || error.message}`,
      );
      return 'failed';
    }
  });
  const count = result => results.filter(r => r === result).length;
  console.log(`Moved latest for ${count('moved')} package(s); ${count('already')} were already there.`);
  if (count('failed') > 0) {
    console.log(`latest did not move for ${count('failed')} package(s). Re-run to finish the move.`);
    process.exit(1);
  }
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// The packages still to publish that this one needs at runtime.
const runtimeDeps = ({ manifest }, pending) =>
  Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }).filter(
    dep => dep !== manifest.name && pending.has(dep),
  );

// Groups packages into levels: every package's workspace runtime
// dependencies are in an earlier level (or already published).
function dependencyLevels(pending) {
  const remaining = new Map([...pending.values()].map(pkg => [pkg.name, runtimeDeps(pkg, pending)]));
  const done = new Set();
  const levels = [];
  while (remaining.size > 0) {
    const level = [...remaining].filter(([, deps]) => deps.every(dep => done.has(dep))).map(([name]) => name);
    if (level.length === 0) {
      throw new Error(`Dependency cycle between packages: ${[...remaining.keys()].join(', ')}`);
    }
    for (const name of level) {
      remaining.delete(name);
      done.add(name);
    }
    levels.push(level.sort().map(name => pending.get(name)));
  }
  return levels;
}

// The version's tarball from the first `registries` entry that has it,
// checked against its dist.integrity, as [file name, bytes]; undefined if
// none has it. A registry that can't be reached is skipped with a warning,
// so an outage there doesn't stop this publish.
async function downloadPublished(pkg, registries, deadline) {
  for (const registry of registries) {
    const what = `${pkg.name}@${pkg.version} on ${registry}`;
    const url = `${registry}/${encodeName(pkg.name)}/${encodeURIComponent(pkg.version)}`;
    let response;
    try {
      response = await registryGet(url, what, { authenticated: false, deadline });
    } catch (error) {
      console.log(`::warning::${error.message}; packing ${pkg.name}@${pkg.version} without checking it`);
      continue;
    }
    if (!response) continue;
    const { dist } = await response.json();
    const tarball = await registryGet(dist.tarball, `the tarball of ${what}`, { authenticated: false, deadline });
    if (!tarball) throw new Error(`${what} lists ${dist.tarball}, which is not there`);
    const bytes = Buffer.from(await tarball.arrayBuffer());
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (integrity !== dist.integrity) {
      throw new Error(`The tarball of ${what} does not match its integrity ${dist.integrity}`);
    }
    return [path.basename(new URL(dist.tarball).pathname), bytes];
  }
  return undefined;
}

// The package's tarball in `packDir`: downloaded from a --reuse-from registry
// that already has the version, else packed, on first use. Written into a
// temporary directory and renamed into place, so an interrupted pack or
// download never leaves a partial tarball for a later run to upload.
async function packOnce(pkg, options) {
  const { packDir } = options;
  const target = path.join(packDir, `${pkg.name.replace('/', '__')}@${pkg.version}`);
  if (!existsSync(target)) {
    mkdirSync(packDir, { recursive: true });
    const staging = mkdtempSync(path.join(packDir, '.pack-'));
    try {
      const published = await downloadPublished(pkg, options.reuseFrom, options.deadline);
      if (published) {
        writeFileSync(path.join(staging, published[0]), published[1]);
        console.log(`Reusing the published tarball of ${pkg.name}@${pkg.version} instead of packing it again`);
      } else {
        await promisify(execFile)('pnpm', ['pack', '--pack-destination', staging], {
          cwd: pkg.directory,
          timeout: Math.max(1, Math.min(PUBLISH_TIMEOUT_MS, timeLeft(options))),
        });
      }
      renameSync(staging, target);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  const tarballs = readdirSync(target).filter(file => file.endsWith('.tgz'));
  if (tarballs.length !== 1) throw new Error(`Expected one tarball in ${target}, found ${tarballs.length}`);
  return path.join(target, tarballs[0]);
}

// Milliseconds until --time-limit runs out (Infinity without one).
const timeLeft = options => (options.deadline === undefined ? Infinity : Math.max(0, options.deadline - Date.now()));

async function runPublish(pkg, options) {
  let command = 'pnpm';
  let cwd = pkg.directory;
  const args = ['publish'];
  if (options.packDir) {
    try {
      args.push(await packOnce(pkg, options));
    } catch (error) {
      return { code: 1, output: `Packing failed: ${error.stderr || error.message}\n` };
    }
    if (timeLeft(options) === 0) return { code: 1, output: 'Reached --time-limit after packing; not uploaded.\n' };
    // npm reads the workspace root's .npmrc from here, like pnpm does.
    command = 'npm';
    cwd = process.cwd();
  } else {
    args.push('--no-git-checks');
  }
  args.push('--access', 'public');
  if (options.tag) args.push('--tag', options.tag);
  // npm finds the registry's token by the URL's directory: without the
  // trailing slash, `…/project/repo` is a file in `…/project/` and the
  // `//…/project/repo/:_authToken` line never matches.
  if (options.registry) args.push('--registry', command === 'npm' ? `${options.registry}/` : options.registry);
  if (options.dryRun) args.push('--dry-run');
  return new Promise(resolve => {
    // Its own process group, so a timeout kills the publish and everything it
    // started (lifecycle scripts, the upload) instead of leaving them running.
    const child = spawn(command, args, { cwd, env: process.env, detached: true });
    let output = '';
    const limited = timeLeft(options) < PUBLISH_TIMEOUT_MS;
    const timer = setTimeout(
      () => {
        output += limited
          ? '\nReached --time-limit; killed.\n'
          : `\nTimed out after ${PUBLISH_TIMEOUT_MS / 1000}s; killed.\n`;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already exited between the timer firing and the kill.
        }
      },
      Math.min(PUBLISH_TIMEOUT_MS, timeLeft(options)),
    );
    child.stdout.setEncoding('utf8').on('data', chunk => (output += chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => (output += chunk));
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ code: 1, output: `${output}${error.message}\n` });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

// Whether the version is on the registry, polling for up to `lagMs` because a
// version npm just accepted can take a while to show.
async function appearsOnRegistry(registry, pkg, lagMs, options) {
  const deadline = Math.min(Date.now() + lagMs, options.deadline ?? Infinity);
  for (;;) {
    if (await isPublished(registry, pkg, options.deadline).catch(() => false)) return true;
    if (Date.now() + REGISTRY_POLL_MS > deadline) return false;
    await sleep(REGISTRY_POLL_MS);
  }
}

async function publishPackage(pkg, options, registry) {
  const id = `${pkg.name}@${pkg.version}`;
  const started = Date.now();
  // Once a signing failure has been seen, the package gets the signing budget and
  // backoff for the rest of its attempts, whatever the later failures are.
  let signingSeen = false;
  let attempts = PUBLISH_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (timeLeft(options) === 0) {
      console.log(`::error::Did not publish ${id}: reached --time-limit`);
      return false;
    }
    const { code, output } = await runPublish(pkg, options);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (code === 0) {
      console.log(
        `::group::${options.dryRun ? 'Dry run of' : 'Published'} ${id} (${seconds}s)\n${output.trimEnd()}\n::endgroup::`,
      );
      return true;
    }
    const signing = isSigningFailure(output);
    if (signing && !signingSeen) {
      signingSeen = true;
      attempts = SIGNING_PUBLISH_ATTEMPTS;
    }
    // The publish can reach npm and still exit non-zero (e.g. a dropped
    // connection after the upload). The registry is the source of truth.
    if (await appearsOnRegistry(registry, pkg, signing ? REGISTRY_LAG_MS : 0, options)) {
      console.log(
        `::group::Published ${id} (${seconds}s, reported a failure but is on the registry)\n${output.trimEnd()}\n::endgroup::`,
      );
      return true;
    }
    if (attempt < attempts && timeLeft(options) > 0) {
      const delay = RETRY_DELAY_MS * (signingSeen ? SIGNING_RETRY_STEPS : RETRY_STEPS)[attempt - 1];
      const why = signing ? ', provenance signing' : '';
      console.log(
        `::group::Retrying ${id} (attempt ${attempt} of ${attempts} failed${why}; next in ${delay / 1000}s)\n${output.trimEnd()}\n::endgroup::`,
      );
      await sleep(Math.min(delay, timeLeft(options)));
    } else {
      console.log(`::error::Failed to publish ${id} after ${attempt} attempt(s)`);
      console.log(output.trimEnd());
    }
  }
  return false;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const registry = options.registry ?? DEFAULT_REGISTRY;
  const packages = discoverPublishablePackages(options.pnpmFilters);
  if (options.onlyPrerelease) {
    const skipped = [...packages.values()].filter(pkg => !hasPrerelease(pkg.version, options.onlyPrerelease));
    for (const pkg of skipped) packages.delete(pkg.name);
    console.log(`Skipping ${skipped.length} package(s) that are not ${options.onlyPrerelease} prereleases.`);
  }

  const published = await mapConcurrent([...packages.values()], 16, pkg =>
    isPublished(registry, pkg, options.deadline),
  );
  const pending = new Map([...packages.values()].filter((_, i) => !published[i]).map(pkg => [pkg.name, pkg]));
  if (pending.size === 0) {
    console.log('Every publishable package is already on the registry; nothing to publish.');
    if (options.moveLatest) await moveLatest(packages, options, registry);
    return;
  }

  const levels = dependencyLevels(pending);
  console.log(
    `Publishing ${pending.size} package(s) in ${levels.length} dependency level(s), ${options.concurrency} at a time` +
      (options.tag ? ` with tag "${options.tag}"` : '') +
      (options.dryRun ? ' (dry run, nothing is uploaded)' : ''),
  );

  const started = Date.now();
  const failed = [];
  // Package name → the failed package it needs, directly or through another.
  const blockedBy = new Map();
  for (const level of levels) {
    const ready = [];
    for (const pkg of level) {
      const cause = runtimeDeps(pkg, pending)
        .map(dep => blockedBy.get(dep) ?? (failed.includes(pending.get(dep)) ? dep : undefined))
        .find(Boolean);
      if (cause) blockedBy.set(pkg.name, cause);
      else ready.push(pkg);
    }
    const results = await mapConcurrent(ready, options.concurrency, pkg => publishPackage(pkg, options, registry));
    failed.push(...ready.filter((_, i) => !results[i]));
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  if (failed.length === 0) {
    console.log(`${options.dryRun ? 'Dry run of' : 'Published'} ${pending.size} package(s) in ${seconds}s`);
    if (options.moveLatest) await moveLatest(packages, options, registry);
    return;
  }
  const publishedCount = pending.size - failed.length - blockedBy.size;
  console.log(`::error::${failed.length} package(s) failed to publish; ${blockedBy.size} more depend on them`);
  console.log(`Published ${publishedCount} of ${pending.size} package(s) in ${seconds}s`);
  console.log(`Failed: ${failed.map(pkg => `${pkg.name}@${pkg.version}`).join(', ')}`);
  if (blockedBy.size > 0) {
    const blocked = [...blockedBy].map(([name, cause]) => `${name}@${pending.get(name).version} (needs ${cause})`);
    console.log(`Not published because a dependency failed: ${blocked.join(', ')}`);
  }
  console.log('Re-run the publish to publish the remaining packages; already published versions are skipped.');
  process.exit(1);
}

main().catch(error => {
  console.error(error.message);
  process.exit(2);
});

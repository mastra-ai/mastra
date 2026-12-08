#!/usr/bin/env node

// Versions workspace packages for a snapshot or playground-snapshot publish.
//
// Usage:
//   node .github/scripts/version-snapshot.mjs --mode <full|playground> --tag <tag> \
//     [--force-packages <pkg1,pkg2,...>]
//
// Modes:
//   playground  Versions only @mastra/playground-ui, @mastra/observability,
//               @mastra/mcp-apps-components, and their non-private production
//               workspace dependencies to a shared 0.0.0-<tag>-<timestamp>.
//               (Global Changesets versioning would also bump unrelated fixed
//               groups and dependents.)
//   full        Pins workspace dependencies to workspace:* across tracked
//               package.json files, updates pnpm-lock.yaml, exits prerelease
//               mode if .changeset/pre.json exists, writes a forced-packages
//               changeset, and runs `pnpm changeset-cli version --snapshot <tag>`.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateSnapshotTag } from './resolve-snapshot-tag.mjs';

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

export const PLAYGROUND_PACKAGES = ['@mastra/playground-ui', '@mastra/observability', '@mastra/mcp-apps-components'];

export const DEFAULT_FORCED_PACKAGES = ['@mastra/observability', '@mastra/auth-studio', '@mastra/core'];

export function formatSnapshotTimestamp(date = new Date()) {
  return date
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 14);
}

// Snapshot versions (0.0.0-<tag>-<date>) satisfy no semver range, so every
// @mastra/* workspace dep is pinned to workspace:*. A peer is only rewritten
// when the package also installs it (dependencies or devDependencies): pnpm
// can't resolve workspace:* for an optional peer that isn't installed, and
// that failure stops the publish.
export function pinManifestWorkspaceDeps(pkg, workspacePackages) {
  const installed = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  for (const section of DEP_SECTIONS) {
    const deps = pkg[section];
    if (!deps) continue;
    for (const [name, range] of Object.entries(deps)) {
      if (section === 'peerDependencies' && !installed.has(name)) continue;
      // Only @mastra/* deps that are actual workspace packages; some
      // (e.g. @mastra/docusaurus-plugin-*) are published from other repos.
      if (range === 'workspace:^' || (name.startsWith('@mastra/') && workspacePackages.has(name))) {
        deps[name] = 'workspace:*';
      }
    }
  }
  return pkg;
}

export function pinWorkspaceDependencies({ cwd = process.cwd(), workspacePackages, files }) {
  let changedCount = 0;
  for (const relFile of files) {
    const file = path.isAbsolute(relFile) ? relFile : path.join(cwd, relFile);
    const content = readFileSync(file, 'utf8');
    const pkg = JSON.parse(content);
    pinManifestWorkspaceDeps(pkg, workspacePackages);
    const updated = JSON.stringify(pkg, null, 2) + '\n';
    if (updated !== content) {
      console.log(`Updating ${relFile}`);
      writeFileSync(file, updated);
      changedCount++;
    }
  }
  console.log(`Finished updating workspace dependencies. ${changedCount} files updated.`);
  return changedCount;
}

export function versionPlaygroundPackages({ packages, tag, required = PLAYGROUND_PACKAGES, date = new Date() }) {
  validateSnapshotTag(tag);
  const publicPackages = packages
    .map(pkg => {
      const manifestPath = path.join(pkg.path, 'package.json');
      return {
        path: manifestPath,
        manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
      };
    })
    .filter(pkg => !pkg.manifest.private);

  for (const name of required) {
    if (!publicPackages.some(pkg => pkg.manifest.name === name)) {
      throw new Error(`${name} is missing from the snapshot package set`);
    }
  }

  const names = new Set(publicPackages.map(pkg => pkg.manifest.name));
  const version = `0.0.0-${tag}-${formatSnapshotTimestamp(date)}`;

  for (const { path: file, manifest } of publicPackages) {
    manifest.version = version;
    for (const field of DEP_SECTIONS) {
      for (const name of Object.keys(manifest[field] || {})) {
        if (names.has(name)) manifest[field][name] = 'workspace:*';
      }
    }
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  }

  console.log(
    `Versioned ${publicPackages.length} playground snapshot packages to ${version}: ${publicPackages
      .map(pkg => pkg.manifest.name)
      .sort()
      .join(', ')}`,
  );
  return { version, names: publicPackages.map(pkg => pkg.manifest.name).sort() };
}

export function writeForcedPackagesChangeset({ cwd = process.cwd(), packages }) {
  if (packages.length === 0) return;
  const frontmatter = packages.map(name => `'${name}': patch`).join('\n');
  const content = `---\n${frontmatter}\n---\n\nInclude forced packages in snapshot publishes.\n`;
  writeFileSync(path.join(cwd, '.changeset', 'snapshot-forced-packages.md'), content);
}

function runCommand(command, args, { cwd, capture = false } = {}) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
}

function runPlaygroundMode({ cwd, tag }) {
  const filterArgs = PLAYGROUND_PACKAGES.flatMap(name => ['--filter-prod', `${name}...`]);
  const raw = runCommand('pnpm', [...filterArgs, 'list', '--depth', '-1', '--json'], {
    cwd,
    capture: true,
  });
  const packages = JSON.parse(raw);
  versionPlaygroundPackages({ packages, tag });
}

function runFullMode({ cwd, tag, forcePackages }) {
  const workspacePackages = new Set(
    JSON.parse(runCommand('pnpm', ['m', 'ls', '--depth', '-1', '--json'], { cwd, capture: true }))
      .map(pkg => pkg.name)
      .filter(Boolean),
  );
  const filesOutput = runCommand('git', ['ls-files', '*/package.json'], { cwd, capture: true }).trim();
  const files = filesOutput ? filesOutput.split('\n') : [];

  pinWorkspaceDependencies({ cwd, workspacePackages, files });
  runCommand('pnpm', ['install', '--no-frozen-lockfile', '--lockfile-only'], { cwd });

  if (existsSync(path.join(cwd, '.changeset', 'pre.json'))) {
    runCommand('pnpm', ['changeset-cli', 'pre', 'exit'], { cwd });
  }

  writeForcedPackagesChangeset({ cwd, packages: forcePackages });
  runCommand('pnpm', ['changeset-cli', 'version', '--snapshot', tag], { cwd });
}

function parseArgs(argv) {
  const options = {
    mode: '',
    tag: '',
    forcePackages: DEFAULT_FORCED_PACKAGES,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') {
      if (i + 1 >= argv.length) throw new Error('--mode requires a value');
      options.mode = argv[++i];
    } else if (arg === '--tag') {
      if (i + 1 >= argv.length) throw new Error('--tag requires a value');
      options.tag = argv[++i];
    } else if (arg === '--force-packages') {
      if (i + 1 >= argv.length) throw new Error('--force-packages requires a value');
      options.forcePackages = argv[++i]
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.mode !== 'full' && options.mode !== 'playground') {
    throw new Error(`--mode must be "full" or "playground", got "${options.mode}"`);
  }
  validateSnapshotTag(options.tag);
  return options;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const cwd = process.cwd();
    if (options.mode === 'playground') {
      runPlaygroundMode({ cwd, tag: options.tag });
    } else {
      runFullMode({ cwd, tag: options.tag, forcePackages: options.forcePackages });
    }
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}

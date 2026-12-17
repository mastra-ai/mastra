#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readChangesets } from '@changesets/read';
import { parseArguments } from './args.js';
import { promptForVersionBumps } from './changeset/getVersionBumps.js';
import { rootDir } from './config.js';
import { getChangedPackages } from './git/getChangedPackages.js';
import type { VersionBumps } from './types.js';
import { updatePeerDependencies } from './versions/updatePeerDependencies.js';

function run(args: string[]) {
  const cli = fileURLToPath(import.meta.resolve('@changesets/cli/bin.js'));
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: rootDir, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// Bare `pnpm changeset` retains Mastra's preselected public packages and patch defaults.
async function creationArgs(args: string[]) {
  const { major, minor, patch, message, skipPrompt } = parseArguments(args);
  if (skipPrompt && (!message.trim() || !(major.length || minor.length || patch.length))) {
    throw new Error('Provide a message and at least one of --major, --minor or --patch with --skipPrompt.');
  }
  const changed = await getChangedPackages();
  const selected = {
    major,
    minor: minor.filter(name => !major.includes(name)),
    patch: [...new Set([...patch, ...changed.map(pkg => pkg.name)])].filter(
      name => !major.includes(name) && !minor.includes(name),
    ),
  };
  const bumps = skipPrompt ? selected : await promptForVersionBumps(selected);
  const flags = ['add'];
  for (const type of ['major', 'minor', 'patch'] as const) {
    if (bumps[type].length) flags.push(`--${type}`, bumps[type].join(','));
  }
  if (message) flags.push(`--message=${message}`);
  return flags;
}

async function main(args: string[]) {
  const [command] = args;
  if (command && !command.startsWith('-') && command !== 'add') return run(args);
  const legacy = !command || /^(-[ms]|--(message|skipPrompt|major|minor|patch))(=|$)/.test(command);
  const flags = legacy ? await creationArgs(args) : args;
  const existing = new Set((await readChangesets(rootDir)).map(change => change.id));
  run(flags);
  // Interactive add may choose a major for any member of the core fixed group.
  for (const change of await readChangesets(rootDir)) {
    if (existing.has(change.id) || !change.releases.some(release => release.type === 'major')) continue;
    const bumps: VersionBumps = {};
    for (const { name, type } of change.releases) {
      if (type !== 'none') bumps[name] = type;
    }
    await updatePeerDependencies(bumps);
  }
}

await main(process.argv.slice(2));

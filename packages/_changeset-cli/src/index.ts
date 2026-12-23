#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChangesetFile } from '@changesets/parse';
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
async function creationArgs({ major, minor, patch, message, skipPrompt }: ReturnType<typeof parseArguments>) {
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
  if (args.some(arg => ['--help', '-h', '--version', '-v'].includes(arg))) return run(args);
  if (command && !command.startsWith('-') && command !== 'add') return run(args);

  const legacy =
    !command || command.startsWith('-m') || /^(-s|--(message|(?:no-)?skipPrompt|major|minor|patch))(=|$)/.test(command);
  const parsed = parseArguments(args);
  const flags = legacy ? await creationArgs(parsed) : args;
  const dir = join(rootDir, '.changeset');
  const existing = new Set(await readdir(dir));
  run(flags);

  // Only inspect new files, not pending or archived releases.
  for (const file of await readdir(dir)) {
    if (existing.has(file) || !file.endsWith('.md')) continue;
    const path = join(dir, file);
    const contents = await readFile(path, 'utf8');
    const change = parseChangesetFile(contents);
    // The upstream argument parser coerces numeric messages like "00123" to 123.
    const message = parsed.message.trim();
    if (message && message !== change.summary && String(Number(message)) === change.summary) {
      await writeFile(path, contents.slice(0, contents.lastIndexOf(change.summary)) + message + '\n');
    }
    if (!change.releases.some(release => release.type === 'major')) continue;
    const bumps: VersionBumps = {};
    for (const { name, type } of change.releases) {
      if (type !== 'none') bumps[name] = type;
    }
    await updatePeerDependencies(bumps);
  }
}

await main(process.argv.slice(2));

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import color from 'picocolors';
import type { VersionBumps } from '../types.js';

function openEditor(template: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'changeset-'));
  const file = join(dir, 'message.md');
  // Same lookup order as git: VISUAL, then EDITOR, then the platform default.
  const command = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');

  try {
    writeFileSync(file, template);
    const result = spawnSync(`${command} "${file}"`, { stdio: 'inherit', shell: true });
    if (result.error || result.status !== 0) {
      throw result.error ?? new Error(`${command} exited with code ${result.status}`);
    }

    // Remove comment lines and trim
    // Some editors save a UTF-8 BOM, which would hide the '#' of the first comment line.
    return readFileSync(file, 'utf8')
      .replace(/^\uFEFF/, '')
      .split('\n')
      .filter(line => !line.startsWith('#'))
      .join('\n')
      .trim();
  } catch (error) {
    throw new Error('Failed to open editor', { cause: error });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createChangesetTemplate(versionBumps: VersionBumps): string {
  const bumpLines = Object.entries(versionBumps)
    .map(([pkg, bump]) => `#   ${pkg}: ${bump}`)
    .join('\n');

  return `# Please enter your changeset message above this line.
# This message will be used to describe the changes in this release.
#
# Version bumps that will be applied:
${bumpLines}
#
# Lines starting with '#' will be ignored.
# An empty message aborts the changeset.
`;
}

export async function getChangesetMessage(
  versionBumps: VersionBumps,
  onCancel: (message?: string) => never,
): Promise<string> {
  const template = createChangesetTemplate(versionBumps);

  const shouldOpenEditor = await p.confirm({
    message: `Please provide a changeset message\n${color.dim('Press <enter> to launch your preferred editor.')}`,
    initialValue: true,
  });

  if (!shouldOpenEditor) {
    return onCancel('Cannot open editor. Aborting...');
  }

  try {
    const message = openEditor(template);

    if (!message) {
      return onCancel('⚠️  No changeset message provided. Aborting...');
    }

    return message;
  } catch (error) {
    p.log.error('Error getting changeset message: ' + (error as Error)?.message);

    throw new Error('Error getting changeset message', { cause: error });
  }
}

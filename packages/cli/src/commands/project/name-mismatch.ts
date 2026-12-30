import { relative, resolve } from 'node:path';
import * as p from '@clack/prompts';
import type { Project } from '../env/platform-api.js';
import { fetchProjects } from '../env/platform-api.js';
import { resolveConfigPath } from '../studio/project-config.js';

/** The name lookup is only for a warning, so it never holds a deploy up for long. */
export const NAME_LOOKUP_TIMEOUT_MS = 5_000;

/** Warning for a stale local project name, or null when the names match. */
export function projectNameMismatchWarning(
  localName: string | undefined,
  platformName: string,
  target: { projectId: string; configFile: string },
): string | null {
  if (!localName || localName === platformName) return null;
  // projectName comes from a committed file: strip control chars and shell-quote everything.
  const shownLocal = withoutControlChars(localName);
  const shownPlatform = withoutControlChars(platformName);
  const message =
    `This directory's project config names the project "${shownLocal}", but on the platform it's "${shownPlatform}". ` +
    `Deploys don't rename projects, so this deploy keeps "${shownPlatform}".`;
  // Don't suggest a command for a name we had to strip.
  if (shownLocal !== localName) return message;
  // Pin the project and the config this deploy read; `--` keeps a dash-prefixed name from parsing as an option.
  const command =
    `mastra project rename --project=${shellArg(target.projectId)} --config=${shellArg(target.configFile)}` +
    ` -- ${shellArg(localName)}`;
  return `${message} To rename it, run from this directory: ${command}`;
}

/** Remove C0 and C1 control characters, so terminal escape sequences print inert. */
function withoutControlChars(value: string): string {
  // oxlint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

/** Warn on a stale local name. Never blocks a deploy; returns the platform name when found. */
export async function warnOnProjectNameMismatch(input: {
  token: string;
  orgId: string;
  projectId: string;
  projectConfig: { projectId?: string; projectName?: string } | null;
  /** The directory being deployed, and the `--config` the deploy read it with. */
  targetDir: string;
  configFile?: string;
  fetchProjectList?: (token: string, orgId: string, signal: AbortSignal) => Promise<Project[]>;
  timeoutMs?: number;
  /** Reuse a prior lookup; null means it found no name, undefined means it has not run. */
  platformName?: string | null;
}): Promise<string | undefined> {
  const { projectConfig } = input;
  if (projectConfig?.projectId !== input.projectId || !projectConfig.projectName) return undefined;

  let platformName = input.platformName;
  if (platformName === undefined) {
    try {
      // The deadline covers the whole lookup, response body included; on expiry the deploy keeps its name.
      const signal = AbortSignal.timeout(input.timeoutMs ?? NAME_LOOKUP_TIMEOUT_MS);
      const expired = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const projects = await Promise.race([
        (input.fetchProjectList ?? fetchProjects)(input.token, input.orgId, signal),
        expired,
      ]);
      platformName = projects.find(project => project.id === input.projectId)?.name;
    } catch {
      return undefined;
    }
  }
  if (!platformName) return undefined;

  // The config this deploy read, relative to where it ran (absolute when it's outside).
  const configPath = resolve(resolveConfigPath(input.targetDir, input.configFile));
  const fromHere = relative(process.cwd(), configPath);
  const warning = projectNameMismatchWarning(projectConfig.projectName, platformName, {
    projectId: input.projectId,
    configFile: fromHere.startsWith('..') ? configPath : fromHere,
  });
  if (warning) p.log.warn(warning);
  return platformName;
}

/** Quote a value for a POSIX shell when it isn't already one safe word. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

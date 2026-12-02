import * as p from '@clack/prompts';
import type { Project } from '../env/platform-api.js';
import { fetchProjects } from '../env/platform-api.js';

/** Warning for a stale local project name, or null when the names match. */
export function projectNameMismatchWarning(
  localName: string | undefined,
  platformName: string,
  target: { projectId: string; configFile?: string },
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
  // Pin the rename to the project and config this deploy used.
  const selectors = `--project ${shellArg(target.projectId)}${target.configFile ? ` --config ${shellArg(target.configFile)}` : ''}`;
  return `${message} To rename it, run from this directory: mastra project rename ${shellArg(localName)} ${selectors}`;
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
  /** The `--config` file the deploy read, if not the default. */
  configFile?: string;
  fetchProjectList?: (token: string, orgId: string) => Promise<Project[]>;
}): Promise<string | undefined> {
  const { projectConfig } = input;
  if (projectConfig?.projectId !== input.projectId || !projectConfig.projectName) return undefined;

  let platformName: string | undefined;
  try {
    const projects = await (input.fetchProjectList ?? fetchProjects)(input.token, input.orgId);
    platformName = projects.find(project => project.id === input.projectId)?.name;
  } catch {
    return undefined;
  }
  if (!platformName) return undefined;

  const warning = projectNameMismatchWarning(projectConfig.projectName, platformName, {
    projectId: input.projectId,
    configFile: input.configFile,
  });
  if (warning) p.log.warn(warning);
  return platformName;
}

/** Quote a value for a POSIX shell when it isn't already one safe word. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

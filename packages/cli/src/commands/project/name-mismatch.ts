import * as p from '@clack/prompts';
import type { Project } from '../env/platform-api.js';
import { fetchProjects } from '../env/platform-api.js';

/**
 * The warning for a deploy whose local project name (`projectName` in
 * `.mastra-project.json`) isn't the project's name on the platform, or null
 * when they match. Deploys never rename a project, so the local name has no
 * effect; renaming takes `mastra project rename`.
 */
export function projectNameMismatchWarning(
  localName: string | undefined,
  platformName: string,
  target: { projectId: string; configFile?: string },
): string | null {
  if (!localName || localName === platformName) return null;
  // The local name comes from a committed config, so it's untrusted: strip
  // control characters before printing it, and shell-quote every value in the
  // suggested command so pasting it can't run anything.
  const shownLocal = withoutControlChars(localName);
  const shownPlatform = withoutControlChars(platformName);
  const message =
    `This directory's project config names the project "${shownLocal}", but on the platform it's "${shownPlatform}". ` +
    `Deploys don't rename projects, so this deploy keeps "${shownPlatform}".`;
  // A name that needed stripping can't be suggested as-is; fix it in the config.
  if (shownLocal !== localName) return message;
  // Name the project, and the config the deploy read, so the command renames
  // this project and updates that config, wherever it's run from.
  const selectors = `--project ${shellArg(target.projectId)}${target.configFile ? ` --config ${shellArg(target.configFile)}` : ''}`;
  return `${message} To rename it, run from this directory: mastra project rename ${shellArg(localName)} ${selectors}`;
}

/** Remove C0 and C1 control characters, so terminal escape sequences print inert. */
function withoutControlChars(value: string): string {
  // oxlint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

/**
 * Warn, before a deploy, when the linked project's local name differs from its
 * platform name. Only for the project the config links (other resolutions
 * already use the platform's name). Never blocks a deploy: if the lookup
 * fails, it says nothing. Returns the platform's name when it found one.
 */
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

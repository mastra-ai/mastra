import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { getToken } from '../auth/credentials.js';
import { resolveCurrentOrg } from '../auth/orgs.js';
import { renameProject } from '../env/platform-api.js';
import { resolveProject } from '../env/resolve-project.js';
import { loadProjectConfig, saveProjectConfig } from '../studio/project-config.js';

export interface ProjectRenameOptions {
  project?: string;
  config?: string;
}

/** Defines `mastra project rename` under `project`; the caller attaches the action. */
export function defineProjectRenameCommand(project: Command) {
  return project
    .command('rename <new-name>')
    .description("Rename the linked project on the platform (its slug and URLs don't change)")
    .option('--project <name|slug|id>', 'Project to rename (defaults to MASTRA_PROJECT_ID or .mastra-project.json)')
    .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)');
}

/** `mastra project rename <new-name>`: slug and URLs stay the same. */
export async function projectRenameAction(newName: string, opts: ProjectRenameOptions = {}): Promise<void> {
  const name = newName.trim();
  if (!name) {
    throw new Error('Pass the new project name: mastra project rename <new-name>');
  }

  const dir = process.cwd();
  const linked = await loadProjectConfig(dir, opts.config);

  // A --config that links nothing is an error, not a fallback to another project.
  if (opts.config && !opts.project && !linked?.projectId) {
    throw new Error(
      `No linked project in ${opts.config}. Check the path, or pass --project <name|slug|id> to choose the project.`,
    );
  }

  // Project: --project, --config, MASTRA_PROJECT_ID, then .mastra-project.json. Org follows the config.
  const fromConfig =
    !opts.project && Boolean(linked?.projectId) && (Boolean(opts.config) || !process.env.MASTRA_PROJECT_ID);
  // --project naming the linked project takes its org too; the deploy warning's hint relies on it.
  const namesLinkedProject =
    Boolean(opts.project) && (opts.project === linked?.projectId || opts.project === linked?.projectSlug);

  const token = await getToken();
  const orgId =
    process.env.MASTRA_ORG_ID ||
    (fromConfig || namesLinkedProject ? linked?.organizationId : undefined) ||
    (await resolveCurrentOrg(token)).orgId;
  // Empty --project (e.g. an unset shell var) counts as omitted.
  const project = await resolveProject(token, orgId, opts.project || (fromConfig ? linked?.projectId : undefined));

  if (project.name === name) {
    p.log.info(`Project is already named "${name}".`);
  } else {
    const renamed = await renameProject(token, orgId, project.id, name);
    p.log.success(
      `Renamed project "${project.name}" to "${renamed.name}". Its slug${renamed.slug ? ` (${renamed.slug})` : ''} and URLs stay the same.`,
    );
  }

  // Update the linked config so the next deploy doesn't warn.
  if (linked?.projectId === project.id && linked.projectName !== name) {
    await saveProjectConfig(dir, { ...linked, projectName: name }, opts.config);
  }
}

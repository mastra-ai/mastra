import * as p from '@clack/prompts';
import { getToken } from '../auth/credentials.js';
import { resolveCurrentOrg } from '../auth/orgs.js';
import { renameProject } from '../env/platform-api.js';
import { resolveProject } from '../env/resolve-project.js';
import { loadProjectConfig, saveProjectConfig } from '../studio/project-config.js';

export interface ProjectRenameOptions {
  project?: string;
  config?: string;
}

/**
 * `mastra project rename <new-name>`: rename the linked project on the
 * platform. Deploys don't rename projects, so this is the only way to change
 * a project's name from the CLI. The slug and URLs stay the same.
 */
export async function projectRenameAction(newName: string, opts: ProjectRenameOptions = {}): Promise<void> {
  const name = newName.trim();
  if (!name) {
    throw new Error('Pass the new project name: mastra project rename <new-name>');
  }

  const dir = process.cwd();
  const linked = await loadProjectConfig(dir, opts.config);

  // An explicit --config names the project to rename. If it doesn't link one
  // (missing or mistyped path), stop rather than rename some other project.
  if (opts.config && !opts.project && !linked?.projectId) {
    throw new Error(
      `No linked project in ${opts.config}. Check the path, or pass --project <name|slug|id> to choose the project.`,
    );
  }

  // Project: --project, then an explicit --config, then MASTRA_PROJECT_ID,
  // then .mastra-project.json. When it comes from the linked config, so does
  // the organization (after MASTRA_ORG_ID), as `mastra deploy` does.
  const fromConfig =
    !opts.project && Boolean(linked?.projectId) && (Boolean(opts.config) || !process.env.MASTRA_PROJECT_ID);
  // --project naming the linked project (the deploy warning's suggested
  // command does, by id) also takes the linked organization, so the command
  // works for a project linked in an org other than the current one.
  const namesLinkedProject =
    Boolean(opts.project) && (opts.project === linked?.projectId || opts.project === linked?.projectSlug);

  const token = await getToken();
  const orgId =
    process.env.MASTRA_ORG_ID ||
    (fromConfig || namesLinkedProject ? linked?.organizationId : undefined) ||
    (await resolveCurrentOrg(token)).orgId;
  // An empty --project (say, from an unset shell variable) counts as omitted.
  const project = await resolveProject(token, orgId, opts.project || (fromConfig ? linked?.projectId : undefined));

  if (project.name === name) {
    p.log.info(`Project is already named "${name}".`);
  } else {
    const renamed = await renameProject(token, orgId, project.id, name);
    p.log.success(
      `Renamed project "${project.name}" to "${renamed.name}". Its slug${renamed.slug ? ` (${renamed.slug})` : ''} and URLs stay the same.`,
    );
  }

  // Keep the config that links this project in step (the --config file when
  // given), so the next deploy doesn't warn about a mismatch.
  if (linked?.projectId === project.id && linked.projectName !== name) {
    await saveProjectConfig(dir, { ...linked, projectName: name }, opts.config);
  }
}

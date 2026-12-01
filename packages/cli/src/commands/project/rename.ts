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

  const token = await getToken();
  const { orgId } = await resolveCurrentOrg(token);
  // An explicit --config names the project file to use, so its project wins
  // over MASTRA_PROJECT_ID; --project still wins over both.
  const project = await resolveProject(token, orgId, opts.project ?? (opts.config ? linked?.projectId : undefined));

  if (project.name === name) {
    p.log.info(`Project is already named "${name}".`);
  } else {
    const renamed = await renameProject(token, orgId, project.id, name);
    p.log.success(
      `Renamed project "${project.name}" to "${renamed.name}". Its slug${renamed.slug ? ` (${renamed.slug})` : ''} and URLs stay the same.`,
    );
  }

  // Keep the local link in step, so the next deploy doesn't warn about a mismatch.
  if (linked?.projectId === project.id && linked.projectName !== name) {
    await saveProjectConfig(dir, { ...linked, projectName: name }, opts.config);
  }
}

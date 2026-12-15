/**
 * The intake writes setup makes once the Factory project exists and its repositories are linked, with
 * the Work step's switch on. GitHub and GitLab go through the same path, so either both land or
 * setup warns the same way for both. With the switch off, setup calls none of this.
 */
import {
  fetchIntakeConfig,
  saveIntakeBinding,
  saveIntakeSelection,
  selectIntakeSource,
} from '../../factory/services/intake';
import { isGitLabRepository } from './github';
import type { SourceControlRepository } from './github';

/**
 * Select the codebase step's repositories as issue sources. Each GitLab project is routed to the new
 * Factory first, since routed intake needs a binding to feed its board. The selection is one
 * read-modify-write per integration, so no repository's pick can overwrite another's.
 */
export async function applyCodeHostIntake(
  baseUrl: string,
  { factoryProjectId, repositories }: { factoryProjectId: string; repositories: SourceControlRepository[] },
): Promise<void> {
  const sourceIds = { github: [] as string[], gitlab: [] as string[] };
  for (const repository of repositories) {
    if (isGitLabRepository(repository)) {
      await saveIntakeBinding(baseUrl, { integrationId: 'gitlab', sourceId: repository.id, factoryProjectId });
      sourceIds.gitlab.push(repository.id);
    } else {
      sourceIds.github.push(repository.fullName);
    }
  }
  const integrations = (['github', 'gitlab'] as const).filter(integrationId => sourceIds[integrationId].length > 0);
  if (integrations.length === 0) return;
  const config = await fetchIntakeConfig(baseUrl);
  for (const integrationId of integrations) {
    const current = config[integrationId];
    const selection = sourceIds[integrationId].reduce(selectIntakeSource, current);
    if (selection !== current) await saveIntakeSelection(baseUrl, integrationId, selection);
  }
}

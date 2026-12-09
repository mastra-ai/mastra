import { isPullRequestCard, pullRequestSources, workItemBoardSource } from '@internal/factory-contract';
import type { WorkItemSourceRow } from '@internal/factory-contract';
import type { Card } from '../storage/domains/work-items/base.js';
import { WORK_ITEM_PROVIDER_ADAPTERS, workItemProviderAdapter } from './providers/index.js';

/** A repository a pull or merge request lives in, as the board's repository filter offers it. */
export interface PullRequestRepository {
  /** `<provider>:<path>`, lowercased: `github:acme/app`, `gitlab:group/project`. */
  id: string;
  /** The path as the provider spells it. */
  name: string;
  provider: 'github' | 'gitlab';
}

function repositoryOf(
  provider: string,
  key: string | null,
  metadata: Record<string, unknown> | null,
): PullRequestRepository | null {
  if (provider !== 'github' && provider !== 'gitlab') return null;
  const adapter = WORK_ITEM_PROVIDER_ADAPTERS.find(entry => entry.provider === provider);
  const name = adapter?.repository?.({ key, metadata }) ?? null;
  return name ? { id: `${provider}:${name.toLowerCase()}`, name, provider } : null;
}

/** The repository a pull request source row lives in, when its key names one. */
export function pullRequestRepository(source: WorkItemSourceRow): PullRequestRepository | null {
  return repositoryOf(source.provider, source.key, source.metadata);
}

/** The repositories of the card's own and attached pull requests. */
export function cardPullRequestRepositories(card: Card): PullRequestRepository[] {
  const found = new Map<string, PullRequestRepository>();
  const add = (repository: PullRequestRepository | null) => {
    if (repository && !found.has(repository.id)) found.set(repository.id, repository);
  };
  const sources = pullRequestSources(card);
  for (const source of sources) add(pullRequestRepository(source));
  // A pull request card filed before source rows existed: its own source is the pull request.
  const external = card.externalSource;
  if (sources.length === 0 && external && isPullRequestCard({ source: workItemBoardSource(external) })) {
    const adapter = workItemProviderAdapter(external);
    const key = card.workItem.key ?? adapter.toSource(external, card.metadata)?.key ?? null;
    add(repositoryOf(adapter.provider, key, null));
  }
  return [...found.values()];
}

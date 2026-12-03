import type { CardRepositoryState } from '@mastra/playground-ui/domains/factory';
import { useWorkItemSessionRepositoryQuery } from '@mastra/react/hooks/factory';
import type { WorkItem } from '@mastra/client-js';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { linkedSessionRepository } from './useSessionRepository';

/** The repository a session started from `item` would work in; `item` undefined reads nothing. */
export function useCardRepositoryState(factoryId: string, item: WorkItem | undefined): CardRepositoryState {
  const factory = useFactoryQuery(factoryId);
  const lookup = useWorkItemSessionRepositoryQuery(factoryId, item);
  const resolved = lookup.data?.status === 'resolved' ? lookup.data : undefined;
  return {
    repository: linkedSessionRepository(factory.data, resolved).repository,
    loading: Boolean(item) && (factory.isPending || lookup.isPending),
    failed: factory.isError || lookup.isError,
  };
}

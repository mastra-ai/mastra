import type { CreateStoredPromptBlockParams } from '@mastra/client-js';
import { useMastraClient } from '@mastra/react';
import { useQueryClient } from '@tanstack/react-query';

/**
 * Creates a prompt block and publishes it, so an agent can reference it: the server refuses to save an agent whose
 * instructions reference a block that is only a draft.
 */
export function useCreatePublishedPromptBlock() {
  const client = useMastraClient();
  const queryClient = useQueryClient();

  return async (params: CreateStoredPromptBlockParams) => {
    const created = await client.createStoredPromptBlock(params);
    try {
      const block = client.getStoredPromptBlock(created.id);
      const { versions } = await block.listVersions({ orderBy: { direction: 'DESC' }, perPage: 1 });
      const newest = versions[0];
      if (!newest) throw new Error('No version found to publish');
      await block.activateVersion(newest.id);
    } finally {
      void queryClient.invalidateQueries({ queryKey: ['stored-prompt-blocks'] });
    }
    return created;
  };
}

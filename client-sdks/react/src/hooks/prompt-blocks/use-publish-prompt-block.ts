import type { ActivatePromptBlockVersionResponse, UpdateStoredPromptBlockParams } from '@mastra/client-js';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraMutationOptions } from '../shared/query-options';
import { promptBlockWriteKey } from './use-prompt-block-write-pending';

/**
 * Hook to save a stored prompt block's edits and publish them: the save makes a new version, which
 * then becomes the published one. Fails with "No version found to publish" when the block has no version.
 */
export const usePublishPromptBlock = ({
  blockId,
  requestContext,
  queryOptions,
}: {
  blockId: string;
  requestContext?: Record<string, any>;
  queryOptions?: MastraMutationOptions<ActivatePromptBlockVersionResponse, UpdateStoredPromptBlockParams>;
}) => {
  const client = useMastraClient();
  const queryClient = useQueryClient();

  return useMutation<ActivatePromptBlockVersionResponse, Error, UpdateStoredPromptBlockParams>({
    mutationKey: promptBlockWriteKey(blockId),
    mutationFn: async params => {
      const block = client.getStoredPromptBlock(blockId);
      await block.update(params, requestContext);
      // The save's response doesn't name the version it made: the newest one is it.
      const { versions } = await block.listVersions({ orderBy: { direction: 'DESC' }, perPage: 1 }, requestContext);
      const newest = versions[0];
      if (!newest) {
        throw new Error('No version found to publish');
      }
      return block.activateVersion(newest.id, requestContext);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['stored-prompt-blocks'] });
      void queryClient.invalidateQueries({ queryKey: ['stored-prompt-block', blockId] });
      void queryClient.invalidateQueries({ queryKey: ['prompt-block-versions', blockId] });
    },
    ...queryOptions,
  });
};

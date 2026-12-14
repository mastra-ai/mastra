import { usePromptBlockVersions } from '@mastra/react/hooks/prompt-blocks';
import { PROMPT_BLOCK_VERSIONS_PARAMS } from './prompt-block-versions-params';

/** The id of the block's newest version, once the versions have loaded. */
export function usePromptBlockLatestVersionId(blockId: string) {
  const { data } = usePromptBlockVersions({
    blockId,
    params: PROMPT_BLOCK_VERSIONS_PARAMS,
    queryOptions: { select: versions => versions.versions[0]?.id },
  });
  return data;
}

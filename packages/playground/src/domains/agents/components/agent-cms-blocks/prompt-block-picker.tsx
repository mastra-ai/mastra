import { AgentCMSBlocks } from '@mastra/playground-ui/domains/instruction-blocks';
import { useStoredPromptBlocks } from '@mastra/react/hooks/prompt-blocks';
import { useState } from 'react';
import { useCreatePublishedPromptBlock } from './use-create-published-prompt-block';

const PROMPT_BLOCKS_PER_PAGE = 50;

/**
 * Picks a published prompt block to reference, a page at a time. Loads them while closed, so it opens ready. The add
 * menu mounts it afresh with each opening, so it starts on the first page.
 */
export function PromptBlockPicker() {
  const [page, setPage] = useState(0);
  const { data, isPending, isPlaceholderData, refetch } = useStoredPromptBlocks({
    page,
    perPage: PROMPT_BLOCKS_PER_PAGE,
    status: 'published',
  });
  const createPromptBlock = useCreatePublishedPromptBlock();

  // While the next page loads, the last one stays on screen: paging on from it would skip a page.
  const changePage = (next: number) => {
    if (next === 0 || !isPlaceholderData) setPage(next);
  };

  if (isPending) return <AgentCMSBlocks.PickerSkeleton />;
  // A failed refetch keeps the page it already has.
  if (!data) return <AgentCMSBlocks.PickerError onRetry={() => void refetch()} />;

  return (
    <AgentCMSBlocks.Picker
      blocks={data.promptBlocks}
      page={page}
      hasMore={data.hasMore}
      onPageChange={changePage}
      onCreate={createPromptBlock}
    />
  );
}

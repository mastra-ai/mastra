import {
  PromptBlockPickerDialog,
  PromptBlockPickerDialogError,
  PromptBlockPickerDialogSkeleton,
} from '@mastra/playground-ui/domains/instruction-blocks';
import type { PromptBlockPickerSlotProps } from '@mastra/playground-ui/domains/instruction-blocks';
import { useStoredPromptBlocks } from '@mastra/react/hooks/prompt-blocks';
import { useState } from 'react';

const PROMPT_BLOCKS_PER_PAGE = 50;

/** Picks a published prompt block to reference, a page at a time. Loads them while closed, so it opens ready. */
export function PromptBlockPicker({ open, onOpenChange, onSelect }: PromptBlockPickerSlotProps) {
  const [page, setPage] = useState(0);
  const { data, isPending, isPlaceholderData, refetch } = useStoredPromptBlocks({
    page,
    perPage: PROMPT_BLOCKS_PER_PAGE,
    status: 'published',
  });

  // While the next page loads, the last one stays on screen: paging on from it would skip a page.
  const changePage = (next: number) => {
    if (next === 0 || !isPlaceholderData) setPage(next);
  };

  if (isPending) return <PromptBlockPickerDialogSkeleton open={open} onOpenChange={onOpenChange} />;
  // A failed refetch keeps the page it already has.
  if (!data) {
    return <PromptBlockPickerDialogError open={open} onOpenChange={onOpenChange} onRetry={() => void refetch()} />;
  }

  return (
    <PromptBlockPickerDialog
      open={open}
      onOpenChange={onOpenChange}
      onSelect={onSelect}
      blocks={data.promptBlocks}
      page={page}
      hasMore={data.hasMore}
      onPageChange={changePage}
    />
  );
}

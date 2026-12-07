import type { StoredPromptBlockResponse } from '@mastra/client-js';
import { useState } from 'react';
import { usePromptBlockPickerContext } from './prompt-block-picker-context';
import { PromptBlockPickerFrame } from './prompt-block-picker-frame';
import { DataList } from '@/ds/components/DataList';
import { EmptyState } from '@/ds/components/EmptyState';
import { SearchInput } from '@/ds/components/SearchInput';
import { Txt } from '@/ds/components/Txt';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { rankBySearch } from '@/lib/search/search-score';
import { cn } from '@/utils/cn';

export interface PromptBlockPickerDialogProps {
  /** The page of prompt blocks to pick from, loaded by the host. Search narrows it. */
  blocks: StoredPromptBlockResponse[];
  /** The page shown, from 0. */
  page: number;
  hasMore: boolean;
  /** Asks the host for another page; a new search and closing the dialog go back to the first. */
  onPageChange: (page: number) => void;
}

/** Picks a prompt block to reference. Render it in the `promptBlockPickerSlot` of `AgentCMSBlocks`, which opens it. */
export function PromptBlockPickerDialog({ blocks, page, hasMore, onPageChange }: PromptBlockPickerDialogProps) {
  const { open, onOpenChange, onSelect } = usePromptBlockPickerContext();
  const [search, setSearch] = useState('');

  const filtered = rankBySearch(
    blocks,
    search,
    block => block.name,
    block => (block.description ? [block.description] : []),
  );

  const reset = () => {
    setSearch('');
    onPageChange(0);
  };

  const handleSelect = (blockId: string) => {
    onSelect(blockId);
    onOpenChange(false);
    reset();
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  };

  const handleSearchChange = (value: string) => {
    setSearch(value);
    onPageChange(0);
  };

  return (
    <PromptBlockPickerFrame
      open={open}
      onOpenChange={handleOpenChange}
      headerSlot={
        <SearchInput
          label="Search prompt blocks"
          className="mt-2"
          placeholder="Search prompt blocks"
          value={search}
          onValueChange={handleSearchChange}
        />
      }
    >
      {filtered.length === 0 ? (
        <EmptyState
          iconSlot={<IconFileText />}
          titleSlot={search ? 'No matching prompt blocks' : 'No prompt blocks available'}
        />
      ) : (
        <div className="flex flex-col gap-1">
          {filtered.map(block => (
            <button
              key={block.id}
              type="button"
              onClick={() => handleSelect(block.id)}
              className={cn(
                'flex flex-col gap-0.5 rounded-md px-3 py-2 text-left',
                'hover:bg-fill-subtle active:bg-fill',
              )}
            >
              <Txt variant="column" tone="ink">
                {block.name}
              </Txt>
              {block.description && (
                <Txt variant="meta" tone="muted" lines={1}>
                  {block.description}
                </Txt>
              )}
            </button>
          ))}
        </div>
      )}

      {(page > 0 || hasMore) && (
        <DataList.Pagination
          currentPage={page}
          hasMore={hasMore}
          onNextPage={() => onPageChange(page + 1)}
          onPrevPage={() => onPageChange(Math.max(0, page - 1))}
        />
      )}
    </PromptBlockPickerFrame>
  );
}

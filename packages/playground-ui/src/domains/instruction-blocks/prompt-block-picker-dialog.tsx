import type { CreateStoredPromptBlockParams, StoredPromptBlockResponse } from '@mastra/client-js';
import { useState } from 'react';
import { usePromptBlockPickerContext } from './prompt-block-picker-context';
import { PromptBlockPickerCreateDialog } from './prompt-block-picker-create-dialog';
import { PromptBlockPickerFrame } from './prompt-block-picker-frame';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { SearchInput } from '@/ds/components/SearchInput';
import { TablePagination } from '@/ds/components/Table/table-pagination';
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
  /** Asks the host for another page; a new search goes back to the first. */
  onPageChange: (page: number) => void;
  /** Creates a shared block and resolves with it; while there are none, the picker offers to create one and adds it. */
  onCreate?: (params: CreateStoredPromptBlockParams) => Promise<{ id: string }>;
}

/**
 * Picks a prompt block to reference. Render it as the `picker` of `AgentCMSBlocks.AddMenu`, which opens it and
 * mounts it afresh each time, so every opening starts on the first page with no search.
 */
export function PromptBlockPickerDialog({
  blocks,
  page,
  hasMore,
  onPageChange,
  onCreate,
}: PromptBlockPickerDialogProps) {
  const { open, onOpenChange, onSelect } = usePromptBlockPickerContext();
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);

  const filtered = rankBySearch(
    blocks,
    search,
    block => block.name,
    block => (block.description ? [block.description] : []),
  );

  const handleSelect = (blockId: string) => {
    onSelect(blockId);
    onOpenChange(false);
  };

  const handleSearchChange = (value: string) => {
    setSearch(value);
    onPageChange(0);
  };

  if (creating && onCreate) {
    return (
      <PromptBlockPickerCreateDialog open={open} onOpenChange={onOpenChange} onCreate={onCreate} onCreated={onSelect} />
    );
  }

  // Nothing to search or pick yet: the empty state offers to create the first one instead.
  const isEmpty = blocks.length === 0 && page === 0 && !search;
  const canCreateFirst = isEmpty && Boolean(onCreate);

  return (
    <PromptBlockPickerFrame
      open={open}
      onOpenChange={onOpenChange}
      searchSlot={
        isEmpty ? undefined : (
          <SearchInput
            label="Search shared blocks"
            className="flex-1"
            placeholder="Search shared blocks"
            value={search}
            onValueChange={handleSearchChange}
          />
        )
      }
    >
      {filtered.length === 0 ? (
        <EmptyState
          iconSlot={<IconFileText />}
          titleSlot={search ? 'No matching shared blocks' : 'No shared blocks yet'}
          descriptionSlot={canCreateFirst ? 'Write instructions once and add them to any agent.' : undefined}
          actionSlot={
            canCreateFirst ? (
              <Button type="button" size="sm" onClick={() => setCreating(true)}>
                New shared block
              </Button>
            ) : undefined
          }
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

      <TablePagination
        aria-label="Shared block pages"
        className="mt-3"
        page={page}
        hasMore={hasMore}
        onPageChange={onPageChange}
      />
    </PromptBlockPickerFrame>
  );
}

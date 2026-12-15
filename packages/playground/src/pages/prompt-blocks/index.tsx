import type { ListStoredPromptBlocksParams } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import type { ListSort } from '@mastra/playground-ui/sort/sort-by';
import { useUrlSort } from '@mastra/playground-ui/sort/use-url-sort';
import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/playground-ui/utils/errors';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { useIsCmsAvailable } from '@/domains/cms/hooks/use-is-cms-available';
import { useStoredPromptBlocks, PromptsList, PromptsListSkeleton, NoPromptBlocksInfo } from '@/domains/prompt-blocks';
import { PromptBlocksHeaderCreateAction } from '@/domains/prompt-blocks/prompt-blocks-header-actions';
import { PromptBlocksPageLayout } from '@/domains/prompt-blocks/prompt-blocks-page-layout';

const PROMPT_BLOCKS_PER_PAGE = 50;
const PROMPT_BLOCKS_SORT_KEYS = ['updatedAt'] as const;

const toOrderBy = (
  sort: ListSort<(typeof PROMPT_BLOCKS_SORT_KEYS)[number]> | undefined,
): ListStoredPromptBlocksParams['orderBy'] =>
  sort && { field: sort.key, direction: sort.direction === 'asc' ? 'ASC' : 'DESC' };

/** An ended session or a revoked permission hides even the blocks already loaded: the person must act on it. */
const hidesLoadedBlocks = (error: Error) => is401UnauthorizedError(error) || is403ForbiddenError(error);

/** The prompts page: it loads a page of prompt blocks and picks what the layout shows for each state. */
export default function PromptBlocks() {
  const { isCmsAvailable, isLoading: isCmsLoading } = useIsCmsAvailable();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const { sort, onSortChange } = useUrlSort({ searchParams, setSearchParams, allowedKeys: PROMPT_BLOCKS_SORT_KEYS });
  const { data, isPending, error, isPlaceholderData, refetch, isRefetching } = useStoredPromptBlocks({
    page,
    perPage: PROMPT_BLOCKS_PER_PAGE,
    orderBy: toOrderBy(sort),
  });

  const createAction = <PromptBlocksHeaderCreateAction />;
  const searchRow = (
    <ActionRow>
      <ActionRow.Start>
        <div className="max-w-120 flex-1">
          <SearchInput
            {...listSearchProps}
            onValueChange={value => {
              setSearch(value);
              setPage(0);
            }}
            label="Search prompts"
            placeholder="Search by name or description"
          />
        </div>
      </ActionRow.Start>
    </ActionRow>
  );

  if (isPending) {
    return (
      <PromptBlocksPageLayout headerActions={createAction} actionRow={searchRow}>
        <PromptsListSkeleton />
      </PromptBlocksPageLayout>
    );
  }
  // Any other failed refetch keeps the blocks it already has.
  if (error && (!data || hidesLoadedBlocks(error))) {
    return (
      <PromptBlocksPageLayout>
        <StudioLoadErrorState
          title="Failed to load prompt blocks"
          error={error}
          resource="prompt blocks"
          art="prompts"
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      </PromptBlocksPageLayout>
    );
  }
  // A later page can come back empty; only an empty first page means there are no blocks.
  if (!data || (data.promptBlocks.length === 0 && page === 0)) {
    return (
      <PromptBlocksPageLayout>
        <NoPromptBlocksInfo canCreate={!isCmsLoading && isCmsAvailable} />
      </PromptBlocksPageLayout>
    );
  }

  // While the next page loads, the list still shows this one: wait for it before moving on.
  const turnPage = (to: number) => {
    if (!isPlaceholderData) setPage(Math.max(0, to));
  };

  return (
    <PromptBlocksPageLayout headerActions={createAction} actionRow={searchRow}>
      <PromptsList
        promptBlocks={data.promptBlocks}
        search={search}
        page={page}
        pageCount={Math.ceil(data.total / PROMPT_BLOCKS_PER_PAGE)}
        onPageChange={turnPage}
        updatedSort={sort?.direction}
        onSortChange={(direction, key) => {
          onSortChange(direction, key);
          setPage(0);
        }}
      />
    </PromptBlocksPageLayout>
  );
}

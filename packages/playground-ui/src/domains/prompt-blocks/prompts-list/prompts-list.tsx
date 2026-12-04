import type { StoredPromptBlockResponse } from '@mastra/client-js';
import { useMemo } from 'react';
import { DataList, DataListSkeleton, useDataListKeyboard } from '@/ds/components/DataList';
import type { DataListSort } from '@/ds/components/DataList';
import { PaginatedList } from '@/ds/components/Table/paginated-list';
import { TablePagination } from '@/ds/components/Table/table-pagination';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { useLinkComponent } from '@/lib/framework';
import { filterBySearch } from '@/lib/search/search-score';
import { truncateString } from '@/utils/truncate-string';

export interface PromptsListProps {
  promptBlocks: StoredPromptBlockResponse[];
  isLoading: boolean;
  search?: string;
  /** The page shown, from 0. */
  page?: number;
  /** Pages in all; the pager shows when there is more than one. */
  pageCount?: number;
  onPageChange?: (page: number) => void;
  updatedSort?: DataListSort;
  onSortChange?: (sort: DataListSort, key: string) => void;
}

const COLUMNS = 'auto 1fr auto auto auto';

export function PromptsList({
  promptBlocks,
  isLoading,
  search = '',
  page = 0,
  pageCount = 0,
  onPageChange,
  updatedSort,
  onSortChange,
}: PromptsListProps) {
  const { paths, Link } = useLinkComponent();

  const filteredData = useMemo(
    () =>
      filterBySearch(
        promptBlocks,
        search,
        block => block.name ?? '',
        block => (block.description ? [block.description] : []),
      ),
    [promptBlocks, search],
  );

  const { containerRef, getRowProps } = useDataListKeyboard({ count: filteredData.length, global: true });

  if (isLoading) {
    return <DataListSkeleton columns={COLUMNS} />;
  }

  return (
    <PaginatedList>
      <DataList columns={COLUMNS} scrollRef={containerRef}>
        <DataList.Top>
          <DataList.TopCell>Name</DataList.TopCell>
          <DataList.TopCell>Description</DataList.TopCell>
          <DataList.TopCell className="text-center">Has Draft</DataList.TopCell>
          <DataList.TopCell className="text-center">Is Published</DataList.TopCell>
          {onSortChange ? (
            <DataList.SortableTopCell sortKey="updatedAt" sort={updatedSort} onSortChange={onSortChange}>
              Updated
            </DataList.SortableTopCell>
          ) : (
            <DataList.TopCell>Updated</DataList.TopCell>
          )}
        </DataList.Top>

        {filteredData.length === 0 && search ? <DataList.NoMatch message="No Prompts match your search" /> : null}

        {filteredData.map((block, index) => {
          const name = truncateString(block.name, 50);
          const description = truncateString(block.description ?? '', 200);

          return (
            <DataList.RowLink
              key={block.id}
              to={paths.cmsPromptBlockEditLink(block.id)}
              LinkComponent={Link}
              {...getRowProps(index)}
            >
              <DataList.NameCell>{name}</DataList.NameCell>
              <DataList.DescriptionCell>{description}</DataList.DescriptionCell>
              <DataList.TextCell className="text-center">
                {(block.hasDraft || !block.activeVersionId) && (
                  <IconCheckmark2Medium className="mx-auto size-icon-md" />
                )}
              </DataList.TextCell>
              <DataList.TextCell className="text-center">
                {block.activeVersionId && <IconCheckmark2Medium className="mx-auto size-icon-md" />}
              </DataList.TextCell>
              <DataList.DateCell timestamp={block.updatedAt} />
            </DataList.RowLink>
          );
        })}
      </DataList>
      {onPageChange && (pageCount > 1 || page > 0) && (
        <TablePagination aria-label="Prompt pages" page={page} pageCount={pageCount} onPageChange={onPageChange} />
      )}
    </PaginatedList>
  );
}
